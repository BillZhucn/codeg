//! Cross-session asynchronous messaging domain types — backing the
//! `list_sessions` and `send_session_message` MCP tools.
//!
//! Mirrors [`crate::acp::session_info`]:
//!   * [`SessionMessagingAccess`] — the listener-facing trait the production
//!     `DbSessionMessaging` (in `crate::commands::session_messaging`) implements;
//!     kept here so the listener can be unit-tested with an in-memory stub.
//!   * [`NoSessionMessaging`] — default refusal impl installed by
//!     `DelegationListener::new` so existing tests stay zero-churn.
//!   * [`SessionMessagingRuntimeConfig`] — hot-swappable `enabled` flag read at
//!     MCP injection time and re-checked on every tool call.

use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::RwLock;

pub use codeg_protocol::acp::session_messaging::*;

/// Filter parameters forwarded from the listener to [`SessionMessagingAccess::list_sessions`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListSessionsQuery {
    pub folder_path: Option<String>,
    pub agent_type: Option<String>,
    pub active_only: bool,
    pub limit: u32,
}

/// Snapshot of one live connection bound to a conversation, returned by
/// `ConnectionManager::live_conversation_states` without exposing private
/// connection internals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveConversationBrief {
    pub connection_id: String,
    pub turn_in_flight: bool,
    pub blocked_on_user: bool,
    /// `true` when the active turn's `pending_user_message` is present and
    /// neither it nor any live feedback note carries the cross-session message
    /// header prefix — i.e., a human (or non-session-message prompt) started
    /// the current turn and may safely reset the caller's hop counter.
    pub latest_turn_is_human: bool,
}

/// Listener-facing access for `list_sessions` and `send_session_message`.
#[async_trait]
pub trait SessionMessagingAccess: Send + Sync {
    async fn list_sessions(
        &self,
        caller_connection_id: &str,
        query: ListSessionsQuery,
    ) -> SessionListOutcome;

    async fn send_message(
        &self,
        caller_connection_id: &str,
        target_session_id: i32,
        message: String,
        options: codeg_protocol::acp::session_options::SessionOptionOverrides,
    ) -> SendSessionMessageOutcome;
}

/// Default impl installed when no production messaging backend is attached.
#[derive(Default, Clone)]
pub struct NoSessionMessaging;

#[async_trait]
impl SessionMessagingAccess for NoSessionMessaging {
    async fn list_sessions(
        &self,
        _caller_connection_id: &str,
        _query: ListSessionsQuery,
    ) -> SessionListOutcome {
        SessionListOutcome::refused("Session messaging is unavailable in this runtime.")
    }

    async fn send_message(
        &self,
        _caller_connection_id: &str,
        target_session_id: i32,
        _message: String,
        _options: codeg_protocol::acp::session_options::SessionOptionOverrides,
    ) -> SendSessionMessageOutcome {
        SendSessionMessageOutcome::refused(
            target_session_id,
            "unavailable",
            "Session messaging is unavailable in this runtime.",
        )
    }
}

/// Hot-swappable feature config for cross-session messaging.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionMessagingConfig {
    pub enabled: bool,
}

/// Shared, hot-swappable handle to [`SessionMessagingConfig`].
#[derive(Clone, Default)]
pub struct SessionMessagingRuntimeConfig {
    inner: Arc<RwLock<SessionMessagingConfig>>,
}

impl SessionMessagingRuntimeConfig {
    pub fn new() -> Self {
        Self::default()
    }

    #[codeg_macros::boxed_async]
    pub async fn snapshot(&self) -> SessionMessagingConfig {
        self.inner.read().await.clone()
    }

    #[codeg_macros::boxed_async]
    pub async fn set(&self, cfg: SessionMessagingConfig) {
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
        let cfg = SessionMessagingRuntimeConfig::new();
        assert!(!cfg.is_enabled().await);
        cfg.set(SessionMessagingConfig { enabled: true }).await;
        assert!(cfg.is_enabled().await);
        assert_eq!(
            cfg.snapshot().await,
            SessionMessagingConfig { enabled: true }
        );
    }

    #[test]
    fn outcomes_serialize_cleanly() {
        let list = SessionListOutcome::refused("disabled");
        assert!(!list.ok);
        assert!(list.sessions.is_empty());
        assert_eq!(list.note.as_deref(), Some("disabled"));

        let sent = SendSessionMessageOutcome::delivered(
            42,
            SessionMessageDelivery::ResumedAndStarted,
            Some("codex".into()),
            Some("Fix auth".into()),
            2,
            MAX_SESSION_MESSAGE_HOPS,
        );
        let v = serde_json::to_value(&sent).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["session_id"], 42);
        assert_eq!(v["delivery"], "resumed_and_started");
        assert_eq!(v["hop_count"], 2);
        assert!(v.get("error_code").is_none());

        let refused = SendSessionMessageOutcome::refused(7, "self_target", "cannot send to self");
        let rv = serde_json::to_value(&refused).unwrap();
        assert_eq!(rv["ok"], false);
        assert_eq!(rv["error_code"], "self_target");
        assert!(rv.get("delivery").is_none());
    }
}
