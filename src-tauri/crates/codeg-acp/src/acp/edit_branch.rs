//! Lossless branching message edit (`< 1 / 2 >` version switcher) helpers.
//!
//! Instead of destructively truncating history via `_session/rewind` or
//! creating noisy `[Fork]` sidebar rows, point-fork-capable agents branch at the
//! edited message:
//! - Editing message 0 opens a fresh `session/new` in the same conversation row.
//! - Editing message `u > 0` forks from the nearest preceding assistant turn
//!   via `session/fork` + `_meta.jetbrains.air.fork`, refusing rather than
//!   silently falling back to a tail-fork when the preceding turn cannot be named.

use crate::acp::error::AcpError;
use crate::acp::fork::{
    check_fork_point_support, resolve_fork_point, ForkPoint, ANTIGRAVITY_FORK_POINT_MIN,
};
use crate::acp::rewind::user_turn_text;
use crate::models::agent::AgentType;
use crate::models::message::{MessageTurn, TurnRole};

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchEditTarget {
    pub turn_id: String,
    #[serde(default)]
    pub agent_message_id: Option<String>,
    #[serde(default)]
    pub user_index: Option<usize>,
    pub text: String,
    #[serde(default)]
    pub restore_files: bool,
    /// Identifies the exact checkpoint and worktree contents shown before confirmation.
    #[serde(default)]
    pub preview_token: Option<String>,
}

#[derive(Debug, Clone)]
pub enum BranchEditPlan {
    NewSession {
        fork_user_index: usize,
        original_text: String,
    },
    Fork {
        fork_user_index: usize,
        fork_point: ForkPoint,
        original_text: String,
    },
}

impl BranchEditPlan {
    pub fn fork_user_index(&self) -> usize {
        match self {
            Self::NewSession {
                fork_user_index, ..
            }
            | Self::Fork {
                fork_user_index, ..
            } => *fork_user_index,
        }
    }

    pub fn original_text(&self) -> &str {
        match self {
            Self::NewSession { original_text, .. } | Self::Fork { original_text, .. } => {
                original_text.as_str()
            }
        }
    }
}

/// Whether `agent_type` (at `agent_version`) supports point-accurate
/// branching edits (and therefore lossless `< 1 / 2 >` editing).
pub fn agent_supports_branch_edit(agent_type: AgentType, agent_version: Option<&str>) -> bool {
    match agent_type {
        AgentType::ClaudeCode | AgentType::Codex | AgentType::DeepSeek => true,
        AgentType::Antigravity => agent_version.is_some_and(|version| {
            crate::acp::connection::version_at_least(version, ANTIGRAVITY_FORK_POINT_MIN)
        }),
        _ => false,
    }
}

/// Whether an ACP fork error came from Antigravity refusing to branch a
/// conversation that has invoked sub-agents.
pub fn is_subagent_fork_refusal(err: &AcpError) -> bool {
    err.to_string().to_lowercase().contains("subagent")
}

