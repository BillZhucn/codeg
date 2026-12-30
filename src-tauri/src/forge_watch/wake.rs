//! Session wake-up delivery for forge-watch events.
//!
//! Reuses Codeg's existing live-connection lookup, steering, and offline
//! session resume primitives (mirroring `commands::session_messaging`).

use std::collections::BTreeMap;
use std::path::Path;

use crate::acp::error::AcpError;
use crate::acp::ext_launch::LaunchPurpose;
use crate::acp::feedback::{FeedbackSubmitOutcome, MAX_FEEDBACK_CHARS};
use crate::acp::manager::ConnectionManager;
use crate::acp::prompt_admission::PromptSource;
use crate::acp::types::{ConnectionStatus, PromptInputBlock, PromptSendOutcome};
use crate::db::service::{agent_setting_service, folder_service};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::EventEmitter;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeOutcome {
    Delivered,
    /// Target is blocked on user input, mid-turn with steering disabled/too
    /// long, or transiently unavailable. Keep buffered and retry next tick.
    Deferred,
    /// Target conversation was deleted; end all watches for it.
    ConversationDeleted,
}

pub async fn deliver_wake_message(
    db: &AppDatabase,
    manager: &ConnectionManager,
    emitter: &EventEmitter,
    data_dir: &Path,
    conversation_id: i32,
    message: String,
) -> WakeOutcome {
    let target = match super::live_conversation(db, conversation_id).await {
        Ok(Some(row)) => row,
        Ok(None) => return WakeOutcome::ConversationDeleted,
        Err(e) => {
            tracing::warn!("[forge_watch] could not look up session #{conversation_id}: {e}");
            return WakeOutcome::Deferred;
        }
    };

    let instance = target.agent_instance.clone().unwrap_or_else(|| codeg_protocol::agent::AgentInstanceId::default_for(target.agent_type));
    let fence = manager.relocation_fence(&db.conn, target.id).await;
    let dir = fence.as_ref().map(|(_, path)| path.as_str());
    let live_conn = match manager
        .find_connection_by_conversation_id_in(target.id, Some(&instance), dir)
        .await
    {
        Some(id) => Some(id),
        None => match target
            .external_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(ext_id) => {
                manager
                    .find_connection_by_external_id_in(ext_id, target.agent_type, Some(&instance), dir)
                    .await
            }
            None => None,
        },
    };

    if let Some(conn_id) = live_conn {
        if !manager.matches_saved_session(&conn_id, &target).await {
            return WakeOutcome::Deferred;
        }
        if let Some(state_arc) = manager.get_state(&conn_id).await {
            let (status, turn_in_flight, blocked_on_user) = {
                let s = state_arc.read().await;
                let (running, waiting) = manager.session_action_status(&s);
                (s.status.clone(), running, waiting)
            };
            if !matches!(status, ConnectionStatus::Disconnected | ConnectionStatus::Error) {
                if blocked_on_user {
                    return WakeOutcome::Deferred;
                }
                if turn_in_flight {
                    if message.chars().count() > MAX_FEEDBACK_CHARS {
                        return WakeOutcome::Deferred;
                    }
                    return match manager
                        .submit_feedback_for_turn(
                            &conn_id,
                            message,
                            None,
                            None,
                            PromptSource::automation(),
                        )
                        .await
                    {
                        Ok(FeedbackSubmitOutcome::Submitted { item }) => {
                            if matches!(
                                item.status,
                                crate::acp::feedback::FeedbackStatus::Failed
                            ) {
                                WakeOutcome::Deferred
                            } else {
                                WakeOutcome::Delivered
                            }
                        }
                        Ok(FeedbackSubmitOutcome::Rerouted(reroute)) => {
                            if let Some(handle) = reroute.handle {
                                crate::acp::prompt_admission::release_prompt_handles(&[handle]);
                            }
                            WakeOutcome::Deferred
                        }
                        _ => WakeOutcome::Deferred,
                    };
                }
                return match manager
                    .send_prompt_linked_with_suffix(
                        db,
                        &conn_id,
                        vec![PromptInputBlock::Text { text: message }],
                        Some(target.folder_id),
                        Some(target.id),
                        None,
                        Vec::new(),
                        PromptSource::automation(),
                    )
                    .await
                    .and_then(PromptSendOutcome::into_result)
                {
                    Ok(_) => WakeOutcome::Delivered,
                    Err(_) => WakeOutcome::Deferred,
                };
            }
        }
    }

    // Target is offline — wake it from its stored `external_id`.
    let Some(external_id) = target.external_id.clone().filter(|id| !id.trim().is_empty()) else {
        return WakeOutcome::Deferred;
    };
    if is_agent_disabled(&db.conn, target.agent_type).await {
        return WakeOutcome::Deferred;
    }
    let Some(folder) = folder_service::get_folder_by_id(&db.conn, target.folder_id)
        .await
        .ok()
        .flatten()
    else {
        return WakeOutcome::Deferred;
    };

    let launch = match crate::commands::acp::resolve_for_spawn(
        db,
        &instance,
        Some(&external_id),
        data_dir,
    )
    .await
    {
        Ok(env) => env,
        Err(e) => {
            tracing::warn!("[forge_watch] failed to build runtime env for session #{conversation_id}: {e}");
            return WakeOutcome::Deferred;
        }
    };

    let selection = crate::commands::acp::resolve_connect_selection(
        &db.conn,
        manager,
        &instance,
        Some(target.id),
        Some(&external_id),
        None,
        BTreeMap::new(),
    )
    .await;

    let outcome = match manager
        .spawn_agent_for_conversation(
            LaunchPurpose::Session,
            instance,
            Some(folder.path),
            Some(external_id),
            launch,
            "forge-watch".to_string(),
            emitter.clone(),
            selection.mode_id.clone(),
            selection.config_values.clone(),
            selection.row_id.or(Some(target.id)),
            selection.folder_id.or(Some(target.folder_id)),
        )
        .await
    {
        Ok(o) => o,
        Err(e) => {
            tracing::warn!("[forge_watch] failed to resume session #{conversation_id}: {e}");
            return WakeOutcome::Deferred;
        }
    };
    if let Some(err) = outcome.failure {
        tracing::warn!("[forge_watch] spawn aborted for session #{conversation_id}: {}", err.message);
        return WakeOutcome::Deferred;
    }

    if outcome.reused && !manager.matches_saved_session(&outcome.connection_id, &target).await {
        return WakeOutcome::Deferred;
    }
    let Some(state) = manager.get_state(&outcome.connection_id).await else {
        return WakeOutcome::Deferred;
    };
    if manager.session_action_status(&*state.read().await) != (false, false) {
        return WakeOutcome::Deferred;
    }
    if let Some(row_id) = selection.row_id.filter(|_| !outcome.reused) {
        if let Err(err) = manager
            .bind_selection_conversation(
                &outcome.connection_id,
                row_id,
                selection.composer_mode_id,
            )
            .await
        {
            let _ = manager.disconnect(&outcome.connection_id).await;
            tracing::warn!("[forge_watch] failed to bind resumed session #{conversation_id}: {err}");
            return WakeOutcome::Deferred;
        }
    }

    let send_res = manager
        .send_prompt_linked_with_suffix(
            db,
            &outcome.connection_id,
            vec![PromptInputBlock::Text { text: message }],
            Some(target.folder_id),
            Some(target.id),
            None,
            Vec::new(),
            PromptSource::automation(),
        )
        .await
        .and_then(PromptSendOutcome::into_result);

    match send_res {
        Ok(_) => WakeOutcome::Delivered,
        Err(e) => {
            if !outcome.reused && !matches!(e, AcpError::TurnInProgress) {
                let should_disconnect = match manager.get_state(&outcome.connection_id).await {
                    Some(state_arc) => manager.session_action_status(&*state_arc.read().await) == (false, false),
                    None => false,
                };
                if should_disconnect {
                    let _ = manager.disconnect(&outcome.connection_id).await;
                }
            }
            tracing::warn!("[forge_watch] wake send failed for session #{conversation_id}: {e}");
            WakeOutcome::Deferred
        }
    }
}

async fn is_agent_disabled(conn: &sea_orm::DatabaseConnection, agent_type: AgentType) -> bool {
    let Ok(rows) = agent_setting_service::list(conn).await else {
        // Do not start an offline agent until its settings can be checked.
        return true;
    };
    rows.into_iter().any(|row| {
        !row.enabled && serde_json::from_str::<AgentType>(&row.agent_type).ok() == Some(agent_type)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_a_successful_lookup_can_report_conversation_deleted() {
        let manager = ConnectionManager::new();
        let dir = tempfile::tempdir().unwrap();
        let db = AppDatabase {
            conn: sea_orm::Database::connect("sqlite::memory:").await.unwrap(),
        };
        let outcome = deliver_wake_message(
            &db, &manager, &EventEmitter::Noop, dir.path(), 42, "wake".into(),
        )
        .await;
        assert_eq!(outcome, WakeOutcome::Deferred);

        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let outcome = deliver_wake_message(
            &db, &manager, &EventEmitter::Noop, dir.path(), 42, "wake".into(),
        )
        .await;
        assert_eq!(outcome, WakeOutcome::ConversationDeleted);
    }
}
