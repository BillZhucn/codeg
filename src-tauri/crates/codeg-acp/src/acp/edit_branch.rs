//! The edited item identifies its own segment. The manager validates the
//! live transcript and actual fork capabilities before the edit is sent.
use crate::acp::error::AcpError;
use crate::acp::fork::ANTIGRAVITY_FORK_POINT_MIN;
use crate::models::agent::AgentType;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchEditTarget {
    #[serde(alias = "turnId")]
    pub item_id: String,
    pub text: String,
    #[serde(default)]
    pub restore_files: bool,
    /// Identifies the exact checkpoint and worktree contents shown before confirmation.
    #[serde(default)]
    pub preview_token: Option<String>,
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

#[cfg(test)]
mod tests {
    use super::*;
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
    fn current_and_legacy_edit_targets_carry_the_checkpoint_preview() {
        for key in ["itemId", "turnId"] {
            let request = serde_json::json!({(key):"msg-1","text":"hello","restoreFiles":true,"previewToken":"preview"});
            let target: BranchEditTarget = serde_json::from_value(request).unwrap();
            assert_eq!(target.item_id, "msg-1");
            assert!(target.restore_files);
            assert_eq!(target.preview_token.as_deref(), Some("preview"));
        }
    }
}
