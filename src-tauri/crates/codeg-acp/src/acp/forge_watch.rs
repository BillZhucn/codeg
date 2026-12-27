//! Session-scoped PR and GitHub Actions workflow-run watch domain types —
//! backing the `watch_pull_request`, `unwatch_pull_request`,
//! `watch_workflow_run`, and `unwatch_workflow_run` MCP tools.
//!
//! Mirrors [`crate::acp::session_messaging`]:
//!   * [`ForgeWatchAccess`] — the listener-facing trait the production
//!     `ForgeWatchService` implements.
//!   * [`NoForgeWatch`] — default refusal impl installed by
//!     `DelegationListener::new` so existing tests stay zero-churn.
//!   * [`ForgeWatchRuntimeConfig`] — hot-swappable `enabled` flag read at MCP
//!     injection time and re-checked on every tool call.

use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::RwLock;

pub use codeg_protocol::acp::forge_watch::*;

/// Input parameters forwarded to [`ForgeWatchAccess::watch_pull_request`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchPullRequestInput {
    pub url: Option<String>,
    pub repository: Option<String>,
    pub number: Option<i64>,
    pub host: Option<String>,
    pub include_bot_comments: Option<bool>,
    pub wait_for_checks: Option<bool>,
    pub wait_for_reviews: Option<bool>,
    pub note: Option<String>,
}

/// Input parameters forwarded to [`ForgeWatchAccess::watch_workflow_run`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchWorkflowRunInput {
    pub url: Option<String>,
    pub repository: Option<String>,
    pub run_id: Option<i64>,
    pub branch: Option<String>,
    pub workflow: Option<String>,
    pub host: Option<String>,
    pub note: Option<String>,
}

/// Input parameters forwarded to [`ForgeWatchAccess::unwatch`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnwatchForgeInput {
    pub kind: Option<ForgeWatchKind>,
    pub watch_id: Option<String>,
    pub url: Option<String>,
    pub repository: Option<String>,
    pub number_or_run_id: Option<i64>,
    pub host: Option<String>,
    pub all: bool,
}

/// Listener-facing access for the session forge-watch MCP tools.
#[async_trait]
pub trait ForgeWatchAccess: Send + Sync {
    async fn watch_pull_request(
        &self,
        caller_connection_id: &str,
        input: WatchPullRequestInput,
    ) -> WatchPullRequestOutcome;

    async fn watch_workflow_run(
        &self,
        caller_connection_id: &str,
        input: WatchWorkflowRunInput,
    ) -> WatchWorkflowRunOutcome;

    async fn unwatch(
        &self,
        caller_connection_id: &str,
        input: UnwatchForgeInput,
    ) -> UnwatchForgeOutcome;

    /// Whether `conversation_id` currently has an active watch (or a pending
    /// wake-up waiting to be delivered) while forge watching is enabled.
    ///
    /// While true, clean `end_turn` completions and idle disconnects keep the
    /// conversation `InProgress` so the UI continues showing it as running
    /// instead of prematurely marking it ready/completed.
    async fn is_holding_conversation(&self, _conversation_id: i32) -> bool {
        false
    }

    /// Conversation IDs currently held in progress by an active watch (or a
    /// pending wake-up) while forge watching is enabled.
    async fn holding_conversation_ids(&self) -> Vec<i32> {
        Vec::new()
    }
}

/// Default impl installed when no production forge-watch backend is attached.
#[derive(Default, Clone)]
pub struct NoForgeWatch;

#[async_trait]
impl ForgeWatchAccess for NoForgeWatch {
    async fn watch_pull_request(
        &self,
        _caller_connection_id: &str,
        _input: WatchPullRequestInput,
    ) -> WatchPullRequestOutcome {
        WatchPullRequestOutcome::refused(
            "unavailable",
            "PR watching is unavailable in this runtime.",
        )
    }

    async fn watch_workflow_run(
        &self,
        _caller_connection_id: &str,
        _input: WatchWorkflowRunInput,
    ) -> WatchWorkflowRunOutcome {
        WatchWorkflowRunOutcome::refused(
            "unavailable",
            "Workflow-run watching is unavailable in this runtime.",
        )
    }

    async fn unwatch(
        &self,
        _caller_connection_id: &str,
        _input: UnwatchForgeInput,
    ) -> UnwatchForgeOutcome {
        UnwatchForgeOutcome::refused(
            "unavailable",
            "Forge watching is unavailable in this runtime.",
        )
    }
}

/// Hot-swappable feature config for session forge watching.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ForgeWatchConfig {
    pub enabled: bool,
}

/// Shared, hot-swappable handle to [`ForgeWatchConfig`].
#[derive(Clone, Default)]
pub struct ForgeWatchRuntimeConfig {
    inner: Arc<RwLock<ForgeWatchConfig>>,
}

impl ForgeWatchRuntimeConfig {
    pub fn new() -> Self {
        Self::default()
    }

    #[codeg_macros::boxed_async]
    pub async fn snapshot(&self) -> ForgeWatchConfig {
        self.inner.read().await.clone()
    }

    #[codeg_macros::boxed_async]
    pub async fn set(&self, cfg: ForgeWatchConfig) {
        *self.inner.write().await = cfg;
    }

    #[codeg_macros::boxed_async]
    pub async fn is_enabled(&self) -> bool {
        self.inner.read().await.enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runtime_config_round_trips() {
        let cfg = ForgeWatchRuntimeConfig::new();
        assert!(!cfg.is_enabled().await);
        cfg.set(ForgeWatchConfig { enabled: true }).await;
        assert!(cfg.is_enabled().await);
        assert_eq!(cfg.snapshot().await, ForgeWatchConfig { enabled: true });
    }
}
