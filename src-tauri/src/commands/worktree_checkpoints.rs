use std::path::Path;

use sea_orm::DatabaseConnection;
use serde::Deserialize;

use crate::{
    acp::manager::ConnectionManager,
    app_error::AppCommandError,
    db::{
        entities::folder::FolderKind,
        service::{conversation_service, folder_service},
    },
    models::message::{MessageTurn, TurnRole},
    parsers::codex::CodexText,
    worktree_checkpoint::{self, WorktreeCheckpointRestorePreview},
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWorktreeCheckpointRestoreInput {
    pub conversation_id: i32,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub agent_message_id: Option<String>,
    #[serde(default)]
    pub user_index: Option<usize>,
    #[serde(default)]
    pub text: Option<String>,
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn resolve_target_user_index(
    turns: &[MessageTurn],
    input: &PreviewWorktreeCheckpointRestoreInput,
) -> Option<usize> {
    let user_turns: Vec<&MessageTurn> = turns
        .iter()
        .filter(|t| matches!(t.role, TurnRole::User))
        .collect();
    if user_turns.is_empty() {
        return None;
    }

    if let Some(idx) = input
        .agent_message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|amid| {
            user_turns
                .iter()
                .position(|t| t.agent_message_id.as_deref() == Some(amid))
        })
    {
        return Some(idx);
    }

    if let Some(idx) = input
        .turn_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|tid| user_turns.iter().position(|t| t.id == tid))
    {
        return Some(idx);
    }

    if let Some(idx) = input.user_index.filter(|&i| i < user_turns.len()) {
        if let Some(expected_text) = input.text.as_deref() {
            let actual = crate::acp::rewind::user_turn_text(user_turns[idx]);
            if normalize_ws(&actual) == normalize_ws(expected_text) {
                return Some(idx);
            }
        } else {
            return Some(idx);
        }
    }

    if let Some(expected_text) = input.text.as_deref() {
        let needle = normalize_ws(expected_text);
        if !needle.is_empty() {
            let matches: Vec<usize> = user_turns
                .iter()
                .enumerate()
                .filter_map(|(idx, t)| {
                    (normalize_ws(&crate::acp::rewind::user_turn_text(t)) == needle).then_some(idx)
                })
                .collect();
            if matches.len() == 1 {
                return Some(matches[0]);
            }
        }
    }

    None
}

pub async fn preview_worktree_checkpoint_restore_core(
    conn: &DatabaseConnection,
    manager: &ConnectionManager,
    input: PreviewWorktreeCheckpointRestoreInput,
) -> Result<WorktreeCheckpointRestorePreview, AppCommandError> {
    let row = conversation_service::get_by_id(conn, input.conversation_id)
        .await
        .map_err(AppCommandError::from)?;
    if row.parent_id.is_some() {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "delegated_conversation",
        ));
    }

    let Some(folder) = folder_service::get_folder_by_id(conn, row.folder_id)
        .await
        .map_err(AppCommandError::from)?
    else {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "not_linked_worktree",
        ));
    };
    if folder.kind == FolderKind::Chat
        || !worktree_checkpoint::is_linked_worktree_dir(Path::new(&folder.path))
    {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "not_linked_worktree",
        ));
    }

    let shared_live = manager
        .has_other_live_connection_in_dir(None, input.conversation_id, &folder.path)
        .await;
    if shared_live {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "shared_worktree",
        ));
    }

    // A timeline id belongs to the live source. Never fall back to an
    // ordinal in joined history if the message or connection has changed.
    let resolved_user_index = if let Some(item) = input.item_id.as_deref() {
        let found = crate::commands::acp::acp_find_connection_for_conversation_core(
            manager, conn, input.conversation_id, row.external_id.as_deref(),
            row.agent_type, false,
        ).await.ok().flatten().and_then(|info| info.connection_id);
        match (found, input.text.as_deref()) {
            (Some(conn_id), Some(text)) if manager.matches_saved_session(&conn_id, &row).await => {
                manager.edit_user_index(&conn_id, item, text).await.ok()
            }
            _ => None,
        }
    } else {
        match crate::commands::conversation_ops::get_folder_conversation_with_text(
            conn, input.conversation_id, CodexText::Display,
        ).await {
            Ok((detail, _)) if !detail.incomplete => resolve_target_user_index(&detail.turns, &input),
            _ => None,
        }
    };

    let Some(user_index) = resolved_user_index else {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_not_found",
            None,
        ));
    };

    worktree_checkpoint::preview_checkpoint_restore(
        conn,
        input.conversation_id,
        folder.id,
        &folder.path,
        row.external_id.as_deref(),
        user_index,
        false,
    )
    .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn preview_worktree_checkpoint_restore(
    db: tauri::State<'_, crate::db::AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    input: PreviewWorktreeCheckpointRestoreInput,
) -> Result<WorktreeCheckpointRestorePreview, AppCommandError> {
    preview_worktree_checkpoint_restore_core(&db.conn, &manager, input).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::message::ContentBlock;
    use chrono::Utc;

    fn user_turn(id: &str, text: &str, amid: Option<&str>) -> MessageTurn {
        MessageTurn {
            send_id: None,
            extension_appended: Vec::new(),
            id: id.to_string(),
            role: TurnRole::User,
            blocks: vec![ContentBlock::Text {
                text: text.to_string(),
            }],
            timestamp: Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: amid.map(str::to_string),
        }
    }

    #[test]
    fn resolves_user_index_from_agent_message_id_turn_id_or_unique_text() {
        let turns = vec![
            user_turn("turn-0", "first prompt", Some("u-0")),
            user_turn("turn-2", "second   prompt", Some("u-1")),
            user_turn("turn-4", "third prompt", None),
        ];

        assert_eq!(
            resolve_target_user_index(
                &turns,
                &PreviewWorktreeCheckpointRestoreInput {
                    conversation_id: 1,
                    item_id: None,
                    turn_id: None,
                    agent_message_id: Some("u-1".into()),
                    user_index: None,
                    text: None,
                }
            ),
            Some(1)
        );
        assert_eq!(
            resolve_target_user_index(
                &turns,
                &PreviewWorktreeCheckpointRestoreInput {
                    conversation_id: 1,
                    item_id: None,
                    turn_id: Some("turn-4".into()),
                    agent_message_id: None,
                    user_index: None,
                    text: None,
                }
            ),
            Some(2)
        );
        assert_eq!(
            resolve_target_user_index(
                &turns,
                &PreviewWorktreeCheckpointRestoreInput {
                    conversation_id: 1,
                    item_id: None,
                    turn_id: None,
                    agent_message_id: None,
                    user_index: None,
                    text: Some("second prompt\n".into()),
                }
            ),
            Some(1)
        );
    }
}
