//! One prompt, one answer, on a hidden throwaway ACP session.
//!
//! Some features want an agent to write a short piece of text for codeg — a
//! commit message today — without that becoming a conversation. [`run`] starts
//! a fresh connection, sends one prompt and hands back the reply:
//!
//! - **Nothing to see.** The connection is never bound to a conversation row
//!   and its events go to a no-op emitter, so no window, lifecycle worker, pet
//!   or chat channel ever hears of it. It runs in an empty codeg-owned
//!   directory ([`crate::paths::codeg_text_generation_root`]), so whatever
//!   history an agent still writes of it is filed under that directory: out of
//!   the repository's resume list in the agent's own CLI, and skipped by
//!   codeg's session scans ([`GenerationPaths`]).
//! - **Nothing to run.** No MCP server is offered, neither the user's nor
//!   codeg-mcp. Claude additionally gets no tools, no on-disk session and a
//!   system prompt of its own; Codex keeps no session on disk either
//!   ([`session_meta`]).
//! - **No one to ask.** Permission requests are refused once, questions are
//!   declined and plan approvals abandoned the moment they arrive.
//!
//! There is no deadline. The caller ends a run it no longer wants by
//! cancelling its token, and a run whose future is dropped takes its agent
//! process with it.
//!
//! A caller that knows the agent before it knows the prompt does the two
//! halves of [`run`] itself: [`open`] the session, then
//! [`OneShotSession::prompt`] it. One it no longer needs is just dropped.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

pub use crate::acp::generation_paths::GenerationPaths;
use crate::acp::manager::ConnectionManager;
use crate::acp::plan_approval::{PlanApprovalAnswer, PlanApprovalDecision};
use crate::acp::question::QuestionAnswer;
use crate::acp::types::{
    AcpEvent, ConnectionStatus, EventEnvelope, PermissionOptionInfo, PromptInputBlock,
    SessionConfigKindInfo, SessionConfigOptionInfo,
};
use crate::acp::SessionState;
use crate::cli_run::policy::{decide_permission, PermissionDecision, PermissionPolicy};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::EventEmitter;

/// Owner label of every one-shot connection. Not a window, so closing one
/// never takes a run with it. The connection reads it to leave out MCP
/// servers and to give Claude and Codex their [`session_meta`].
pub const OWNER_LABEL: &str = "one_shot";

/// How long a run waits on its event stream before it looks at the connection
/// itself. The stream outlives the connection (the run holds its state), so a
/// connection that ended before the run subscribed would otherwise be waited
/// on forever. Also the backstop for a permission request whose event was
/// lost to lag.
const LIVENESS_INTERVAL: Duration = Duration::from_secs(2);

/// Claude's entire system prompt on a one-shot session, in place of Claude
/// Code's own: the session has no tools for that prompt to describe, and the
/// request carries every instruction that matters.
const SYSTEM_PROMPT: &str = "You write text for Codeg, a coding workbench, when it asks you to. \
Answer with exactly the text requested: no preamble, no commentary, no sign-off. \
You have no tools; everything you need is in the request.";

/// The title a one-shot Claude session is given so that it never asks the
/// model for one; nobody sees it.
const SESSION_TITLE: &str = "Codeg text generation";

/// Whether a connection was started by [`run`].
pub fn is_one_shot_owner(owner_window_label: &str) -> bool {
    owner_window_label == OWNER_LABEL
}

/// The `session/new` `_meta` a one-shot session is created with.
///
/// Codex: `codex.ephemeral` (codex-acp 2.17.0) — no rollout under
/// `~/.codex/sessions`, and no title generated, a second model request that
/// would carry the entire prompt again. An older adapter ignores it.
///
/// Claude: codeg's usual raw-SDK meta (prompt suggestions off — nobody composes
/// a next prompt here), plus SDK options claude-agent-acp hands through
/// unchanged:
///
/// - `persistSession: false` — nothing written to `~/.claude/projects`, so
///   the session never shows up in `claude --resume` or a session scan.
/// - `tools: []` — no built-in tool at all.
/// - `strictMcpConfig: true` — none of the user's own MCP servers either
///   (codeg passes none), which also saves starting them.
/// - `title` — a session with a title of its own skips generating one, a
///   whole second request that would carry the entire prompt again.
///
/// `None` for every other agent: none of them takes such options.
pub fn session_meta(
    agent_type: AgentType,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    if agent_type == AgentType::Codex {
        return Some(serde_json::Map::from_iter([(
            "codex".to_string(),
            serde_json::json!({ "ephemeral": true }),
        )]));
    }
    let mut meta = crate::acp::connection::claude_raw_sdk_session_meta(
        agent_type,
        &crate::acp::connection::ClaudeSessionOptions::new(false),
    )?;
    if let Some(serde_json::Value::Object(claude_code)) = meta.get_mut("claudeCode") {
        let options = claude_code
            .entry("options")
            .or_insert_with(|| serde_json::json!({}));
        if let serde_json::Value::Object(options) = options {
            options.insert("persistSession".to_string(), false.into());
            options.insert("tools".to_string(), serde_json::json!([]));
            options.insert("strictMcpConfig".to_string(), true.into());
            options.insert("title".to_string(), SESSION_TITLE.into());
        }
    }
    meta.insert("systemPrompt".to_string(), SYSTEM_PROMPT.into());
    Some(meta)
}

