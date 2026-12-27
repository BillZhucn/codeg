//! HTTP handlers for session-scoped forge watches — web-mode mirror of
//! `commands::forge_watch`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::acp::forge_watch::ForgeWatchSummary;
use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::forge_watch::{
    load_forge_watch_settings, set_forge_watch_settings_core, ForgeWatchSettings,
};

pub async fn get_forge_watch_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ForgeWatchSettings>, AppCommandError> {
    Ok(Json(load_forge_watch_settings(&state.db.conn).await))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetForgeWatchSettingsParams {
    pub settings: ForgeWatchSettings,
}

pub async fn set_forge_watch_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetForgeWatchSettingsParams>,
) -> Result<Json<ForgeWatchSettings>, AppCommandError> {
    let saved = set_forge_watch_settings_core(
        &state.db.conn,
        &state.forge_watch_config,
        &state.emitter,
        params.settings,
    )
    .await?;
    if !saved.enabled {
        state.forge_watch_service.reconcile_after_disabled().await;
    }
    Ok(Json(saved))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionForgeWatchesParams {
    pub conversation_id: i32,
}

pub async fn list_session_forge_watches(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListSessionForgeWatchesParams>,
) -> Result<Json<Vec<ForgeWatchSummary>>, AppCommandError> {
    Ok(Json(
        state
            .forge_watch_service
            .list_active_for_conversation(params.conversation_id)
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelSessionForgeWatchParams {
    pub watch_id: String,
}

pub async fn cancel_session_forge_watch(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CancelSessionForgeWatchParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(
        state
            .forge_watch_service
            .cancel_by_watch_id(&params.watch_id)
            .await?,
    ))
}
