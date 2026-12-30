//! Ephemeral local ACP agent model discovery, probing, and fingerprinting.
//!
//! Every probe and fingerprint sample runs on an isolated `acp::one_shot`
//! session rooted in `codeg_text_generation_root()` with no conversation row,
//! no MCP servers and no tools for Claude. Codex and Claude are asked to
//! disable persistence. Native agents may still retain their own history.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::acp::manager::ConnectionManager;
use crate::acp::one_shot::{self, ObservedOneShotRequest};
use crate::acp::types::{AgentOptionsSnapshot, SessionConfigKindInfo};
use crate::app_error::AppCommandError;
use crate::db::AppDatabase;
use crate::model_fingerprint::analysis::join;
use crate::model_fingerprint::challenge::generate_challenges;
use crate::model_fingerprint::features::{minimum_numbers, parse_numbers};
use crate::model_fingerprint::probe::ProbeResult;
use crate::model_fingerprint::{Challenge, DetectResult, Detector, Error, Sample, SampleState};
use crate::models::agent::AgentType;

const AGENT_PROBE_PROMPT: &str = "Reply with ok.";
const DEFAULT_AGENT_PROBE_TIMEOUT_SECS: f64 = 45.0;
const DEFAULT_AGENT_SAMPLE_TIMEOUT_SECS: f64 = 120.0;
const PROGRESS_THROTTLE: Duration = Duration::from_millis(80);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFingerprintModelOption {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub group: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelListResult {
    pub agent_type: AgentType,
    pub model_option_id: Option<String>,
    pub current_model: Option<String>,
    pub recommended_model: Option<String>,
    pub models: Vec<AgentFingerprintModelOption>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProbeParams {
    pub agent_type: AgentType,
    #[serde(default)]
    pub model_option_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<f64>,
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectParams {
    pub agent_type: AgentType,
    #[serde(default)]
    pub model_option_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub strict: Option<bool>,
    #[serde(default)]
    pub count: Option<usize>,
    #[serde(default)]
    pub parallel: Option<usize>,
    #[serde(default)]
    pub timeout_secs: Option<f64>,
    #[serde(default)]
    pub run_id: Option<String>,
}

pub(crate) fn extract_agent_models(
    agent_type: AgentType,
    snapshot: &AgentOptionsSnapshot,
) -> AgentModelListResult {
    let model_opt = snapshot
        .config_options
        .iter()
        .find(|o| o.id == "model" && matches!(o.kind, SessionConfigKindInfo::Select(_)))
        .or_else(|| {
            snapshot.config_options.iter().find(|o| {
                o.category.as_deref() == Some("model")
                    && matches!(o.kind, SessionConfigKindInfo::Select(_))
            })
        });

    let Some(opt) = model_opt else {
        return AgentModelListResult {
            agent_type,
            model_option_id: None,
            current_model: None,
            recommended_model: None,
            models: Vec::new(),
        };
    };

    let SessionConfigKindInfo::Select(select) = &opt.kind else {
        unreachable!("matched Select above");
    };

    let mut seen = HashSet::new();
    let mut models = Vec::new();
    if !select.groups.is_empty() {
        for group in &select.groups {
            for item in &group.options {
                let id = item.value.trim();
                if id.is_empty() || !seen.insert(id.to_string()) {
                    continue;
                }
                models.push(AgentFingerprintModelOption {
                    id: id.to_string(),
                    name: if item.name.trim().is_empty() {
                        id.to_string()
                    } else {
                        item.name.clone()
                    },
                    description: item.description.clone(),
                    group: (!group.name.trim().is_empty()).then(|| group.name.clone()),
                });
            }
        }
    }
    for item in &select.options {
        let id = item.value.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        models.push(AgentFingerprintModelOption {
            id: id.to_string(),
            name: if item.name.trim().is_empty() {
                id.to_string()
            } else {
                item.name.clone()
            },
            description: item.description.clone(),
            group: None,
        });
    }

    AgentModelListResult {
        agent_type,
        model_option_id: Some(opt.id.clone()),
        current_model: (!select.current_value.trim().is_empty())
            .then(|| select.current_value.clone()),
        recommended_model: opt
            .recommended_value
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        models,
    }
}

fn build_model_config(
    model_option_id: Option<&str>,
    model: Option<&str>,
) -> (BTreeMap<String, String>, Option<(String, String)>) {
    let Some(trimmed_model) = model.map(str::trim).filter(|s| !s.is_empty()) else {
        return (BTreeMap::new(), None);
    };
    let opt_id = model_option_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("model")
        .to_string();
    let mut config_values = BTreeMap::new();
    config_values.insert(opt_id.clone(), trimmed_model.to_string());
    (config_values, Some((opt_id, trimmed_model.to_string())))
}

/// Discovers advertised models for a local installed ACP agent using a
/// transient probe rooted in `codeg_text_generation_root()`.
pub async fn list_agent_models(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    agent_type: AgentType,
) -> Result<AgentModelListResult, AppCommandError> {
    let cwd = crate::paths::codeg_text_generation_root();
    std::fs::create_dir_all(&cwd)
        .map_err(|e| AppCommandError::io_error(format!("Failed to prepare generation dir: {e}")))?;
    let snapshot = crate::commands::acp::acp_describe_agent_options_core(
        manager,
        db,
        data_dir,
        agent_type,
        None,
        // Isolated samples use PickFor::Background too. A user-session
        // default could advertise a model on a different connection.
        false,
        Some(cwd.to_string_lossy().into_owned()),
        BTreeMap::new(),
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;

    Ok(extract_agent_models(agent_type, &snapshot))
}

/// Runs a lightweight 1-turn connectivity probe against a local ACP agent
/// model on a throwaway hidden session.
pub async fn probe_agent_model(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    params: &AgentProbeParams,
    cancel: &CancellationToken,
) -> ProbeResult {
    let started = Instant::now();
    if cancel.is_cancelled() {
        return ProbeResult {
            reachable: false,
            latency_ms: 0,
            http_status: None,
            response_model: None,
            error: Some("Cancelled.".into()),
        };
    }

    let timeout_secs = params
        .timeout_secs
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(DEFAULT_AGENT_PROBE_TIMEOUT_SECS)
        .clamp(5.0, 180.0);
    let (config_values, required_model) = build_model_config(
        params.model_option_id.as_deref(),
        params.model.as_deref(),
    );

    let request = ObservedOneShotRequest {
        agent_type: params.agent_type,
        mode_id: None,
        config_values,
        required_model,
        prompt: AGENT_PROBE_PROMPT.to_string(),
        timeout: Some(Duration::from_secs_f64(timeout_secs)),
    };

    match one_shot::run_observed(manager, db, data_dir, request, cancel, None).await {
        Ok(answer) => ProbeResult {
            reachable: true,
            latency_ms: answer
                .first_byte_ms
                .unwrap_or_else(|| started.elapsed().as_millis() as u64),
            http_status: None,
            response_model: answer.active_model,
            error: None,
        },
        Err(err) => ProbeResult {
            reachable: false,
            latency_ms: started.elapsed().as_millis() as u64,
            http_status: None,
            response_model: None,
            error: Some(err.to_string()),
        },
    }
}

/// Runs a full `lm.ikale.io` fingerprint round against a local ACP agent model
/// using independent throwaway `one_shot` sessions (one per challenge so turns
/// never contaminate each other), streaming live progress and requesting
/// disconnection on completion or cancellation.
#[allow(clippy::too_many_arguments)]
pub async fn detect_agent_model<F>(
    manager: ConnectionManager,
    db: AppDatabase,
    data_dir: std::path::PathBuf,
    detector: Arc<Detector>,
    params: AgentDetectParams,
    run_id: String,
    cancel: CancellationToken,
    on_progress: F,
) -> Result<DetectResult, Error>
where
    F: Fn(usize, &Challenge, &Sample) + Send + Sync + 'static,
{
    let count = params.count.unwrap_or(3);
    if !(1..=3).contains(&count) {
        return Err(Error::new("count must be an integer from 1 to 3."));
    }
    let strict = params.strict.unwrap_or(false);
    if strict && count != 3 {
        return Err(Error::new("strict requires count 3."));
    }
    let parallel = params.parallel.unwrap_or(2).clamp(1, count);
    let timeout_secs = params
        .timeout_secs
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(DEFAULT_AGENT_SAMPLE_TIMEOUT_SECS)
        .clamp(10.0, 600.0);

    let challenges = generate_challenges(count)?;
    if cancel.is_cancelled() {
        return Ok(DetectResult {
            run_id,
            challenges,
            samples: Vec::new(),
            analysis: None,
            error: Some("Cancelled.".into()),
        });
    }

    let on_progress = Arc::new(on_progress);
    for (index, challenge) in challenges.iter().enumerate() {
        let queued = Sample::empty(SampleState::Queued, challenge.expected_count);
        on_progress(index, challenge, &queued);
    }

    let (config_values, required_model) = build_model_config(
        params.model_option_id.as_deref(),
        params.model.as_deref(),
    );

    let semaphore = Arc::new(Semaphore::new(parallel));
    let mut handles = Vec::with_capacity(challenges.len());
    for (index, challenge) in challenges.iter().cloned().enumerate() {
        let sem = Arc::clone(&semaphore);
        let token = cancel.clone();
        let cb = Arc::clone(&on_progress);
        let mgr = manager.clone_ref();
        let db_clone = AppDatabase {
            conn: db.conn.clone(),
        };
        let data_dir_clone = data_dir.clone();
        let agent_type = params.agent_type;
        let cfg = config_values.clone();
        let req_model = required_model.clone();

        handles.push(tokio::spawn(async move {
            let _permit = tokio::select! {
                biased;
                _ = token.cancelled() => {
                    let cancelled = Sample {
                        error: Some("Cancelled.".into()),
                        ..Sample::empty(SampleState::Failed, challenge.expected_count)
                    };
                    cb(index, &challenge, &cancelled);
                    return (index, cancelled);
                }
                permit = sem.acquire_owned() => match permit {
                    Ok(p) => p,
                    Err(_) => {
                        let failed = Sample {
                            error: Some("Semaphore closed.".into()),
                            ..Sample::empty(SampleState::Failed, challenge.expected_count)
                        };
                        cb(index, &challenge, &failed);
                        return (index, failed);
                    }
                },
            };

            let mut waiting = Sample::empty(SampleState::Waiting, challenge.expected_count);
            cb(index, &challenge, &waiting);

            let started = Instant::now();
            let cb_delta = Arc::clone(&cb);
            let ch_delta = challenge.clone();
            let expected = challenge.expected_count;
            let mut raw_buf = String::new();
            let mut last_emit = Instant::now();
            let mut saw_first = false;
            let mut first_byte_ms: Option<u64> = None;

            let delta_hook: one_shot::OneShotDeltaCallback = Box::new(move |chunk: &str| {
                raw_buf.push_str(chunk);
                let now = Instant::now();
                let mut force = false;
                if !saw_first {
                    saw_first = true;
                    first_byte_ms = Some(started.elapsed().as_millis() as u64);
                    force = true;
                }
                let numbers = parse_numbers(raw_buf.trim_end_matches(|c: char| c.is_ascii_digit()));
                let reached_target = !strict && numbers.len() as u64 >= expected;
                if force || reached_target || now.duration_since(last_emit) >= PROGRESS_THROTTLE {
                    last_emit = now;
                    let mut live = Sample::empty(SampleState::Streaming, expected);
                    live.count = (numbers.len() as u64).min(if strict {
                        u64::MAX
                    } else {
                        expected
                    });
                    live.first_byte_ms = first_byte_ms;
                    live.raw_text = raw_buf.clone();
                    live.text = if reached_target {
                        join(&numbers[..expected as usize])
                    } else {
                        raw_buf.clone()
                    };
                    cb_delta(index, &ch_delta, &live);
                }
                reached_target
            });

            let request = ObservedOneShotRequest {
                agent_type,
                mode_id: None,
                config_values: cfg,
                required_model: req_model,
                prompt: challenge.prompt.clone(),
                timeout: Some(Duration::from_secs_f64(timeout_secs)),
            };

            let sample = match one_shot::run_observed(
                &mgr,
                &db_clone,
                &data_dir_clone,
                request,
                &token,
                Some(delta_hook),
            )
            .await
            {
                Ok(answer) => {
                    let numbers = parse_numbers(&answer.text);
                    let parsed_count = numbers.len() as u64;
                    let truncated = !strict
                        && (answer.cut_short || parsed_count > expected)
                        && parsed_count >= expected;
                    let final_count = if !strict && parsed_count >= expected {
                        expected
                    } else {
                        parsed_count
                    };
                    let final_text = if !strict && parsed_count >= expected {
                        join(&numbers[..expected as usize])
                    } else {
                        answer.text.clone()
                    };
                    let min_req = minimum_numbers(expected);
                    waiting.first_byte_ms = answer.first_byte_ms;
                    waiting.response_model = answer.active_model;
                    waiting.raw_text = answer.text;
                    waiting.text = final_text;
                    waiting.count = final_count;
                    if final_count < min_req {
                        waiting.state = SampleState::Failed;
                        waiting.error = Some(format!(
                            "Too few valid numbers: {final_count}; need at least {min_req}."
                        ));
                    } else if truncated {
                        waiting.state = SampleState::Truncated;
                    } else {
                        waiting.state = SampleState::Complete;
                    }
                    waiting
                }
                Err(err) => {
                    waiting.state = SampleState::Failed;
                    waiting.error = Some(err.to_string());
                    waiting
                }
            };

            cb(index, &challenge, &sample);
            (index, sample)
        }));
    }

    let mut slots: Vec<Option<Sample>> = vec![None; challenges.len()];
    for handle in handles {
        match handle.await {
            Ok((index, sample)) => slots[index] = Some(sample),
            Err(err) => {
                return Err(Error::new(format!("Agent sampling task failed: {err}")));
            }
        }
    }
    let samples: Vec<Sample> = slots
        .into_iter()
        .enumerate()
        .map(|(i, slot)| {
            slot.unwrap_or_else(|| Sample::empty(SampleState::Failed, challenges[i].expected_count))
        })
        .collect();

    let (analysis, error) = if cancel.is_cancelled() {
        (None, Some("Cancelled.".into()))
    } else {
        let samples_for_score = samples.clone();
        tokio::task::spawn_blocking(move || detector.score_round(&samples_for_score, strict))
            .await
            .map_err(|err| Error::new(format!("Scoring task failed: {err}")))?
    };

    Ok(DetectResult {
        run_id,
        challenges,
        samples,
        analysis,
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{
        SessionConfigOptionInfo, SessionConfigSelectGroupInfo, SessionConfigSelectInfo,
        SessionConfigSelectOptionInfo,
    };

    #[test]
    fn extracts_grouped_and_flat_models_without_duplicates() {
        let snapshot = AgentOptionsSnapshot {
            modes: None,
            config_options: vec![SessionConfigOptionInfo {
                id: "model".into(),
                name: "Model".into(),
                description: None,
                category: Some("model".into()),
                recommended_value: Some("gpt-5".into()),
                kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                    current_value: "gpt-5".into(),
                    options: vec![
                        SessionConfigSelectOptionInfo {
                            value: "gpt-5".into(),
                            name: "GPT-5".into(),
                            description: None,
                            reasoning_efforts: None,
                        },
                        SessionConfigSelectOptionInfo {
                            value: "gpt-5-mini".into(),
                            name: "GPT-5 Mini".into(),
                            description: Some("Fast".into()),
                            reasoning_efforts: None,
                        },
                    ],
                    groups: vec![SessionConfigSelectGroupInfo {
                        group: "openai".into(),
                        name: "OpenAI".into(),
                        options: vec![SessionConfigSelectOptionInfo {
                            value: "gpt-5".into(),
                            name: "GPT-5".into(),
                            description: None,
                            reasoning_efforts: None,
                        }],
                    }],
                }),
            }],
            available_commands: Vec::new(),
            prompt_capabilities: None,
            unapplied_config_ids: Vec::new(),
        };

        let result = extract_agent_models(AgentType::Codex, &snapshot);
        assert_eq!(result.model_option_id.as_deref(), Some("model"));
        assert_eq!(result.current_model.as_deref(), Some("gpt-5"));
        assert_eq!(result.recommended_model.as_deref(), Some("gpt-5"));
        assert_eq!(result.models.len(), 2);
        assert_eq!(result.models[0].id, "gpt-5");
        assert_eq!(result.models[0].group.as_deref(), Some("OpenAI"));
        assert_eq!(result.models[1].id, "gpt-5-mini");
        assert_eq!(result.models[1].group, None);
    }
}