/// What to run: the agent, the selections it is started with (applied before
/// the prompt, like any launch's preferences) and the prompt itself.
#[derive(Debug, Clone)]
pub struct OneShotRequest {
    pub agent_type: AgentType,
    pub mode_id: Option<String>,
    pub config_values: BTreeMap<String, String>,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OneShotError {
    /// The agent could not be started: disabled, not installed, or its
    /// process would not launch.
    #[error("{0}")]
    Unavailable(String),
    /// The agent started but gave no answer.
    #[error("{0}")]
    Failed(String),
    #[error("cancelled")]
    Cancelled,
}

/// Run `request` and return the agent's answer: the text of its reply after
/// its last tool call, untrimmed. See the module docs for how the session is
/// kept out of sight and unattended.
pub async fn run(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    request: OneShotRequest,
    cancel: &CancellationToken,
) -> Result<String, OneShotError> {
    let OneShotRequest {
        agent_type,
        mode_id,
        config_values,
        prompt,
    } = request;
    let session = open(
        manager,
        db,
        data_dir,
        agent_type,
        mode_id,
        config_values,
        cancel,
    )
    .await?;
    Ok(session.prompt(prompt, cancel).await?.text)
}

/// What the agent answered on a [`OneShotSession`].
#[derive(Debug, PartialEq, Eq)]
pub struct OneShotAnswer {
    pub text: String,
    /// The turn ran into a limit before the agent was done: the text may lack
    /// its end.
    pub cut_short: bool,
}

/// A session waiting for its one prompt. Dropping it ends the agent.
pub struct OneShotSession {
    guard: DisconnectOnDrop,
    state: Arc<RwLock<SessionState>>,
    rx: broadcast::Receiver<Arc<EventEnvelope>>,
    turns_before: u64,
}

/// The first half of [`run`]: start the agent. It may still be on its
/// handshake when this returns; a prompt sent by then waits for it.
///
/// Let `cancel` end this rather than dropping it: it looks at the token once
/// the process has started, and takes the process down.
pub async fn open(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    agent_type: AgentType,
    mode_id: Option<String>,
    config_values: BTreeMap<String, String>,
    cancel: &CancellationToken,
) -> Result<OneShotSession, OneShotError> {
    let mut runtime_env =
        crate::commands::acp::build_session_runtime_env(db, agent_type, None, data_dir)
            .await
            .map_err(|e| OneShotError::Unavailable(e.to_string()))?;
    // With these the agent runs its tools without asking, and there would be
    // no request to refuse. Off, not removed: a custom agent's recipe may set
    // them too.
    for allows_all in [
        "CURSOR_FORCE",
        crate::acp::connection::KIRO_TRUST_ALL_TOOLS_ENV,
        crate::acp::connection::ANTIGRAVITY_SKIP_PERMISSIONS_ENV,
    ] {
        runtime_env.insert(allows_all.to_string(), "0".to_string());
    }
    let verified = crate::commands::acp::verify_agent_installed_with_target(agent_type)
        .await
        .map_err(|e| OneShotError::Unavailable(e.to_string()))?;
    let cwd = crate::paths::codeg_text_generation_root();
    std::fs::create_dir_all(&cwd).map_err(|e| {
        OneShotError::Unavailable(format!("could not create {}: {e}", cwd.display()))
    })?;
    if cancel.is_cancelled() {
        return Err(OneShotError::Cancelled);
    }

    let connection_id = manager
        .spawn_agent_with_target(
            crate::acp::ext_launch::LaunchPurpose::OneShot,
            agent_type,
            Some(cwd.to_string_lossy().into_owned()),
            None,
            runtime_env,
            OWNER_LABEL.to_string(),
            EventEmitter::Noop,
            mode_id,
            config_values,
            Some(verified),
        )
        .await
        .map_err(|e| OneShotError::Unavailable(e.to_string()))?;
    let guard = DisconnectOnDrop {
        manager: manager.clone_ref(),
        connection_id,
    };
    // A stop that came while the agent was starting: never send it the prompt.
    if cancel.is_cancelled() {
        return Err(OneShotError::Cancelled);
    }
    OneShotSession::attach(guard).await
}

impl OneShotSession {
    async fn attach(guard: DisconnectOnDrop) -> Result<Self, OneShotError> {
        let Some(state) = guard.manager.get_state(&guard.connection_id).await else {
            return Err(OneShotError::Failed(
                "the agent process ended while it was starting".to_string(),
            ));
        };
        // Subscribed under the read lock, so no event can slip between reading the
        // turn count and registering (see `ConnectionEventStream::subscribe`).
        let (rx, turns_before) = {
            let s = state.read().await;
            (s.event_stream().subscribe(), s.turns_completed)
        };
        Ok(Self {
            guard,
            state,
            rx,
            turns_before,
        })
    }

    /// A session on a connection of
    /// [`ConnectionManager::insert_test_connection_live`], for tests that play
    /// the agent themselves.
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn on_test_connection(
        manager: &ConnectionManager,
        connection_id: &str,
    ) -> Result<Self, OneShotError> {
        Self::attach(DisconnectOnDrop {
            manager: manager.clone_ref(),
            connection_id: connection_id.to_string(),
        })
        .await
    }

