use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::usage_limits::{
    usage_limits_public_reset_status_core, usage_limits_history_core, usage_limits_refresh_core,
    usage_limits_save_settings_core, usage_limits_snapshot_core,
};
use crate::usage_limits::model::{
    UsageLimitsHistorySnapshot, UsageLimitsSettings, UsageLimitsSnapshot,
};
use crate::usage_limits::public_reset::{PublicResetStatus, ResetSite};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitsHistoryParams {
    #[serde(default)]
    pub range_hours: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitsPublicResetParams {
    #[serde(default)]
    pub lang: Option<String>,
    #[serde(default)]
    pub manual: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitsRefreshParams {
    #[serde(default)]
    pub ids: Option<Vec<String>>,
    #[serde(default)]
    pub manual: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimitsSaveSettingsParams {
    pub settings: UsageLimitsSettings,
}

pub async fn usage_limits_snapshot(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<UsageLimitsSnapshot>, AppCommandError> {
    Ok(Json(
        usage_limits_snapshot_core(&state.db, &state.data_dir).await,
    ))
}

pub async fn usage_limits_history(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UsageLimitsHistoryParams>,
) -> Result<Json<UsageLimitsHistorySnapshot>, AppCommandError> {
    Ok(Json(
        usage_limits_history_core(&state.db, &state.data_dir, params.range_hours).await,
    ))
}

pub async fn usage_limits_refresh(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UsageLimitsRefreshParams>,
) -> Result<Json<UsageLimitsSnapshot>, AppCommandError> {
    Ok(Json(
        usage_limits_refresh_core(
            &state.db,
            &state.emitter,
            &state.data_dir,
            params.ids,
            params.manual.unwrap_or(false),
        )
        .await,
    ))
}

pub async fn usage_limits_save_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UsageLimitsSaveSettingsParams>,
) -> Result<Json<UsageLimitsSnapshot>, AppCommandError> {
    let snapshot = usage_limits_save_settings_core(
        &state.db,
        &state.emitter,
        &state.data_dir,
        params.settings,
    )
    .await?;
    Ok(Json(snapshot))
}

pub async fn usage_limits_codex_reset_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UsageLimitsPublicResetParams>,
) -> Result<Json<PublicResetStatus>, AppCommandError> {
    Ok(Json(
        usage_limits_public_reset_status_core(
            &state.db,
            ResetSite::Codex,
            params.lang,
            params.manual.unwrap_or(false),
        )
        .await,
    ))
}

pub async fn usage_limits_agy_reset_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UsageLimitsPublicResetParams>,
) -> Result<Json<PublicResetStatus>, AppCommandError> {
    Ok(Json(
        usage_limits_public_reset_status_core(
            &state.db,
            ResetSite::Antigravity,
            params.lang,
            params.manual.unwrap_or(false),
        )
        .await,
    ))
}
