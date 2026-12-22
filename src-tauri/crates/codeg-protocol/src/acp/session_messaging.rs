//! Cross-session asynchronous messaging wire types and constants shared between
//! `codeg-mcp` and the app's `acp::session_messaging` module.

use serde::{Deserialize, Serialize};

/// Hard cap on a single cross-session message body, in Unicode scalar values.
/// Mid-turn steering also enforces the tighter `MAX_FEEDBACK_CHARS` (4096) on
/// the formatted envelope (sender header + body + reply hint).
pub const MAX_SESSION_MESSAGE_CHARS: usize = 16_000;

/// Default number of rows returned by `list_sessions` when `limit` is omitted.
pub const DEFAULT_LIST_SESSIONS_LIMIT: u32 = 20;

/// Hard ceiling on `list_sessions`'s `limit` parameter.
pub const MAX_LIST_SESSIONS_LIMIT: u32 = 100;

/// Maximum consecutive automated cross-session hops before a send is refused
/// to prevent infinite ping-pong loops. A human-initiated turn on the caller
/// session resets its hop counter.
pub const MAX_SESSION_MESSAGE_HOPS: u32 = 6;

/// Prefix written at the start of every cross-session message envelope so the
/// receiving session and hop-counter reset check can identify machine-routed
/// messages reliably.
pub const SESSION_MESSAGE_HEADER_PREFIX: &str = "[Message from codeg://session/";

/// Summary row for a single session returned by `list_sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionListItem {
    pub session_id: i32,
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub is_live: bool,
    pub turn_in_flight: bool,
    pub is_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<i32>,
    /// RFC 3339 timestamp of the session's last update.
    pub updated_at: String,
}

/// Outcome returned by `list_sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionListOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_session_id: Option<i32>,
    #[serde(default)]
    pub sessions: Vec<SessionListItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl SessionListOutcome {
    pub fn ok(
        current_session_id: Option<i32>,
        sessions: Vec<SessionListItem>,
        note: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            current_session_id,
            sessions,
            note,
        }
    }

    pub fn refused(note: impl Into<String>) -> Self {
        Self {
            ok: false,
            current_session_id: None,
            sessions: Vec::new(),
            note: Some(note.into()),
        }
    }
}

/// How `send_session_message` delivered the message to the target session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionMessageDelivery {
    /// Pushed natively into the target's active turn (steering / mid-turn prompt).
    Steered,
    /// Queued as live feedback for the target's next `check_user_feedback` call.
    QueuedFeedback,
    /// Sent as a new turn on the target's already-live idle connection.
    StartedTurn,
    /// Resumed an offline session from its stored `external_id` and started a new turn.
    ResumedAndStarted,
}

impl SessionMessageDelivery {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Steered => "steered",
            Self::QueuedFeedback => "queued_feedback",
            Self::StartedTurn => "started_turn",
            Self::ResumedAndStarted => "resumed_and_started",
        }
    }
}

/// Outcome returned by `send_session_message`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendSessionMessageOutcome {
    pub ok: bool,
    pub session_id: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<SessionMessageDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hop_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_hops: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_options: Option<crate::acp::session_options::AppliedSessionOptions>,
}

impl SendSessionMessageOutcome {
    pub fn delivered(
        session_id: i32,
        delivery: SessionMessageDelivery,
        agent_type: Option<String>,
        title: Option<String>,
        hop_count: u32,
        max_hops: u32,
    ) -> Self {
        Self {
            ok: true,
            session_id,
            delivery: Some(delivery),
            agent_type,
            title,
            hop_count: Some(hop_count),
            max_hops: Some(max_hops),
            error_code: None,
            message: None,
            applied_options: None,
        }
    }

    pub fn refused(
        session_id: i32,
        error_code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            session_id,
            delivery: None,
            agent_type: None,
            title: None,
            hop_count: None,
            max_hops: None,
            error_code: Some(error_code.into()),
            message: Some(message.into()),
            applied_options: None,
        }
    }

    pub fn with_applied_options(
        mut self,
        applied: crate::acp::session_options::AppliedSessionOptions,
    ) -> Self {
        if !applied.is_empty() {
            self.applied_options = Some(applied);
        }
        self
    }
}
