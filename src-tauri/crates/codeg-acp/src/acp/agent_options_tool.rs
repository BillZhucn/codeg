//! Domain trait backing the `get_agent_options` MCP tool.
//!
//! Mirrors [`crate::acp::session_messaging`]: the listener depends only on
//! [`AgentOptionsAccess`], while the root crate installs `LiveAgentOptionsAccess`
//! (in `crate::commands::agent_options_mcp`) with in-memory TTL caching, live
//! connection reuse, and fallback probing via `acp_describe_agent_options_core`.

use async_trait::async_trait;

pub use codeg_protocol::acp::session_options::AgentOptionsOutcome;

use crate::models::AgentType;

/// Listener-facing access for `get_agent_options`.
#[async_trait]
pub trait AgentOptionsAccess: Send + Sync {
    async fn get_agent_options(
        &self,
        agent_type: AgentType,
        model: Option<String>,
        refresh: bool,
    ) -> AgentOptionsOutcome;
}

/// Default refusal impl installed when no production backend is attached.
#[derive(Default, Clone)]
pub struct NoAgentOptions;

#[async_trait]
impl AgentOptionsAccess for NoAgentOptions {
    async fn get_agent_options(
        &self,
        agent_type: AgentType,
        _model: Option<String>,
        _refresh: bool,
    ) -> AgentOptionsOutcome {
        AgentOptionsOutcome::refused(
            agent_type.as_wire(),
            "unavailable",
            "Agent options inspection is unavailable in this runtime.",
        )
    }
}
