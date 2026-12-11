//! Periodic background task that imports external CLI conversations into Codeg's
//! open regular folders without resurrecting soft-deleted conversations.

use std::time::Duration;

use tauri::Manager;

use crate::chat_channel::manager::ChatChannelManager;
use crate::db::service::folder_service;
use crate::db::AppDatabase;
use crate::web::event_bridge::{
    emit_event, ConversationsBulkChanged, EventEmitter, CONVERSATIONS_BULK_CHANGED_EVENT,
};

pub const DEFAULT_AUTO_SYNC_INTERVAL_SECS: u64 = 120;
pub const STARTUP_DELAY_SECS: u64 = 25;
pub const MIN_AUTO_SYNC_INTERVAL_SECS: u64 = 15;

pub(crate) fn parse_interval_secs(raw: Option<&str>) -> Option<Duration> {
    let secs = match raw {
        Some(text) => text
            .trim()
            .parse::<u64>()
            .unwrap_or(DEFAULT_AUTO_SYNC_INTERVAL_SECS),
        None => DEFAULT_AUTO_SYNC_INTERVAL_SECS,
    };
    if secs == 0 {
        return None;
    }
    Some(Duration::from_secs(secs.max(MIN_AUTO_SYNC_INTERVAL_SECS)))
}

/// Read the sync interval from `CODEG_AUTO_SYNC_INTERVAL_SECS`, falling back
/// to `DEFAULT_AUTO_SYNC_INTERVAL_SECS`. A `0` value disables background sync;
/// non-zero values are clamped to at least `MIN_AUTO_SYNC_INTERVAL_SECS`.
pub fn auto_sync_interval_from_env() -> Option<Duration> {
    let raw = std::env::var("CODEG_AUTO_SYNC_INTERVAL_SECS").ok();
    parse_interval_secs(raw.as_deref())
}

/// Long-running background task that periodically syncs external CLI sessions
/// into existing non-chat folders (`folder_service::list_folders` excludes
/// `FolderKind::Chat`).
pub async fn auto_sync_task(app: tauri::AppHandle, interval: Duration) {
    tokio::time::sleep(Duration::from_secs(STARTUP_DELAY_SECS)).await;
    loop {
        sync_once(&app).await;
        tokio::time::sleep(interval).await;
    }
}

async fn sync_once(app: &tauri::AppHandle) {
    let conn = app.state::<AppDatabase>().conn.clone();
    let folders = match folder_service::list_folders(&conn).await {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!(error = ?err, "[auto_sync] failed to list folders");
            return;
        }
    };
    if folders.is_empty() {
        return;
    }

    let emitter = EventEmitter::from_app(app);
    let chat_channel_manager = app.state::<ChatChannelManager>();
    let mut total_imported: u32 = 0;
    let mut total_updated: u32 = 0;
    let mut touched_folder_ids: Vec<i32> = Vec::new();

    for folder in folders {
        match crate::commands::conversations::import_local_conversations_core(
            &conn,
            &emitter,
            &chat_channel_manager,
            folder.id,
        )
        .await
        {
            Ok(result) => {
                if result.imported > 0 || result.updated > 0 || result.restored > 0 {
                    total_imported = total_imported.saturating_add(result.imported);
                    total_updated = total_updated.saturating_add(result.updated);
                    touched_folder_ids.push(folder.id);
                }
            }
            Err(err) => {
                // Concurrent manual import holds IMPORT_GUARD; skip quietly this cycle.
                tracing::debug!(
                    folder_id = folder.id,
                    error = ?err,
                    "[auto_sync] folder import skipped"
                );
            }
        }
    }

    if total_imported > 0 || total_updated > 0 {
        emit_event(
            &emitter,
            CONVERSATIONS_BULK_CHANGED_EVENT,
            ConversationsBulkChanged {
                imported: total_imported,
                updated: total_updated,
                folder_ids: touched_folder_ids.clone(),
            },
        );
        tracing::info!(
            imported = total_imported,
            updated = total_updated,
            folders = touched_folder_ids.len(),
            "[auto_sync] synced external CLI conversations"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_parsing_respects_disable_default_and_floor() {
        assert_eq!(
            parse_interval_secs(None),
            Some(Duration::from_secs(DEFAULT_AUTO_SYNC_INTERVAL_SECS))
        );
        assert_eq!(parse_interval_secs(Some("0")), None);
        assert_eq!(parse_interval_secs(Some(" 0 ")), None);
        assert_eq!(
            parse_interval_secs(Some("5")),
            Some(Duration::from_secs(MIN_AUTO_SYNC_INTERVAL_SECS))
        );
        assert_eq!(
            parse_interval_secs(Some("90")),
            Some(Duration::from_secs(90))
        );
        assert_eq!(
            parse_interval_secs(Some("bad")),
            Some(Duration::from_secs(DEFAULT_AUTO_SYNC_INTERVAL_SECS))
        );
    }
}
