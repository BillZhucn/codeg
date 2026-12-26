//! Quick model fingerprint detection compatible with `lm.ikale.io` (`lmfpd`).
//!
//! Ported from the MIT-licensed `Ikaleio/dubias` Rust SDK (`sdk/rust` v0.3.0,
//! commit `99c77bca4a9e`). Zero new Cargo dependencies: reuses `reqwest`,
//! `zstd`, `sha2`, `rand`, `regex`, `url`, `uuid`, `futures`, and `tokio`.

pub mod agent;
pub mod analysis;
pub mod challenge;
pub mod codec;
pub mod data;
pub mod features;
pub mod history;
pub mod numeric;
pub mod probe;
pub mod ranker;
pub mod request;
pub mod rerank;
pub mod sample;

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

pub use challenge::generate_challenges;
pub use data::DEFAULT_DATA_URLS;
pub use features::parse_numbers;

/// Simple error type preserving dubias SDK messages.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct Error {
    pub message: String,
}

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

/// One model reply and the number count its challenge asked for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub text: String,
    pub expected_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Challenge {
    pub id: String,
    pub expected_count: u64,
    pub prompt: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Api {
    #[default]
    Responses,
    ChatCompletions,
    Messages,
    Gemini,
}

/// Settings for live detection (API key stays backend-only when `provider_id` is used).
#[derive(Debug, Clone, PartialEq)]
pub struct DetectConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api: Api,
    pub effort: String,
    pub service_tier: String,
    pub stream: bool,
    pub strict: bool,
    pub count: usize,
    pub parallel: usize,
    pub timeout: f64,
}

impl Default for DetectConfig {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            api: Api::Responses,
            effort: String::new(),
            service_tier: "default".into(),
            stream: true,
            strict: false,
            count: 3,
            parallel: 3,
            timeout: 120.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Scored,
    Partial,
    Unscorable,
    NotModel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbabilityStatus {
    Unavailable,
    ReferenceCalibrated,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisResult {
    pub model: String,
    pub display_name: String,
    pub family: String,
    pub family_name: String,
    pub score: f64,
    pub probability: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Calibration {
    pub method: String,
    pub run: String,
    pub tau: f64,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub index: usize,
    pub parsed_numbers: usize,
    pub minimum_numbers: u64,
    pub accepted: bool,
    pub raw_out_of_range_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sequence {
    pub autocorrelation: f64,
    pub small_step_share: f64,
    pub model_like: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelVersion {
    pub base_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub insufficient: bool,
    pub label: String,
    pub reason: String,
    pub threshold: Option<f64>,
    pub method: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub decision: Decision,
    pub prediction: String,
    pub prediction_name: String,
    pub family_prediction: String,
    pub family_prediction_name: String,
    pub results: Vec<AnalysisResult>,
    pub ranking_score: Option<f64>,
    pub probability: Option<f64>,
    pub probability_status: ProbabilityStatus,
    pub probability_scope: Option<String>,
    pub calibration: Option<Calibration>,
    pub used_outputs: usize,
    pub diagnostics: Vec<Diagnostic>,
    pub sequence: Option<Sequence>,
    pub method: String,
    pub model_version: ModelVersion,
    pub evidence: Evidence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SampleState {
    Queued,
    Waiting,
    Streaming,
    Complete,
    Truncated,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub state: SampleState,
    pub text: String,
    pub raw_text: String,
    pub count: u64,
    pub expected_count: u64,
    pub first_byte_ms: Option<u64>,
    pub response_model: Option<String>,
    pub response_id: Option<String>,
    pub error: Option<String>,
}

impl Sample {
    pub(crate) fn empty(state: SampleState, expected_count: u64) -> Self {
        Self {
            state,
            text: String::new(),
            raw_text: String::new(),
            count: 0,
            expected_count,
            first_byte_ms: None,
            response_model: None,
            response_id: None,
            error: None,
        }
    }

    pub(crate) fn accepted(&self) -> bool {
        matches!(self.state, SampleState::Complete | SampleState::Truncated)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectResult {
    pub run_id: String,
    pub challenges: Vec<Challenge>,
    pub samples: Vec<Sample>,
    pub analysis: Option<Analysis>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankModelSummary {
    pub id: String,
    pub display_name: String,
    pub family: String,
    pub family_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankStatus {
    pub ready: bool,
    pub built_at: Option<String>,
    pub detector_sha256: Option<String>,
    pub model_count: usize,
    pub models: Vec<BankModelSummary>,
    pub source_url: Option<String>,
    pub checked_at: Option<String>,
    pub error: Option<String>,
}

pub const PROGRESS_EVENT: &str = "model-fingerprint://progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectProgressEvent {
    pub run_id: String,
    pub index: usize,
    pub challenge: Challenge,
    pub sample: Sample,
}

/// Loaded reference bank and detector.
pub struct Detector {
    pub(crate) data: data::ReferenceData,
}

impl Detector {
    pub fn analyze(&self, outputs: &[Output], strict: bool) -> Result<Analysis, Error> {
        analysis::analyze_outputs(outputs, &self.data, strict)
    }

    pub(crate) fn score_round(
        &self,
        samples: &[Sample],
        strict: bool,
    ) -> (Option<Analysis>, Option<String>) {
        let accepted = samples.iter().filter(|sample| sample.accepted()).count();
        if strict && accepted != 3 {
            return (
                None,
                Some(format!(
                    "Strict mode requires 3/3 successful samples; received {accepted}/3."
                )),
            );
        }
        if accepted == 0 {
            return (
                None,
                Some("No valid samples. This round cannot be scored.".into()),
            );
        }
        let outputs: Vec<(&str, u64)> = samples
            .iter()
            .map(|sample| {
                (
                    if sample.accepted() {
                        sample.text.as_str()
                    } else {
                        ""
                    },
                    sample.expected_count,
                )
            })
            .collect();
        match analysis::score(&outputs, &self.data, strict) {
            Ok(analysis) => {
                let error = analysis
                    .results
                    .is_empty()
                    .then(|| analysis.evidence.reason.clone());
                (Some(analysis), error)
            }
            Err(error) => (None, Some(error.to_string())),
        }
    }
}

static ACTIVE_RUNS: LazyLock<Mutex<HashMap<String, CancellationToken>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) struct RunGuard {
    run_id: String,
    cancel: CancellationToken,
}

impl RunGuard {
    pub(crate) fn new(run_id: String, cancel: CancellationToken) -> Self {
        Self { run_id, cancel }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.cancel.cancel();
        finish_run(&self.run_id);
    }
}

pub(crate) fn register_run(run_id: &str) -> CancellationToken {
    let token = CancellationToken::new();
    let mut runs = ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    runs.insert(run_id.to_string(), token.clone());
    token
}

pub(crate) fn finish_run(run_id: &str) {
    let mut runs = ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    runs.remove(run_id);
}

pub fn cancel_run(run_id: &str) -> bool {
    let token = {
        let runs = ACTIVE_RUNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        runs.get(run_id).cloned()
    };
    if let Some(token) = token {
        token.cancel();
        true
    } else {
        false
    }
}