/// Resolve how an edited message should branch `turns`.
///
/// `display_turns` is matched against `target.text` (matching what the UI shows),
/// while `fork_turns` (for Codex `CodexText::Fork`) supplies the native assistant
/// text/fingerprint used to build the `ForkPoint`.
pub fn resolve_branch_edit_plan(
    display_turns: &[MessageTurn],
    fork_turns: Option<&[MessageTurn]>,
    target: &BranchEditTarget,
    agent_type: AgentType,
    agent_version: Option<&str>,
) -> Result<BranchEditPlan, AcpError> {
    if !agent_supports_branch_edit(agent_type, agent_version) {
        return Err(AcpError::protocol(
            "This agent does not support editing a sent message".to_string(),
        ));
    }

    let wanted_agent_id = target
        .agent_message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let u_pos = display_turns
        .iter()
        .position(|t| {
            matches!(t.role, TurnRole::User)
                && match wanted_agent_id {
                    Some(aid) => t.agent_message_id.as_deref() == Some(aid),
                    None => t.id == target.turn_id,
                }
        })
        .or_else(|| {
            wanted_agent_id?;
            display_turns.iter().position(|t| {
                matches!(t.role, TurnRole::User)
                    && t.id == target.turn_id
                    && t.agent_message_id.is_none()
            })
        })
        .or_else(|| {
            if wanted_agent_id.is_some() {
                return None;
            }
            if !target.turn_id.starts_with("optimistic-") && !target.turn_id.starts_with("live-") {
                return None;
            }
            let wanted_user_idx = target.user_index?;
            display_turns
                .iter()
                .enumerate()
                .filter(|(_, t)| matches!(t.role, TurnRole::User))
                .nth(wanted_user_idx)
                .map(|(idx, _)| idx)
        })
        .ok_or_else(|| {
            AcpError::protocol(
                "The message to edit is not in the agent's history; reopen the \
                 conversation and try again"
                    .to_string(),
            )
        })?;

    let expected: String = target
        .text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if user_turn_text(&display_turns[u_pos]) != expected {
        return Err(AcpError::protocol(
            "The agent's history does not match the conversation on screen; reopen the \
             conversation and try again"
                .to_string(),
        ));
    }

    let fork_user_index = display_turns[..u_pos]
        .iter()
        .filter(|t| matches!(t.role, TurnRole::User))
        .count();

    if fork_user_index == 0 {
        return Ok(BranchEditPlan::NewSession {
            fork_user_index: 0,
            original_text: target.text.clone(),
        });
    }

    let prev_assistant = display_turns[..u_pos]
        .iter()
        .rev()
        .find(|t| matches!(t.role, TurnRole::Assistant))
        .ok_or_else(|| AcpError::RewindRefused("unavailable".to_string()))?;

    let point = resolve_fork_point(
        fork_turns.unwrap_or(display_turns),
        &prev_assistant.id,
        agent_type,
    )
    .ok_or_else(|| AcpError::RewindRefused("unavailable".to_string()))?;

    check_fork_point_support(agent_type, agent_version, Some(&point))
        .map_err(|_| AcpError::RewindRefused("unavailable".to_string()))?;

    Ok(BranchEditPlan::Fork {
        fork_user_index,
        fork_point: point,
        original_text: target.text.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::message::ContentBlock;
    use chrono::Utc;

    fn make_turn(
        id: &str,
        role: TurnRole,
        text: &str,
        agent_message_id: Option<&str>,
    ) -> MessageTurn {
        MessageTurn {
            send_id: None,
            extension_appended: Vec::new(),
            id: id.to_string(),
            role,
            blocks: if text.is_empty() {
                Vec::new()
            } else {
                vec![ContentBlock::Text {
                    text: text.to_string(),
                }]
            },
            timestamp: Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: agent_message_id.map(str::to_string),
        }
    }

    #[test]
    fn supports_branch_edit_gates_agents_and_antigravity_version() {
        assert!(agent_supports_branch_edit(AgentType::ClaudeCode, None));
        assert!(agent_supports_branch_edit(AgentType::Codex, None));
        assert!(agent_supports_branch_edit(AgentType::DeepSeek, None));
        assert!(agent_supports_branch_edit(
            AgentType::Antigravity,
            Some("1.5.28")
        ));
        assert!(agent_supports_branch_edit(
            AgentType::Antigravity,
            Some("1.5.32")
        ));
        assert!(!agent_supports_branch_edit(
            AgentType::Antigravity,
            Some("1.5.27")
        ));
        assert!(!agent_supports_branch_edit(AgentType::Antigravity, None));
        assert!(!agent_supports_branch_edit(AgentType::Grok, None));
    }

    #[test]
    fn resolves_first_user_message_to_new_session_plan() {
        let turns = vec![
            make_turn("turn-0", TurnRole::User, "hello world", None),
            make_turn("turn-1", TurnRole::Assistant, "hi there", Some("msg_1")),
        ];
        let plan = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "turn-0".into(),
                agent_message_id: None,
                user_index: None,
                text: "hello   world\n".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::ClaudeCode,
            None,
        )
        .expect("plan");
        assert!(matches!(
            plan,
            BranchEditPlan::NewSession {
                fork_user_index: 0,
                ..
            }
        ));
    }

    #[test]
    fn resolves_later_user_message_to_fork_point_and_refuses_unnamed_antigravity() {
        let turns = vec![
            make_turn("agy-0", TurnRole::User, "q1", None),
            make_turn("agy-1", TurnRole::Assistant, "a1", Some("step-1")),
            make_turn("agy-2", TurnRole::User, "q2", None),
            make_turn("agy-3", TurnRole::Assistant, "a2", Some("step-3")),
        ];
        let plan = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "agy-2".into(),
                agent_message_id: None,
                user_index: None,
                text: "q2".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::Antigravity,
            Some("1.5.32"),
        )
        .expect("fork plan");
        match plan {
            BranchEditPlan::Fork {
                fork_user_index,
                fork_point,
                ..
            } => {
                assert_eq!(fork_user_index, 1);
                assert_eq!(fork_point.message_id, "step-1");
            }
            other => panic!("expected fork plan, got {other:?}"),
        }

        // Unnamed Antigravity assistant turn must NEVER silently tail-fork.
        let unnamed = vec![
            make_turn("agy-0", TurnRole::User, "q1", None),
            make_turn("agy-1", TurnRole::Assistant, "a1", None),
            make_turn("agy-2", TurnRole::User, "q2", None),
        ];
        let err = resolve_branch_edit_plan(
            &unnamed,
            None,
            &BranchEditTarget {
                turn_id: "agy-2".into(),
                agent_message_id: None,
                user_index: None,
                text: "q2".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::Antigravity,
            Some("1.5.32"),
        )
        .expect_err("unnamed antigravity turn must refuse");
        assert!(matches!(err, AcpError::RewindRefused(ref r) if r == "unavailable"));
    }

    #[test]
    fn text_mismatch_refuses_cleanly() {
        let turns = vec![
            make_turn("turn-0", TurnRole::User, "q1", Some("u1")),
            make_turn("turn-1", TurnRole::Assistant, "a1", Some("m1")),
        ];
        let err = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "turn-0".into(),
                agent_message_id: Some("u1".into()),
                user_index: None,
                text: "different".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::ClaudeCode,
            None,
        )
        .expect_err("mismatch");
        assert!(matches!(err, AcpError::Protocol(_)));
    }

    #[test]
    fn resolves_live_antigravity_user_turn_by_user_index_and_text_guard() {
        let turns = vec![
            make_turn("agy-0-user", TurnRole::User, "q1", None),
            make_turn("agy-1", TurnRole::Assistant, "a1", Some("step-1")),
            make_turn("agy-2-user", TurnRole::User, "q2", None),
            make_turn("agy-3", TurnRole::Assistant, "a2", Some("step-3")),
        ];

        let plan0 = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "optimistic-0".into(),
                agent_message_id: None,
                user_index: Some(0),
                text: "q1".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::Antigravity,
            Some("1.5.32"),
        )
        .expect("live turn 0 plan");
        assert!(matches!(
            plan0,
            BranchEditPlan::NewSession {
                fork_user_index: 0,
                ..
            }
        ));

        let plan1 = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "optimistic-2".into(),
                agent_message_id: None,
                user_index: Some(1),
                text: "q2".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::Antigravity,
            Some("1.5.32"),
        )
        .expect("live turn 1 plan");
        match plan1 {
            BranchEditPlan::Fork {
                fork_user_index,
                fork_point,
                ..
            } => {
                assert_eq!(fork_user_index, 1);
                assert_eq!(fork_point.message_id, "step-1");
            }
            other => panic!("expected fork plan, got {other:?}"),
        }

        // Wrong index / mismatched text still refuses.
        let bad = resolve_branch_edit_plan(
            &turns,
            None,
            &BranchEditTarget {
                turn_id: "optimistic-2".into(),
                agent_message_id: None,
                user_index: Some(0),
                text: "q2".into(),
                restore_files: false,
                preview_token: None,
            },
            AgentType::Antigravity,
            Some("1.5.32"),
        )
        .expect_err("wrong user_index must refuse when text disagrees");
        assert!(matches!(bad, AcpError::Protocol(_)));
    }
}
