//! Periodic background task that imports external CLI conversations into Codeg's
//! open regular folders without resurrecting soft-deleted conversations.

use std::collections::HashSet;
use std::time::Duration;

use tauri::Manager;

use crate::acp::manager::ConnectionManager;
use crate::chat_channel::manager::ChatChannelManager;
use crate::db::service::{folder_service, import_service};
use crate::db::AppDatabase;
use crate::models::AgentType;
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

pub const RECONCILE_STARTUP_DELAY_SECS: u64 = 3;

/// One-shot startup pass that restores `updated_at` for settled Codex
/// conversations whose stored timestamps were inflated by passive rollout
/// events (`thread_settings_applied`, etc.) or read-time binds before this fix.
pub async fn reconcile_codex_activity_startup_task(app: tauri::AppHandle) {
    tokio::time::sleep(Duration::from_secs(RECONCILE_STARTUP_DELAY_SECS)).await;
    let conn = app.state::<AppDatabase>().conn.clone();
    match crate::db::service::import_service::reconcile_codex_inflated_timestamps_once(&conn).await
    {
        Ok(Some((healed, folder_ids))) if healed > 0 => {
            let emitter = EventEmitter::from_app(&app);
            emit_event(
                &emitter,
                CONVERSATIONS_BULK_CHANGED_EVENT,
                ConversationsBulkChanged {
                    imported: 0,
                    updated: healed,
                    folder_ids: folder_ids.clone(),
                },
            );
            tracing::info!(
                updated = healed,
                folders = folder_ids.len(),
                "[auto_sync] reconciled inflated Codex conversation timestamps"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(
                error = ?err,
                "[auto_sync] failed to reconcile inflated Codex conversation timestamps"
            );
        }
    }

    match crate::db::service::import_service::reconcile_codex_external_sessions_once(&conn).await {
        Ok(Some((cleaned, folder_ids))) if cleaned > 0 => {
            let emitter = EventEmitter::from_app(&app);
            emit_event(
                &emitter,
                CONVERSATIONS_BULK_CHANGED_EVENT,
                ConversationsBulkChanged {
                    imported: 0,
                    updated: cleaned,
                    folder_ids: folder_ids.clone(),
                },
            );
            tracing::info!(
                cleaned,
                folders = folder_ids.len(),
                "[auto_sync] soft-deleted historical Codex Companion / exec sessions"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(
                error = ?err,
                "[auto_sync] failed to clean historical Codex Companion / exec sessions"
            );
        }
    }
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

/// Collect every `(agent_type, external_id)` (plus any continuation ancestor
/// session IDs) currently held in memory by `ConnectionManager`.
///
/// Sampled both before and after the background disk scan so a live ACP
/// connection opened before or during the scan is never inserted as a
/// background ghost row before its first prompt binds `external_id`.
async fn collect_active_live_sessions(
    manager: &ConnectionManager,
) -> HashSet<(AgentType, String)> {
    let connections = manager.list_connections().await;
    let mut live = HashSet::with_capacity(connections.len());
    for info in connections {
        let Some(state) = manager.get_state(&info.id).await else {
            continue;
        };
        let external_id = state.read().await.external_id.clone();
        if let Some(eid) = external_id.filter(|id| !id.is_empty()) {
            for ancestor in crate::acp::continued_session_ids(&info.id, info.agent_type, &eid) {
                live.insert((info.agent_type, ancestor));
            }
            live.insert((info.agent_type, eid));
        }
    }
    live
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

    let folder_targets: Vec<(i32, String)> = folders
        .into_iter()
        .map(|folder| (folder.id, folder.path))
        .collect();

    let connection_manager = app.state::<ConnectionManager>();
    let mut active_live = collect_active_live_sessions(&connection_manager).await;

    if crate::commands::conversations::is_import_in_progress() {
        tracing::debug!(
            "[auto_sync] manual import in progress before scan; skipping background cycle"
        );
        return;
    }

    // Scan all local agent stores ONCE per cycle (instead of once per open folder).
    let summaries = import_service::collect_all_local_summaries_once(&conn).await;
    let Some(_import_guard) = crate::commands::conversations::try_lock_import_guard() else {
        tracing::debug!("[auto_sync] manual import in progress; skipping background cycle");
        return;
    };
    active_live.extend(collect_active_live_sessions(&connection_manager).await);

    let result = match import_service::auto_sync_summaries_for_folders(
        &conn,
        &folder_targets,
        &summaries,
        &active_live,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            tracing::debug!(error = ?err, "[auto_sync] batch folder sync skipped");
            return;
        }
    };
    drop(_import_guard);

    let emitter = EventEmitter::from_app(app);
    let chat_channel_manager = app.state::<ChatChannelManager>();
    for &conversation_id in &result.updated_conversation_ids {
        crate::commands::conversation_ops::emit_conversation_upsert(
            &emitter,
            &conn,
            conversation_id,
        )
        .await;
        crate::commands::conversations::spawn_sync_conversation_title_until_current(
            conn.clone(),
            chat_channel_manager.clone_ref(),
            conversation_id,
        );
    }

    if result.imported > 0 || result.updated > 0 {
        emit_event(
            &emitter,
            CONVERSATIONS_BULK_CHANGED_EVENT,
            ConversationsBulkChanged {
                imported: result.imported,
                updated: result.updated,
                folder_ids: result.touched_folder_ids.clone(),
            },
        );
        tracing::info!(
            imported = result.imported,
            updated = result.updated,
            folders = result.touched_folder_ids.len(),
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
