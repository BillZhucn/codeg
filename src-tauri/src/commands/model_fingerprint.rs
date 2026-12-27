//! Commands for quick `lm.ikale.io` model fingerprint detection, two-stage
//! API/local-agent probing, and sanitized test history.

use std::path::Path;

use serde::Deserialize;

use crate::acp::manager::ConnectionManager;
use crate::app_error::AppCommandError;
use crate::db::service::model_provider_service;
use crate::db::AppDatabase;
use crate::model_fingerprint::agent::{
    AgentDetectParams, AgentModelListResult, AgentProbeParams,
};
use crate::model_fingerprint::history::HistoryEntry;
use crate::model_fingerprint::probe::{ApiProbeConfig, ProbeResult};
use crate::model_fingerprint::{
    self, Analysis, Api, BankStatus, Challenge, DetectConfig, DetectProgressEvent, DetectResult,
    Output, PROGRESS_EVENT,
};
use crate::models::agent::AgentType;
use crate::models::model_provider::{parse_endpoints, ProviderProtocol};
use crate::web::event_bridge::{emit_event, EventEmitter};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFingerprintDetectParams {
    #[serde(default)]
    pub provider_id: Option<i32>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    pub model: String,
    #[serde(default)]
    pub api: Option<Api>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub stream: Option<bool>,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFingerprintProbeParams {
    #[serde(default)]
    pub provider_id: Option<i32>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    pub model: String,
    #[serde(default)]
    pub api: Option<Api>,
    #[serde(default)]
    pub timeout_secs: Option<f64>,
    #[serde(default)]
    pub run_id: Option<String>,
}

fn api_from_protocol(protocol: ProviderProtocol) -> Api {
    match protocol {
        ProviderProtocol::AnthropicMessages => Api::Messages,
        ProviderProtocol::OpenaiChat => Api::ChatCompletions,
        ProviderProtocol::OpenaiResponses => Api::Responses,
        ProviderProtocol::Gemini => Api::Gemini,
    }
}

fn protocol_from_api(api: Api) -> ProviderProtocol {
    match api {
        Api::Messages => ProviderProtocol::AnthropicMessages,
        Api::ChatCompletions => ProviderProtocol::OpenaiChat,
        Api::Responses => ProviderProtocol::OpenaiResponses,
        Api::Gemini => ProviderProtocol::Gemini,
    }
}

async fn resolve_api_target(
    db: &AppDatabase,
    provider_id: Option<i32>,
    base_url: Option<String>,
    api_key: Option<String>,
    mut api: Option<Api>,
) -> Result<(String, String, Api), AppCommandError> {
    let mut base_url = base_url.unwrap_or_default().trim().to_string();
    let mut api_key = api_key.unwrap_or_default().trim().to_string();

    if let Some(provider_id) = provider_id {
        let provider = model_provider_service::get_by_id(&db.conn, provider_id)
            .await
            .map_err(AppCommandError::from)?
            .ok_or_else(|| {
                AppCommandError::not_found(format!("Model provider {provider_id} not found"))
            })?;
        if api_key.is_empty() {
            api_key = provider.api_key.trim().to_string();
        }
        let endpoints = parse_endpoints(&provider.endpoints_json);
        let chosen = api
            .and_then(|wanted| {
                let proto = protocol_from_api(wanted);
                endpoints.iter().find(|e| e.protocol == proto)
            })
            .or_else(|| endpoints.first());
        if let Some(endpoint) = chosen {
            if base_url.is_empty() {
                base_url = endpoint.base_url.trim().to_string();
            }
            if api.is_none() {
                api = Some(api_from_protocol(endpoint.protocol));
            }
        }
    }

    Ok((base_url, api_key, api.unwrap_or_default()))
}

pub async fn model_fingerprint_bank_status_core(
    data_dir: &Path,
    refresh: bool,
) -> BankStatus {
    model_fingerprint::data::bank_status(data_dir, refresh).await
}

pub fn model_fingerprint_generate_challenges_core(
    count: usize,
) -> Result<Vec<Challenge>, AppCommandError> {
    model_fingerprint::generate_challenges(count)
        .map_err(|e| AppCommandError::invalid_input(e.to_string()))
}

pub async fn model_fingerprint_probe_core(
    db: &AppDatabase,
    params: ModelFingerprintProbeParams,
) -> Result<ProbeResult, AppCommandError> {
    let (base_url, api_key, api) = resolve_api_target(
        db,
        params.provider_id,
        params.base_url,
        params.api_key,
        params.api,
    )
    .await?;

    let run_id = params
        .run_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = model_fingerprint::register_run(&run_id);
    let _guard = model_fingerprint::RunGuard::new(run_id, cancel.clone());

    let config = ApiProbeConfig {
        base_url,
        api_key,
        model: params.model,
        api,
        timeout_secs: params.timeout_secs.unwrap_or(15.0),
    };
    Ok(model_fingerprint::probe::probe_api_model(&config, &cancel).await)
}

pub async fn model_fingerprint_detect_core(
    db: &AppDatabase,
    emitter: &EventEmitter,
    data_dir: &Path,
    params: ModelFingerprintDetectParams,
) -> Result<DetectResult, AppCommandError> {
    let (base_url, api_key, api) = resolve_api_target(
        db,
        params.provider_id,
        params.base_url,
        params.api_key,
        params.api,
    )
    .await?;

    let config = DetectConfig {
        base_url,
        api_key,
        model: params.model,
        api,
        effort: params.effort.unwrap_or_default(),
        service_tier: params
            .service_tier
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "default".into()),
        stream: params.stream.unwrap_or(true),
        strict: params.strict.unwrap_or(false),
        count: params.count.unwrap_or(3),
        parallel: params.parallel.unwrap_or(3),
        timeout: params.timeout_secs.unwrap_or(120.0),
    };

    let run_id = params
        .run_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = model_fingerprint::register_run(&run_id);
    let _guard = model_fingerprint::RunGuard::new(run_id.clone(), cancel.clone());

    let detector = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            return Ok(DetectResult {
                run_id,
                challenges: model_fingerprint::generate_challenges(config.count)
                    .unwrap_or_default(),
                samples: Vec::new(),
                analysis: None,
                error: Some("Cancelled.".into()),
            });
        }
        res = model_fingerprint::data::load_detector(data_dir, false) => {
            res.map_err(|e| AppCommandError::configuration_invalid(e.to_string()))?.0
        }
    };
    if cancel.is_cancelled() {
        return Ok(DetectResult {
            run_id,
            challenges: model_fingerprint::generate_challenges(config.count)
                .unwrap_or_default(),
            samples: Vec::new(),
            analysis: None,
            error: Some("Cancelled.".into()),
        });
    }

    let run_id_for_cb = run_id.clone();
    let emitter_for_cb = emitter.clone();

    model_fingerprint::sample::detect_live_with_cancel(
        detector,
        &config,
        run_id,
        cancel,
        move |index, challenge, sample| {
            emit_event(
                &emitter_for_cb,
                PROGRESS_EVENT,
                DetectProgressEvent {
                    run_id: run_id_for_cb.clone(),
                    index,
                    challenge: challenge.clone(),
                    sample: sample.clone(),
                },
            );
        },
    )
    .await
    .map_err(|e| AppCommandError::invalid_input(e.to_string()))
}