    /// The second half of [`run`]: send the prompt and wait for the answer.
    /// The session ends with it, also when the returned future is dropped.
    pub async fn prompt(
        self,
        prompt: String,
        cancel: &CancellationToken,
    ) -> Result<OneShotAnswer, OneShotError> {
        let Self {
            guard,
            state,
            mut rx,
            turns_before,
        } = self;
        let manager = &guard.manager;
        let connection_id = guard.connection_id.clone();
        manager
            .send_prompt(
                &connection_id,
                vec![PromptInputBlock::Text { text: prompt }],
                // Codeg's own prompt on a hidden session: no extension sees it.
                crate::acp::prompt_admission::PromptSource::internal(),
            )
            .await
            .and_then(crate::acp::types::PromptSendOutcome::into_result)
            .map_err(|e| OneShotError::Failed(e.to_string()))?;

        let mut last_error: Option<String> = None;
        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(OneShotError::Cancelled),
                next = tokio::time::timeout(LIVENESS_INTERVAL, rx.recv()) => next,
            };
            let step = match next {
                Ok(Ok(envelope)) => {
                    on_event(manager, &connection_id, &envelope.payload, &mut last_error).await
                }
                // Fell behind, or heard nothing for a while: the state says whether
                // the turn is over, and holds any permission card still waiting.
                Ok(Err(RecvError::Lagged(_))) | Err(_) => {
                    match check_state(
                        manager,
                        &connection_id,
                        &state,
                        turns_before,
                        &mut last_error,
                    )
                    .await
                    {
                        Some(step) => step,
                        None => continue,
                    }
                }
                Ok(Err(RecvError::Closed)) => Step::Ended,
            };
            match step {
                Step::Continue => {}
                Step::TurnEnded(stop_reason) => {
                    return Ok(OneShotAnswer {
                        text: answer(&state, &stop_reason, last_error).await?,
                        cut_short: matches!(
                            stop_reason.as_str(),
                            "max_tokens" | "max_turn_requests"
                        ),
                    });
                }
                Step::Ended => {
                    // The connection can end right after the turn did, with the
                    // `TurnComplete` still unread behind its `Disconnected`.
                    let s = state.read().await;
                    if s.turns_completed > turns_before && !s.turn_in_flight {
                        drop(s);
                        return Ok(OneShotAnswer {
                            text: answer(&state, "end_turn", last_error).await?,
                            cut_short: false,
                        });
                    }
                    return Err(OneShotError::Failed(last_error.unwrap_or_else(|| {
                        "the agent process ended before it answered".to_string()
                    })));
                }
            }
        }
    }
}

enum Step {
    Continue,
    TurnEnded(String),
    Ended,
}

async fn on_event(
    manager: &ConnectionManager,
    connection_id: &str,
    event: &AcpEvent,
    last_error: &mut Option<String>,
) -> Step {
    match event {
        AcpEvent::TurnComplete { stop_reason, .. } => Step::TurnEnded(stop_reason.clone()),
        AcpEvent::StatusChanged {
            status: ConnectionStatus::Disconnected | ConnectionStatus::Error,
        } => Step::Ended,
        AcpEvent::Error {
            message, terminal, ..
        } => {
            *last_error = Some(message.clone());
            if *terminal {
                Step::Ended
            } else {
                Step::Continue
            }
        }
        AcpEvent::PermissionRequest {
            request_id,
            tool_call,
            options,
            ..
        } => {
            refuse(
                manager,
                connection_id,
                request_id,
                tool_call,
                options,
                last_error,
            )
            .await
        }
        AcpEvent::QuestionRequest { question_id, .. } => {
            // As if the card were dismissed: the agent goes on by its own
            // judgment.
            let _ = manager
                .answer_question(
                    connection_id,
                    question_id,
                    QuestionAnswer {
                        answers: Vec::new(),
                        declined: true,
                    },
                )
                .await;
            Step::Continue
        }
        AcpEvent::PlanApprovalRequest { approval_id, .. } => {
            let _ = manager
                .answer_plan_approval(
                    connection_id,
                    approval_id,
                    PlanApprovalAnswer {
                        decision: PlanApprovalDecision::Abandon,
                        feedback: None,
                    },
                )
                .await;
            Step::Continue
        }
        _ => Step::Continue,
    }
}

/// Refuse a permission request once, the way `codeg-cli run --permissions
/// deny` does. A request that offers no one-time refusal ends the run: the
/// only other ways to answer it would write a standing rule into the user's
/// agent settings.
async fn refuse(
    manager: &ConnectionManager,
    connection_id: &str,
    request_id: &str,
    tool_call: &serde_json::Value,
    options: &[PermissionOptionInfo],
    last_error: &mut Option<String>,
) -> Step {
    let tool_kind = tool_call.get("kind").and_then(|v| v.as_str());
    match decide_permission(PermissionPolicy::Deny, options, tool_kind) {
        PermissionDecision::Answer { option_id, .. } => {
            // Handed over, not waited for: the run goes on watching its
            // events and its cancellation while the connection settles it,
            // and nothing here depends on the outcome.
            let _ = manager
                .submit_permission_answer(
                    connection_id,
                    request_id,
                    &option_id,
                    crate::acp::types::PermissionAnswerOrigin::User,
                )
                .await;
            Step::Continue
        }
        PermissionDecision::AnswerThenFail { .. } | PermissionDecision::Leave => {
            let tool = tool_call
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|t| !t.is_empty())
                .unwrap_or("a tool");
            *last_error = Some(format!(
                "the agent asked to use {tool}, and the request could not be refused"
            ));
            Step::Ended
        }
    }
}

