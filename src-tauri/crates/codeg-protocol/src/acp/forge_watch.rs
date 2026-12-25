//! Session-scoped PR and GitHub Actions workflow-run watch wire types and
//! constants shared between `codeg-mcp`, `codeg-core`, `codeg-acp`, and the
//! app's `forge_watch` service.

use serde::{Deserialize, Serialize};

/// Hard cap on the optional reminder note attached to a watch.
pub const MAX_FORGE_WATCH_NOTE_CHARS: usize = 500;

/// Maximum number of active watches allowed per conversation session.
pub const MAX_ACTIVE_WATCHES_PER_SESSION: usize = 10;

/// Prefix written at the start of every watch wake-up message so sessions and
/// hop-reset checks can recognize machine-generated notifications reliably.
pub const FORGE_WATCH_WAKE_HEADER_PREFIX: &str = "[Codeg Watch Update";

/// What kind of forge resource a watch monitors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForgeWatchKind {
    PullRequest,
    WorkflowRun,
}

impl ForgeWatchKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PullRequest => "pull_request",
            Self::WorkflowRun => "workflow_run",
        }
    }
}

/// Lifecycle state of a session watch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForgeWatchState {
    Watching,
    Ended,
}

impl ForgeWatchState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Watching => "watching",
            Self::Ended => "ended",
        }
    }
}

/// Serialized view of a single session watch exposed across MCP, IPC, HTTP,
/// and frontend events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForgeWatchSummary {
    pub watch_id: String,
    pub conversation_id: i32,
    pub kind: ForgeWatchKind,
    pub provider: String,
    pub server_host: String,
    pub owner_repo: String,
    pub number_or_run_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub state: ForgeWatchState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub include_bot_comments: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Outcome returned by `watch_pull_request`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatchPullRequestOutcome {
    pub ok: bool,
    pub watching: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<ForgeWatchSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl WatchPullRequestOutcome {
    pub fn ok(
        watching: bool,
        watch: Option<ForgeWatchSummary>,
        snapshot_summary: Option<String>,
        message: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            watching,
            watch,
            snapshot_summary,
            error_code: None,
            message,
        }
    }

    pub fn refused(error_code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            watching: false,
            watch: None,
            snapshot_summary: None,
            error_code: Some(error_code.into()),
            message: Some(message.into()),
        }
    }
}

/// Outcome returned by `watch_workflow_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatchWorkflowRunOutcome {
    pub ok: bool,
    pub watching: bool,
    pub already_completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<ForgeWatchSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl WatchWorkflowRunOutcome {
    pub fn watching(
        watch: ForgeWatchSummary,
        snapshot_summary: Option<String>,
        message: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            watching: true,
            already_completed: false,
            watch: Some(watch),
            conclusion: None,
            snapshot_summary,
            error_code: None,
            message,
        }
    }

    pub fn completed(
        watch: Option<ForgeWatchSummary>,
        conclusion: Option<String>,
        snapshot_summary: Option<String>,
        message: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            watching: false,
            already_completed: true,
            watch,
            conclusion,
            snapshot_summary,
            error_code: None,
            message,
        }
    }

    pub fn refused(error_code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            watching: false,
            already_completed: false,
            watch: None,
            conclusion: None,
            snapshot_summary: None,
            error_code: Some(error_code.into()),
            message: Some(message.into()),
        }
    }
}

/// Outcome returned by `unwatch_pull_request` and `unwatch_workflow_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnwatchForgeOutcome {
    pub ok: bool,
    pub removed_count: u32,
    #[serde(default)]
    pub removed_ids: Vec<String>,
    #[serde(default)]
    pub remaining_watches: Vec<ForgeWatchSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl UnwatchForgeOutcome {
    pub fn ok(
        removed_ids: Vec<String>,
        remaining_watches: Vec<ForgeWatchSummary>,
        message: Option<String>,
    ) -> Self {
        let removed_count = removed_ids.len() as u32;
        Self {
            ok: true,
            removed_count,
            removed_ids,
            remaining_watches,
            error_code: None,
            message,
        }
    }

    pub fn refused(error_code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            removed_count: 0,
            removed_ids: Vec::new(),
            remaining_watches: Vec::new(),
            error_code: Some(error_code.into()),
            message: Some(message.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forge_watch_enums_and_outcomes_round_trip() {
        let summary = ForgeWatchSummary {
            watch_id: "fw_abc12345".into(),
            conversation_id: 7,
            kind: ForgeWatchKind::PullRequest,
            provider: "github".into(),
            server_host: "github.com".into(),
            owner_repo: "owner/repo".into(),
            number_or_run_id: 80,
            url: Some("https://github.com/owner/repo/pull/80".into()),
            title: Some("Add forge watch".into()),
            state: ForgeWatchState::Watching,
            ended_reason: None,
            phase: Some("waiting_checks".into()),
            head_sha: Some("abcdef1234".into()),
            checks_summary: Some("1/2 checks passed, 1 running".into()),
            note: Some("resume merge".into()),
            include_bot_comments: true,
            last_checked_at: None,
            last_error: None,
            created_at: "2026-12-24T00:00:00Z".into(),
            updated_at: "2026-12-24T00:00:00Z".into(),
        };
        let out = WatchPullRequestOutcome::ok(
            true,
            Some(summary.clone()),
            Some("waiting on CI".into()),
            None,
        );
        let json = serde_json::to_value(&out).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["watching"], true);
        assert_eq!(json["watch"]["kind"], "pull_request");
        assert_eq!(json["watch"]["state"], "watching");
        let decoded: WatchPullRequestOutcome = serde_json::from_value(json).unwrap();
        assert_eq!(decoded, out);

        let run_out = WatchWorkflowRunOutcome::completed(
            None,
            Some("success".into()),
            Some("Run completed: success".into()),
            None,
        );
        let run_decoded: WatchWorkflowRunOutcome =
            serde_json::from_value(serde_json::to_value(&run_out).unwrap()).unwrap();
        assert_eq!(run_decoded, run_out);

        let unwatch = UnwatchForgeOutcome::ok(vec!["fw_abc12345".into()], vec![summary], None);
        let unwatch_decoded: UnwatchForgeOutcome =
            serde_json::from_value(serde_json::to_value(&unwatch).unwrap()).unwrap();
        assert_eq!(unwatch_decoded, unwatch);
    }
}