pub async fn model_fingerprint_list_agent_models_core(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    agent_type: AgentType,
) -> Result<AgentModelListResult, AppCommandError> {
    model_fingerprint::agent::list_agent_models(manager, db, data_dir, agent_type).await
}

pub async fn model_fingerprint_agent_probe_core(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    params: AgentProbeParams,
) -> Result<ProbeResult, AppCommandError> {
    let run_id = params
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = model_fingerprint::register_run(&run_id);
    let _guard = model_fingerprint::RunGuard::new(run_id, cancel.clone());
    Ok(
        model_fingerprint::agent::probe_agent_model(manager, db, data_dir, &params, &cancel).await,
    )
}

pub async fn model_fingerprint_agent_detect_core(
    manager: &ConnectionManager,
    db: &AppDatabase,
    emitter: &EventEmitter,
    data_dir: &Path,
    params: AgentDetectParams,
) -> Result<DetectResult, AppCommandError> {
    let count = params.count.unwrap_or(3);
    let run_id = params
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = model_fingerprint::register_run(&run_id);
    let _guard = model_fingerprint::RunGuard::new(run_id.clone(), cancel.clone());

    let detector = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            return Ok(DetectResult {
                run_id,
                challenges: model_fingerprint::generate_challenges(count).unwrap_or_default(),
                samples: Vec::new(),
                analysis: None,
                error: Some("Cancelled.".into()),
            });
        }
        res = model_fingerprint::data::load_detector(data_dir, false) => {
            res.map_err(|e| AppCommandError::configuration_invalid(e.to_string()))?.0
        }
    };
    if cancel.is_cancelled() {
        return Ok(DetectResult {
            run_id,
            challenges: model_fingerprint::generate_challenges(count).unwrap_or_default(),
            samples: Vec::new(),
            analysis: None,
            error: Some("Cancelled.".into()),
        });
    }

    let run_id_for_cb = run_id.clone();
    let emitter_for_cb = emitter.clone();

    model_fingerprint::agent::detect_agent_model(
        manager.clone_ref(),
        AppDatabase {
            conn: db.conn.clone(),
        },
        data_dir.to_path_buf(),
        detector,
        params,
        run_id,
        cancel,
        move |index, challenge, sample| {
            emit_event(
                &emitter_for_cb,
                PROGRESS_EVENT,
                DetectProgressEvent {
                    run_id: run_id_for_cb.clone(),
                    index,
                    challenge: challenge.clone(),
                    sample: sample.clone(),
                },
            );
        },
    )
    .await
    .map_err(|e| AppCommandError::invalid_input(e.to_string()))
}