/// The backstop read of the connection's state, for when events may have been
/// missed: `Some` when the run is over, after answering whatever card is still
/// waiting (a permission, a question, a plan approval) the way [`on_event`]
/// would have.
async fn check_state(
    manager: &ConnectionManager,
    connection_id: &str,
    state: &Arc<RwLock<SessionState>>,
    turns_before: u64,
    last_error: &mut Option<String>,
) -> Option<Step> {
    let (ended, permission, question, plan) = {
        let s = state.read().await;
        (
            s.turns_completed > turns_before && !s.turn_in_flight,
            s.pending_permission
                .as_ref()
                .map(|p| AcpEvent::PermissionRequest {
                    request_id: p.request_id.clone(),
                    tool_call: p.tool_call.clone(),
                    options: p.options.clone(),
                    queued: p.queued,
                }),
            s.pending_question
                .as_ref()
                .map(|q| AcpEvent::QuestionRequest {
                    question_id: q.question_id.clone(),
                    questions: q.questions.clone(),
                }),
            s.pending_plan_approval
                .as_ref()
                .map(|p| AcpEvent::PlanApprovalRequest {
                    approval_id: p.approval_id.clone(),
                    tool_call_id: p.tool_call_id.clone(),
                    plan_markdown: String::new(),
                }),
        )
    };
    if ended {
        return Some(Step::TurnEnded("end_turn".to_string()));
    }
    if manager.get_state(connection_id).await.is_none() {
        return Some(Step::Ended);
    }
    for card in [permission, question, plan].into_iter().flatten() {
        if let Step::Ended = on_event(manager, connection_id, &card, last_error).await {
            return Some(Step::Ended);
        }
    }
    None
}

/// The turn's answer. A refusal, or a turn the agent cancelled on its own,
/// is not one even when it has text: that text explains why there is no
/// answer, and it becomes the error. A turn cut short by its token limit
/// keeps what it wrote — the caller shows it to someone who can finish it.
async fn answer(
    state: &Arc<RwLock<SessionState>>,
    stop_reason: &str,
    last_error: Option<String>,
) -> Result<String, OneShotError> {
    let text = state
        .read()
        .await
        .last_assistant_text
        .clone()
        .filter(|t| !t.trim().is_empty());
    match (stop_reason, text) {
        ("refusal" | "cancelled", text) => Err(OneShotError::Failed(
            text.or(last_error)
                .unwrap_or_else(|| format!("the agent ended its turn ({stop_reason})")),
        )),
        (_, Some(text)) => Ok(text),
        (_, None) => Err(OneShotError::Failed(last_error.unwrap_or_else(|| {
            format!("the agent ended its turn without an answer ({stop_reason})")
        }))),
    }
}

/// Ends the run's connection however the run ends — answered, failed,
/// cancelled, or dropped mid-wait by a caller that went away.
struct DisconnectOnDrop {
    manager: ConnectionManager,
    connection_id: String,
}

impl Drop for DisconnectOnDrop {
    fn drop(&mut self) {
        let connection_id = std::mem::take(&mut self.connection_id);
        if connection_id.is_empty() {
            return;
        }
        let manager = self.manager.clone_ref();
        // `disconnect` only takes the map lock and queues a command, but it is
        // async and a drop cannot wait.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = manager.disconnect(&connection_id).await;
            });
        }
    }
}

/// Request for an observed throwaway one-shot run (e.g. model fingerprint
/// probing and live sampling on a local ACP agent).
#[derive(Debug, Clone)]
pub struct ObservedOneShotRequest {
    pub agent_type: AgentType,
    pub mode_id: Option<String>,
    pub config_values: BTreeMap<String, String>,
    /// Optional `(option_id, expected_value)` that must be held by the session
    /// once selectors are ready; if the agent rejected the switch and fell back
    /// to another model, the run fails without sending the prompt.
    pub required_model: Option<(String, String)>,
    pub prompt: String,
    pub timeout: Option<Duration>,
}

/// Answer produced by [`run_observed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedOneShotAnswer {
    pub text: String,
    pub cut_short: bool,
    pub first_byte_ms: Option<u64>,
    pub active_model: Option<String>,
    pub external_id: Option<String>,
}

/// Callback invoked on main-thread assistant text chunks; returning `true`
/// stops reading early and tears down the throwaway session immediately.
pub type OneShotDeltaCallback = Box<dyn FnMut(&str) -> bool + Send>;

/// A model chosen from a previous discovery session must still be confirmed
/// by this session. A default or a healed alias could bill the wrong model.
fn observed_model(
    options: &[SessionConfigOptionInfo],
    required: Option<&(String, String)>,
) -> Result<Option<String>, OneShotError> {
    let pick = |opt: &SessionConfigOptionInfo| match &opt.kind {
        SessionConfigKindInfo::Select(select) if !select.current_value.trim().is_empty() => {
            Some(select.current_value.clone())
        }
        _ => None,
    };
    if let Some((id, wanted)) = required {
        let active = options
            .iter()
            .find(|o| o.id == *id && (o.id == "model" || o.category.as_deref() == Some("model")))
            .and_then(pick)
            .ok_or_else(|| {
                OneShotError::Failed(format!("Agent did not confirm model selector '{id}'."))
            })?;
        if active != *wanted {
            return Err(OneShotError::Failed(format!(
                "Agent did not switch to model '{wanted}' (active: '{active}')"
            )));
        }
        return Ok(Some(active));
    }
    Ok(options
        .iter()
        .find(|o| o.id == "model")
        .and_then(pick)
        .or_else(|| {
            options
                .iter()
                .find(|o| o.category.as_deref() == Some("model"))
                .and_then(pick)
        }))
}

