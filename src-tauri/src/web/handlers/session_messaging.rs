//! HTTP handlers for cross-session messaging settings — web-mode mirror of
//! `commands::session_messaging`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::session_messaging::{
    load_session_messaging_settings, set_session_messaging_settings_core, SessionMessagingSettings,
};

pub async fn get_session_messaging_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<SessionMessagingSettings>, AppCommandError> {
    Ok(Json(load_session_messaging_settings(&state.db.conn).await))
}

#[derive(Deserialize)]
pub struct SetSessionMessagingSettingsParams {
    pub settings: SessionMessagingSettings,
}

pub async fn set_session_messaging_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetSessionMessagingSettingsParams>,
) -> Result<Json<SessionMessagingSettings>, AppCommandError> {
    let saved = set_session_messaging_settings_core(
        &state.db.conn,
        &state.session_messaging_config,
        &state.emitter,
        params.settings,
    )
    .await?;
    Ok(Json(saved))
}