pub fn model_fingerprint_cancel_core(run_id: &str) -> bool {
    model_fingerprint::cancel_run(run_id.trim())
}

pub async fn model_fingerprint_analyze_core(
    data_dir: &Path,
    outputs: Vec<Output>,
    strict: bool,
) -> Result<Analysis, AppCommandError> {
    let (detector, _) = model_fingerprint::data::load_detector(data_dir, false)
        .await
        .map_err(|e| AppCommandError::configuration_invalid(e.to_string()))?;
    tokio::task::spawn_blocking(move || detector.analyze(&outputs, strict))
        .await
        .map_err(|e| AppCommandError::invalid_input(format!("Analysis task failed: {e}")))?
        .map_err(|e| AppCommandError::invalid_input(e.to_string()))
}

pub async fn model_fingerprint_history_list_core(
    data_dir: &Path,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint::history::list_history(data_dir).await
}

pub async fn model_fingerprint_history_save_core(
    data_dir: &Path,
    entry: HistoryEntry,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint::history::save_history_entry(data_dir, entry).await
}

pub async fn model_fingerprint_history_delete_core(
    data_dir: &Path,
    id: Option<String>,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint::history::delete_history(data_dir, id).await
}

#[cfg(feature = "tauri-runtime")]
fn app_data_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_bank_status(
    app: tauri::AppHandle,
    refresh: Option<bool>,
) -> Result<BankStatus, AppCommandError> {
    Ok(model_fingerprint_bank_status_core(&app_data_dir(&app), refresh.unwrap_or(false)).await)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub fn model_fingerprint_generate_challenges(
    count: Option<usize>,
) -> Result<Vec<Challenge>, AppCommandError> {
    model_fingerprint_generate_challenges_core(count.unwrap_or(3))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_probe(
    db: tauri::State<'_, AppDatabase>,
    params: ModelFingerprintProbeParams,
) -> Result<ProbeResult, AppCommandError> {
    model_fingerprint_probe_core(&db, params).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_detect(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    params: ModelFingerprintDetectParams,
) -> Result<DetectResult, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    model_fingerprint_detect_core(&db, &emitter, &app_data_dir(&app), params).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_list_agent_models(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    agent_type: AgentType,
) -> Result<AgentModelListResult, AppCommandError> {
    model_fingerprint_list_agent_models_core(&manager, &db, &app_data_dir(&app), agent_type).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_agent_probe(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    params: AgentProbeParams,
) -> Result<ProbeResult, AppCommandError> {
    model_fingerprint_agent_probe_core(&manager, &db, &app_data_dir(&app), params).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_agent_detect(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    params: AgentDetectParams,
) -> Result<DetectResult, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    model_fingerprint_agent_detect_core(&manager, &db, &emitter, &app_data_dir(&app), params).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub fn model_fingerprint_cancel(run_id: String) -> Result<bool, AppCommandError> {
    Ok(model_fingerprint_cancel_core(&run_id))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_analyze(
    app: tauri::AppHandle,
    outputs: Vec<Output>,
    strict: Option<bool>,
) -> Result<Analysis, AppCommandError> {
    model_fingerprint_analyze_core(&app_data_dir(&app), outputs, strict.unwrap_or(false)).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_history_list(
    app: tauri::AppHandle,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint_history_list_core(&app_data_dir(&app)).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_history_save(
    app: tauri::AppHandle,
    entry: HistoryEntry,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint_history_save_core(&app_data_dir(&app), entry).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn model_fingerprint_history_delete(
    app: tauri::AppHandle,
    id: Option<String>,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    model_fingerprint_history_delete_core(&app_data_dir(&app), id).await
}
