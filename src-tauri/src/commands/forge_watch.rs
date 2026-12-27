//! Settings and UI commands for session-scoped PR and GitHub Actions
//! workflow-run watching (`forge_watch.enabled`, default ON).

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};

use crate::acp::forge_watch::{ForgeWatchConfig, ForgeWatchRuntimeConfig, ForgeWatchSummary};
use crate::app_error::AppCommandError;
use crate::db::service::app_metadata_service;
use crate::web::event_bridge::{emit_event, EventEmitter, FORGE_WATCH_SETTINGS_CHANGED_EVENT};

pub const KEY_FORGE_WATCH_ENABLED: &str = "forge_watch.enabled";

/// On by default (`enabled: true`). Users can turn PR / workflow-run watching
/// off in Collaboration settings or the status-bar popover; the flag is
/// re-checked dynamically on every tool call and poller tick.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ForgeWatchSettings {
    pub enabled: bool,
}

impl Default for ForgeWatchSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

impl ForgeWatchSettings {
    fn into_runtime_config(self) -> ForgeWatchConfig {
        ForgeWatchConfig {
            enabled: self.enabled,
        }
    }
}

pub async fn load_forge_watch_settings(conn: &DatabaseConnection) -> ForgeWatchSettings {
    let mut settings = ForgeWatchSettings::default();
    if let Ok(Some(raw)) = app_metadata_service::get_value(conn, KEY_FORGE_WATCH_ENABLED).await {
        if let Ok(v) = raw.parse::<bool>() {
            settings.enabled = v;
        }
    }
    settings
}

pub async fn apply_persisted_forge_watch_config(
    conn: &DatabaseConnection,
    config: &ForgeWatchRuntimeConfig,
) {
    let settings = load_forge_watch_settings(conn).await;
    config.set(settings.into_runtime_config()).await;
}

pub async fn set_forge_watch_settings_core(
    conn: &DatabaseConnection,
    config: &ForgeWatchRuntimeConfig,
    emitter: &EventEmitter,
    desired: ForgeWatchSettings,
) -> Result<ForgeWatchSettings, AppCommandError> {
    app_metadata_service::upsert_value(
        conn,
        KEY_FORGE_WATCH_ENABLED,
        &desired.enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    config.set(desired.clone().into_runtime_config()).await;
    emit_event(emitter, FORGE_WATCH_SETTINGS_CHANGED_EVENT, &desired);
    Ok(desired)
}

// -------- Tauri commands -----------------------------------------------------

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_forge_watch_settings(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<ForgeWatchSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(load_forge_watch_settings(&db.conn).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_forge_watch_settings(
    #[cfg(feature = "tauri-runtime")] app: tauri::AppHandle,
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    #[cfg(feature = "tauri-runtime")] config: tauri::State<'_, ForgeWatchRuntimeConfig>,
    #[cfg(feature = "tauri-runtime")] service: tauri::State<
        '_,
        std::sync::Arc<crate::forge_watch::ForgeWatchService>,
    >,
    settings: ForgeWatchSettings,
) -> Result<ForgeWatchSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        let emitter = EventEmitter::from_app(&app);
        let saved = set_forge_watch_settings_core(&db.conn, &config, &emitter, settings).await?;
        if !saved.enabled {
            service.reconcile_after_disabled().await;
        }
        Ok(saved)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = settings;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_session_forge_watches(
    #[cfg(feature = "tauri-runtime")] service: tauri::State<
        '_,
        std::sync::Arc<crate::forge_watch::ForgeWatchService>,
    >,
    conversation_id: i32,
) -> Result<Vec<ForgeWatchSummary>, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        service
            .list_active_for_conversation(conversation_id)
            .await
            .map_err(AppCommandError::from)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = conversation_id;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn cancel_session_forge_watch(
    #[cfg(feature = "tauri-runtime")] service: tauri::State<
        '_,
        std::sync::Arc<crate::forge_watch::ForgeWatchService>,
    >,
    watch_id: String,
) -> Result<bool, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        service.cancel_by_watch_id(&watch_id).await.map_err(AppCommandError::from)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = watch_id;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}
