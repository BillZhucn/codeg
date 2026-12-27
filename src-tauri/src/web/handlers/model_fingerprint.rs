use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::model_fingerprint::{
    model_fingerprint_agent_detect_core, model_fingerprint_agent_probe_core,
    model_fingerprint_analyze_core, model_fingerprint_bank_status_core,
    model_fingerprint_cancel_core, model_fingerprint_detect_core,
    model_fingerprint_generate_challenges_core, model_fingerprint_history_delete_core,
    model_fingerprint_history_list_core, model_fingerprint_history_save_core,
    model_fingerprint_list_agent_models_core, model_fingerprint_probe_core,
    ModelFingerprintDetectParams, ModelFingerprintProbeParams,
};
use crate::model_fingerprint::agent::{
    AgentDetectParams, AgentModelListResult, AgentProbeParams,
};
use crate::model_fingerprint::history::HistoryEntry;
use crate::model_fingerprint::probe::ProbeResult;
use crate::model_fingerprint::{Analysis, BankStatus, Challenge, DetectResult, Output};
use crate::models::agent::AgentType;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BankStatusParams {
    #[serde(default)]
    pub refresh: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GenerateChallengesParams {
    #[serde(default)]
    pub count: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBody {
    pub params: ModelFingerprintProbeParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectBody {
    pub params: ModelFingerprintDetectParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAgentModelsParams {
    pub agent_type: AgentType,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProbeBody {
    pub params: AgentProbeParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectBody {
    pub params: AgentDetectParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelParams {
    pub run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeParams {
    pub outputs: Vec<Output>,
    #[serde(default)]
    pub strict: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySaveParams {
    pub entry: HistoryEntry,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDeleteParams {
    #[serde(default)]
    pub id: Option<String>,
}

pub async fn model_fingerprint_bank_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<BankStatusParams>,
) -> Result<Json<BankStatus>, AppCommandError> {
    Ok(Json(
        model_fingerprint_bank_status_core(&state.data_dir, params.refresh.unwrap_or(false)).await,
    ))
}

pub async fn model_fingerprint_generate_challenges(
    Json(params): Json<GenerateChallengesParams>,
) -> Result<Json<Vec<Challenge>>, AppCommandError> {
    model_fingerprint_generate_challenges_core(params.count.unwrap_or(3)).map(Json)
}

pub async fn model_fingerprint_probe(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<ProbeBody>,
) -> Result<Json<ProbeResult>, AppCommandError> {
    model_fingerprint_probe_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn model_fingerprint_detect(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<DetectBody>,
) -> Result<Json<DetectResult>, AppCommandError> {
    model_fingerprint_detect_core(&state.db, &state.emitter, &state.data_dir, body.params)
        .await
        .map(Json)
}

pub async fn model_fingerprint_list_agent_models(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAgentModelsParams>,
) -> Result<Json<AgentModelListResult>, AppCommandError> {
    model_fingerprint_list_agent_models_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        params.agent_type,
    )
    .await
    .map(Json)
}

pub async fn model_fingerprint_agent_probe(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<AgentProbeBody>,
) -> Result<Json<ProbeResult>, AppCommandError> {
    model_fingerprint_agent_probe_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        body.params,
    )
    .await
    .map(Json)
}

pub async fn model_fingerprint_agent_detect(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<AgentDetectBody>,
) -> Result<Json<DetectResult>, AppCommandError> {
    model_fingerprint_agent_detect_core(
        &state.connection_manager,
        &state.db,
        &state.emitter,
        &state.data_dir,
        body.params,
    )
    .await
    .map(Json)
}

pub async fn model_fingerprint_cancel(
    Json(params): Json<CancelParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(model_fingerprint_cancel_core(&params.run_id)))
}

pub async fn model_fingerprint_analyze(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AnalyzeParams>,
) -> Result<Json<Analysis>, AppCommandError> {
    model_fingerprint_analyze_core(
        &state.data_dir,
        params.outputs,
        params.strict.unwrap_or(false),
    )
    .await
    .map(Json)
}

pub async fn model_fingerprint_history_list(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<HistoryEntry>>, AppCommandError> {
    model_fingerprint_history_list_core(&state.data_dir)
        .await
        .map(Json)
}

pub async fn model_fingerprint_history_save(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<HistorySaveParams>,
) -> Result<Json<Vec<HistoryEntry>>, AppCommandError> {
    model_fingerprint_history_save_core(&state.data_dir, params.entry)
        .await
        .map(Json)
}

pub async fn model_fingerprint_history_delete(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<HistoryDeleteParams>,
) -> Result<Json<Vec<HistoryEntry>>, AppCommandError> {
    model_fingerprint_history_delete_core(&state.data_dir, params.id)
        .await
        .map(Json)
}