fn is_safe_session_id_component(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= 128
        && sid
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn plain_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    (!meta.is_symlink()).then_some(meta)
}

/// Cleanup needs only a small header. An incomplete or ambiguous record is
/// left alone, even if its filename looks exactly like the requested ID.
fn read_session_metadata(path: &Path, first_line: bool) -> Option<Vec<u8>> {
    use std::io::Read;

    const LIMIT: usize = 64 * 1024;
    if !plain_metadata(path)?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if first_line {
        if let Some(end) = bytes.iter().position(|&c| c == b'\n') {
            bytes.truncate(end);
        }
    }
    (bytes.len() <= LIMIT).then_some(bytes)
}

fn native_session_matches(path: &Path, sid: &str, required_cwd: Option<&Path>) -> bool {
    let jsonl = path.extension().is_some_and(|ext| ext == "jsonl");
    let Some(record) = read_session_metadata(path, jsonl)
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
    else {
        return false;
    };
    if record.get("sessionId").and_then(|v| v.as_str()) != Some(sid) {
        return false;
    }
    match required_cwd {
        Some(root) => record.get("cwd").and_then(|v| v.as_str()).map(Path::new) == Some(root),
        None => true,
    }
}

fn cleanup_gemini_alias(alias: &Path, root: &Path, sid: &str) {
    let Some(project) = read_session_metadata(&alias.join(".project_root"), false) else {
        return;
    };
    let Ok(project) = std::str::from_utf8(&project) else {
        return;
    };
    let chats = alias.join("chats");
    if Path::new(project.trim()) != root || !plain_metadata(&chats).is_some_and(|m| m.is_dir()) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(chats) else {
        return;
    };
    let short_id = sid.get(..8).unwrap_or(sid);
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_stem().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with("session-")
            && (name.ends_with(short_id) || name.ends_with(sid))
            && matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("json" | "jsonl")
            )
            && native_session_matches(&path, sid, None)
        {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Best effort for native files with a matching ID and generation directory.
/// Never delete a Codeg-owned transcript: one-shot recording is disabled and
/// another process can reuse the very same agent/session ID for a real chat.
pub fn cleanup_ephemeral_session(agent_type: AgentType, external_id: Option<&str>) {
    if !matches!(agent_type, AgentType::Gemini | AgentType::ClaudeCode) {
        return;
    }
    let Some(sid) = external_id.filter(|s| is_safe_session_id_component(s)) else {
        return;
    };
    let Some(home) = dirs::home_dir() else {
        return;
    };
    let (folder, subdir) = if agent_type == AgentType::Gemini {
        (".gemini", "tmp")
    } else {
        (".claude", "projects")
    };
    let base = home.join(folder);
    let projects = base.join(subdir);
    if !plain_metadata(&base).is_some_and(|m| m.is_dir())
        || !plain_metadata(&projects).is_some_and(|m| m.is_dir())
    {
        return;
    }
    let Ok(entries) = std::fs::read_dir(projects) else {
        return;
    };
    let root = crate::paths::codeg_text_generation_root();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !plain_metadata(&dir).is_some_and(|m| m.is_dir()) {
            continue;
        }
        if agent_type == AgentType::Gemini {
            cleanup_gemini_alias(&dir, &root, sid);
        } else {
            let path = dir.join(format!("{sid}.jsonl"));
            if native_session_matches(&path, sid, Some(&root)) {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

async fn run_observed_on_session(
    session: &mut OneShotSession,
    request: &ObservedOneShotRequest,
    cancel: &CancellationToken,
    mut on_delta: Option<OneShotDeltaCallback>,
) -> Result<ObservedOneShotAnswer, OneShotError> {
    let deadline = request.timeout.map(|d| Instant::now() + d);
    let remaining_until = |end: Option<Instant>| -> Result<Duration, OneShotError> {
        let Some(end) = end else {
            return Ok(Duration::from_secs(60));
        };
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            let secs = request.timeout.unwrap_or_default().as_secs_f64();
            return Err(OneShotError::Failed(format!(
                "Timed out after {secs:.1}s."
            )));
        }
        Ok(left)
    };

    let selectors_wait = remaining_until(deadline)?.min(Duration::from_secs(60));
    tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(OneShotError::Cancelled),
        res = session.guard.manager.wait_for_selectors_ready(&session.guard.connection_id, selectors_wait) => {
            if let Err(err) = res {
                return Err(OneShotError::Failed(err.to_string()));
            }
        }
    }

    let (active_model, external_id) = {
        let s = session.state.read().await;
        let active = observed_model(
            s.config_options.as_deref().unwrap_or_default(),
            request.required_model.as_ref(),
        )?;
        (active, s.external_id.clone())
    };

    if cancel.is_cancelled() {
        return Err(OneShotError::Cancelled);
    }

    let started = Instant::now();
    let connection_id = session.guard.connection_id.clone();
    session
        .guard
        .manager
        .send_prompt(
            &connection_id,
            vec![PromptInputBlock::Text {
                text: request.prompt.clone(),
            }],
            crate::acp::prompt_admission::PromptSource::internal(),
        )
        .await
        .and_then(crate::acp::types::PromptSendOutcome::into_result)
        .map_err(|e| OneShotError::Failed(e.to_string()))?;

    let mut last_error: Option<String> = None;
    let mut streamed_text = String::new();
    let mut first_byte_ms: Option<u64> = None;

    loop {
        let wait_step = if deadline.is_some() {
            remaining_until(deadline)?.min(LIVENESS_INTERVAL)
        } else {
            LIVENESS_INTERVAL
        };
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(OneShotError::Cancelled),
            next = tokio::time::timeout(wait_step, session.rx.recv()) => next,
        };
        let step = match next {
            Ok(Ok(envelope)) => match &envelope.payload {
                AcpEvent::ContentDelta {
                    text,
                    parent_tool_use_id: None,
                } => {
                    if !text.is_empty() {
                        if first_byte_ms.is_none() {
                            first_byte_ms = Some(started.elapsed().as_millis() as u64);
                        }
                        streamed_text.push_str(text);
                        if let Some(cb) = on_delta.as_mut() {
                            if cb(text) {
                                return Ok(ObservedOneShotAnswer {
                                    text: streamed_text,
                                    cut_short: true,
                                    first_byte_ms,
                                    active_model,
                                    external_id,
                                });
                            }
                        }
                    }
                    Step::Continue
                }
                other => {
                    on_event(
                        &session.guard.manager,
                        &connection_id,
                        other,
                        &mut last_error,
                    )
                    .await
                }
            },
            Ok(Err(RecvError::Lagged(_))) | Err(_) => {
                if deadline.is_some_and(|end| Instant::now() >= end) {
                    let secs = request.timeout.unwrap_or_default().as_secs_f64();
                    return Err(OneShotError::Failed(format!(
                        "Timed out after {secs:.1}s."
                    )));
                }
                match check_state(
                    &session.guard.manager,
                    &connection_id,
                    &session.state,
                    session.turns_before,
                    &mut last_error,
                )
                .await
                {
                    Some(step) => step,
                    None => continue,
                }
            }
            Ok(Err(RecvError::Closed)) => Step::Ended,
        };

        match step {
            Step::Continue => {}
            Step::TurnEnded(stop_reason) => {
                let text = match answer(&session.state, &stop_reason, last_error.clone()).await {
                    Ok(t) => t,
                    Err(_)
                        if !matches!(stop_reason.as_str(), "refusal" | "cancelled")
                            && !streamed_text.trim().is_empty() =>
                    {
                        streamed_text
                    }
                    Err(err) => return Err(err),
                };
                if first_byte_ms.is_none() {
                    first_byte_ms = Some(started.elapsed().as_millis() as u64);
                }
                return Ok(ObservedOneShotAnswer {
                    text,
                    cut_short: matches!(stop_reason.as_str(), "max_tokens" | "max_turn_requests"),
                    first_byte_ms,
                    active_model,
                    external_id,
                });
            }
            Step::Ended => {
                let s = session.state.read().await;
                if s.turns_completed > session.turns_before && !s.turn_in_flight {
                    drop(s);
                    let text = match answer(&session.state, "end_turn", last_error).await {
                        Ok(t) => t,
                        Err(_) if !streamed_text.trim().is_empty() => streamed_text,
                        Err(err) => return Err(err),
                    };
                    if first_byte_ms.is_none() {
                        first_byte_ms = Some(started.elapsed().as_millis() as u64);
                    }
                    return Ok(ObservedOneShotAnswer {
                        text,
                        cut_short: false,
                        first_byte_ms,
                        active_model,
                        external_id,
                    });
                }
                return Err(OneShotError::Failed(last_error.unwrap_or_else(|| {
                    "the agent process ended before it answered".to_string()
                })));
            }
        }
    }
}

/// Runs a throwaway hidden one-shot session with selector verification, live
/// chunk observation, optional early stop and best-effort native cleanup.
#[codeg_macros::boxed_async]
pub async fn run_observed(
    manager: &ConnectionManager,
    db: &AppDatabase,
    data_dir: &Path,
    request: ObservedOneShotRequest,
    cancel: &CancellationToken,
    on_delta: Option<OneShotDeltaCallback>,
) -> Result<ObservedOneShotAnswer, OneShotError> {
    let agent_type = request.agent_type;
    let mut session = open(
        manager,
        db,
        data_dir,
        agent_type,
        request.mode_id.clone(),
        request.config_values.clone(),
        cancel,
    )
    .await?;

    let result = run_observed_on_session(&mut session, &request, cancel, on_delta).await;

    let external_id = session.state.read().await.external_id.clone();
    // Keep the drop guard armed if the caller cancels while disconnecting.
    let conn_id = &mut session.guard.connection_id;
    if manager.disconnect(conn_id).await.is_ok() {
        conn_id.clear();
    }
    if matches!(agent_type, AgentType::Gemini | AgentType::ClaudeCode) {
        let sid = external_id.clone();
        let _ = tokio::task::spawn_blocking(move || {
            cleanup_ephemeral_session(agent_type, sid.as_deref());
        })
        .await;
    }

    result.map(|mut ans| {
        if ans.external_id.is_none() {
            ans.external_id = external_id;
        }
        ans
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::connection::ConnectionCommand;
    use crate::acp::emit::emit_with_state;
    use crate::acp::types::TurnCompletionOrigin;
    use crate::db::service::agent_setting_service::{self, AgentDefaultInput};
    use crate::db::test_helpers::fresh_in_memory_db;

    #[test]
    fn claude_sessions_get_no_tools_no_history_and_their_own_prompt() {
        let meta = session_meta(AgentType::ClaudeCode).expect("claude takes the meta");
        let options = &meta["claudeCode"]["options"];
        assert_eq!(options["persistSession"], serde_json::json!(false));
        assert_eq!(options["tools"], serde_json::json!([]));
        assert_eq!(options["strictMcpConfig"], serde_json::json!(true));
        assert_eq!(options["title"], serde_json::json!(SESSION_TITLE));
        assert_eq!(options["promptSuggestions"], serde_json::json!(false));
        assert_eq!(
            meta["claudeCode"]["emitRawSDKMessages"],
            serde_json::json!(true)
        );
        assert_eq!(meta["systemPrompt"], serde_json::json!(SYSTEM_PROMPT));
    }

    #[test]
    fn codex_sessions_are_ephemeral() {
        assert_eq!(
            session_meta(AgentType::Codex).map(serde_json::Value::Object),
            Some(serde_json::json!({ "codex": { "ephemeral": true } }))
        );
    }

    #[test]
    fn other_agents_get_no_meta() {
        assert!(session_meta(AgentType::OpenCode).is_none());
    }

    #[test]
    fn only_the_one_shot_label_is_one_shot() {
        assert!(is_one_shot_owner(OWNER_LABEL));
        assert!(!is_one_shot_owner("main"));
        assert!(!is_one_shot_owner("automation"));
    }

    fn state_with_answer(text: Option<&str>) -> Arc<RwLock<SessionState>> {
        let mut state = SessionState::new(
            "conn".to_string(),
            AgentType::ClaudeCode,
            None,
            OWNER_LABEL.to_string(),
            None,
        );
        state.last_assistant_text = text.map(str::to_string);
        Arc::new(RwLock::new(state))
    }

    #[tokio::test]
    async fn a_finished_turn_hands_back_its_text_even_when_cut_short() {
        let state = state_with_answer(Some("fix: a"));
        assert_eq!(
            answer(&state, "end_turn", None).await,
            Ok("fix: a".to_string())
        );
        assert_eq!(
            answer(&state, "max_tokens", None).await,
            Ok("fix: a".to_string())
        );
    }

    #[tokio::test]
    async fn a_refusal_is_an_error_carrying_the_agents_explanation() {
        let state = state_with_answer(Some("I can't help with that."));
        assert_eq!(
            answer(&state, "refusal", None).await,
            Err(OneShotError::Failed("I can't help with that.".to_string()))
        );
        let silent = state_with_answer(None);
        assert_eq!(
            answer(&silent, "cancelled", Some("boom".to_string())).await,
            Err(OneShotError::Failed("boom".to_string()))
        );
    }

    #[tokio::test]
    async fn a_turn_without_text_is_an_error() {
        let state = state_with_answer(Some("   "));
        assert_eq!(
            answer(&state, "end_turn", None).await,
            Err(OneShotError::Failed(
                "the agent ended its turn without an answer (end_turn)".to_string()
            ))
        );
    }

    /// Wait for a dropped session's connection to be gone: the drop hands the
    /// disconnect to a task.
    async fn gone(manager: &ConnectionManager, connection_id: &str) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while manager.get_state(connection_id).await.is_some() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the connection is let go");
    }

    #[tokio::test]
    async fn an_open_session_answers_its_prompt_and_ends() {
        let manager = ConnectionManager::new();
        let mut commands = manager
            .insert_test_connection_live("conn", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let state = manager.get_state("conn").await.expect("connected");
        let session = OneShotSession::on_test_connection(&manager, "conn")
            .await
            .expect("opens");

        let agent = tokio::spawn(async move {
            let command = commands.recv().await;
            let Some(ConnectionCommand::Prompt { blocks, .. }) = command else {
                panic!("the prompt comes first");
            };
            for event in [
                AcpEvent::ContentDelta {
                    text: "fix: a".to_string(),
                    parent_tool_use_id: None,
                },
                AcpEvent::TurnComplete {
                    origin: TurnCompletionOrigin::Prompt,
                    session_id: "s".to_string(),
                    stop_reason: "end_turn".to_string(),
                    agent_type: "claude_code".to_string(),
                },
            ] {
                emit_with_state(&state, &EventEmitter::Noop, event).await;
            }
            let ended = matches!(commands.recv().await, Some(ConnectionCommand::Disconnect));
            (blocks, ended)
        });
        assert_eq!(
            session
                .prompt("write it".to_string(), &CancellationToken::new())
                .await,
            Ok(OneShotAnswer {
                text: "fix: a".to_string(),
                cut_short: false,
            })
        );
        let (blocks, ended) = agent.await.expect("the agent ran");
        assert_eq!(
            blocks,
            vec![PromptInputBlock::Text {
                text: "write it".to_string()
            }]
        );
        assert!(ended, "the session ends with its answer");
        gone(&manager, "conn").await;
    }

    #[tokio::test]
    async fn a_session_dropped_unused_ends_its_agent() {
        let manager = ConnectionManager::new();
        let mut commands = manager
            .insert_test_connection_live("conn", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let session = OneShotSession::on_test_connection(&manager, "conn")
            .await
            .expect("opens");
        drop(session);
        assert!(matches!(
            commands.recv().await,
            Some(ConnectionCommand::Disconnect)
        ));
        gone(&manager, "conn").await;
    }

    #[tokio::test]
    async fn a_run_reports_an_agent_that_cannot_start() {
        let db = fresh_in_memory_db().await;
        let agent_type = AgentType::custom("one-shot-disabled").expect("a valid id");
        // Disabled in the settings: refused before anything is started.
        agent_setting_service::ensure_defaults(
            &db.conn,
            &[AgentDefaultInput {
                agent_type,
                registry_id: "one-shot-disabled".to_string(),
                default_sort_order: 0,
            }],
        )
        .await
        .expect("a settings row");
        agent_setting_service::update_preferences(&db.conn, agent_type, false, None)
            .await
            .expect("disabled");
        let data_dir = tempfile::tempdir().expect("tempdir");
        let result = run(
            &ConnectionManager::new(),
            &db,
            data_dir.path(),
            OneShotRequest {
                agent_type,
                mode_id: None,
                config_values: BTreeMap::new(),
                prompt: "write it".to_string(),
            },
            &CancellationToken::new(),
        )
        .await;
        assert!(
            matches!(&result, Err(OneShotError::Unavailable(m)) if m.contains("disabled")),
            "{result:?}"
        );
    }

    #[test]
    fn explicit_model_requires_its_own_matching_selector() {
        use crate::acp::types::{SessionConfigBooleanInfo, SessionConfigSelectInfo};
        let mut opts = [
            SessionConfigOptionInfo {
                id: "custom_model".into(),
                name: "Custom".into(),
                description: None,
                category: Some("model".into()),
                recommended_value: None,
                kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                    current_value: "claude-sonnet-4-5".into(),
                    options: Vec::new(),
                    groups: Vec::new(),
                }),
            },
            SessionConfigOptionInfo {
                id: "model".into(),
                name: "Model".into(),
                description: None,
                category: Some("model".into()),
                recommended_value: None,
                kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                    current_value: "gpt-5".into(),
                    options: Vec::new(),
                    groups: Vec::new(),
                }),
            },
        ];
        let request = ("custom_model".into(), "claude-sonnet-4-5".into());
        assert_eq!(
            observed_model(&opts, Some(&request)).unwrap().as_deref(),
            Some("claude-sonnet-4-5")
        );
        assert_eq!(observed_model(&opts, None).unwrap().as_deref(), Some("gpt-5"));
        assert_eq!(observed_model(&[], None).unwrap(), None);
        assert!(observed_model(&[], Some(&request)).is_err());
        assert!(observed_model(&opts[1..], Some(&request)).is_err());
        let wrong = ("custom_model".into(), "gpt-5".into());
        assert!(observed_model(&opts, Some(&wrong)).is_err());
        opts[0].kind = SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo {
            current_value: true,
        });
        assert!(observed_model(&opts, Some(&request)).is_err());
    }

    #[test]
    fn a_reused_session_id_never_removes_an_existing_acp_transcript() {
        let home = tempfile::tempdir().unwrap();
        temp_env::with_var("CODEG_HOME", Some(home.path()), || {
            let agent = AgentType::custom("one-shot-reused-id").unwrap();
            let path = codeg_history::acp_transcript::transcript_path_in(
                &crate::paths::codeg_acp_transcripts_root(),
                codeg_history::acp::registry::registry_id_for(agent),
                "s1",
            )
            .unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "regular chat").unwrap();
            cleanup_ephemeral_session(agent, Some("s1"));
            assert_eq!(std::fs::read_to_string(path).unwrap(), "regular chat");
        });
    }

    #[test]
    fn native_cleanup_requires_exact_metadata_and_bounded_reads() {
        assert!(is_safe_session_id_component("abc-123_456"));
        assert!(!is_safe_session_id_component("../escape"));
        assert!(!is_safe_session_id_component("a/b"));
        assert!(!is_safe_session_id_component(""));
        assert!(!is_safe_session_id_component("1234567é"));

        let dir = tempfile::tempdir().unwrap();
        let chats = dir.path().join("chats");
        std::fs::create_dir(&chats).unwrap();
        let root = dir.path().join("generation");
        std::fs::write(dir.path().join(".project_root"), root.to_str().unwrap()).unwrap();
        let sid = "abcd1234-0000";
        let unrelated = chats.join("session-abcd1234-0000.jsonl");
        let other = serde_json::json!({"sessionId": "abcd1234-other", "text": sid});
        std::fs::write(&unrelated, other.to_string()).unwrap();
        let target = chats.join("session-abcd1234.jsonl");
        let record = serde_json::json!({"sessionId": sid, "cwd": root});
        std::fs::write(&target, format!("{record}\nsecond line")).unwrap();
        assert!(native_session_matches(&target, sid, Some(&root)));
        assert!(!native_session_matches(&target, sid, Some(dir.path())));
        cleanup_gemini_alias(dir.path(), dir.path(), sid);
        assert!(target.exists());
        cleanup_gemini_alias(dir.path(), &root, sid);
        assert!(!target.exists());
        assert!(unrelated.exists());

        std::fs::write(&target, vec![b'a'; 65_537]).unwrap();
        assert!(read_session_metadata(&target, true).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn gemini_cleanup_does_not_follow_a_link_to_another_chat_directory() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".project_root"), dir.path().to_str().unwrap()).unwrap();
        std::os::unix::fs::symlink(other.path(), dir.path().join("chats")).unwrap();
        let chat = other.path().join("session-abcd1234.json");
        std::fs::write(&chat, r#"{"sessionId":"abcd1234"}"#).unwrap();
        cleanup_gemini_alias(dir.path(), dir.path(), "abcd1234");
        assert!(chat.exists());
    }
}
