use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::model_fingerprint::{
    model_fingerprint_analyze_core, model_fingerprint_bank_status_core,
    model_fingerprint_cancel_core, model_fingerprint_detect_core,
    model_fingerprint_generate_challenges_core, ModelFingerprintDetectParams,
};
use crate::model_fingerprint::{Analysis, BankStatus, Challenge, DetectResult, Output};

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
pub struct DetectBody {
    pub params: ModelFingerprintDetectParams,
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

pub async fn model_fingerprint_detect(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<DetectBody>,
) -> Result<Json<DetectResult>, AppCommandError> {
    model_fingerprint_detect_core(&state.db, &state.emitter, &state.data_dir, body.params)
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
