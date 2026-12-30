//! Cross-session asynchronous messaging backing logic (`list_sessions` and
//! `send_session_message`) + settings persistence (`session_messaging.enabled`).
//!
//! Mirrors `crate::commands::session_info`:
//!   * [`DbSessionMessaging`] — production [`SessionMessagingAccess`] impl
//!     using `ConnectionManager` + SQLite (`conversation` / `folder` /
//!     `agent_setting`).
//!   * `session_messaging.enabled` settings knob (**default true**), hot-swapped
//!     via [`SessionMessagingRuntimeConfig`] and re-checked on every call so
//!     flipping it off stops active sessions immediately.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::acp::error::AcpError;
use crate::acp::ext_launch::LaunchPurpose;
use crate::acp::feedback::{FeedbackStatus, FeedbackSubmitOutcome, MAX_FEEDBACK_CHARS};
use crate::acp::manager::ConnectionManager;
use crate::acp::prompt_admission::{self, PromptSource};
use crate::acp::session_messaging::{
    ListSessionsQuery, SendSessionMessageOutcome, SessionListItem, SessionListOutcome,
    SessionMessageDelivery, SessionMessagingAccess, SessionMessagingConfig,
    SessionMessagingRuntimeConfig, MAX_SESSION_MESSAGE_CHARS, MAX_SESSION_MESSAGE_HOPS,
    SESSION_MESSAGE_HEADER_PREFIX,
};
use crate::acp::types::{ConnectionStatus, PromptInputBlock, PromptSendOutcome};
use crate::app_error::AppCommandError;
use crate::db::entities::conversation::{self, ConversationKind};
use crate::db::service::{
    agent_setting_service, app_metadata_service, conversation_service, folder_service,
};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::models::conversation::DbConversationSummary;
use crate::web::event_bridge::{emit_event, EventEmitter, SESSION_MESSAGING_SETTINGS_CHANGED_EVENT};

/// How long a recorded hop count stays active on a session without a confirmed
/// human-initiated turn resetting it.
const HOP_TTL: Duration = Duration::from_secs(15 * 60);

/// Maximum characters of the caller's title embedded in the message header.
const HEADER_TITLE_MAX_CHARS: usize = 80;

#[derive(Debug, Clone, Copy)]
struct HopRecord {
    hop: u32,
    expires_at: Instant,
    token: u64,
    committed: bool,
}

#[derive(Default)]
struct HopTable {
    next_token: u64,
    records: HashMap<i32, Vec<HopRecord>>,
}

struct HopReservation {
    target_session_id: i32,
    token: u64,
}

impl HopTable {
    fn prune_expired(&mut self, now: Instant) {
        self.records.retain(|_, stack| {
            stack.retain(|rec| rec.expires_at > now);
            !stack.is_empty()
        });
    }

    fn current_hop(hops: &HashMap<i32, Vec<HopRecord>>, conv_id: i32, now: Instant) -> Option<u32> {
        hops.get(&conv_id)?
            .iter()
            .rev()
            .find(|rec| rec.expires_at > now)
            .map(|rec| rec.hop)
    }

    fn reserve(&mut self, target_session_id: i32, hop: u32, now: Instant) -> HopReservation {
        self.prune_expired(now);
        let token = self.next_token;
        self.next_token = self.next_token.wrapping_add(1);
        self.records
            .entry(target_session_id)
            .or_default()
            .push(HopRecord {
                hop,
                expires_at: now + HOP_TTL,
                token,
                committed: false,
            });
        HopReservation {
            target_session_id,
            token,
        }
    }

    fn apply_human_reset(&mut self, conv_id: i32) {
        // Clear previously committed records on a human-started turn, but keep
        // uncommitted incoming reservations alive so a fast reply to an
        // in-flight steer cannot wipe its hop count before delivery publishes.
        let remove_key = if let Some(stack) = self.records.get_mut(&conv_id) {
            stack.retain(|rec| !rec.committed);
            stack.is_empty()
        } else {
            false
        };
        if remove_key {
            self.records.remove(&conv_id);
        }
    }

    fn commit(&mut self, reservation: HopReservation, now: Instant) {
        self.prune_expired(now);
        let Some(stack) = self.records.get_mut(&reservation.target_session_id) else {
            return;
        };
        if let Some(idx) = stack.iter().position(|rec| rec.token == reservation.token) {
            stack[idx].committed = true;
            // Entries strictly older than the newest committed reservation can
            // never become visible again when remaining reservations roll back.
            stack.drain(..idx);
        }
    }

    fn rollback(&mut self, reservation: HopReservation, now: Instant) {
        self.prune_expired(now);
        let remove_key = if let Some(stack) = self.records.get_mut(&reservation.target_session_id) {
            stack.retain(|rec| rec.token != reservation.token);
            stack.is_empty()
        } else {
            false
        };
        if remove_key {
            self.records.remove(&reservation.target_session_id);
        }
    }
}

/// Production [`SessionMessagingAccess`] implementation.
pub struct DbSessionMessaging {
    pub db: Arc<AppDatabase>,
    pub manager: Arc<ConnectionManager>,
    pub data_dir: PathBuf,
    pub config: SessionMessagingRuntimeConfig,
    hops: Arc<Mutex<HopTable>>,
}

impl DbSessionMessaging {
    pub fn new(
        db: Arc<AppDatabase>,
        manager: Arc<ConnectionManager>,
        data_dir: PathBuf,
        config: SessionMessagingRuntimeConfig,
    ) -> Self {
        Self {
            db,
            manager,
            data_dir,
            config,
            hops: Arc::new(Mutex::new(HopTable::default())),
        }
    }

    async fn caller_conversation_id(&self, caller_connection_id: &str) -> Option<i32> {
        let state = self.manager.get_state(caller_connection_id).await?;
        let s = state.read().await;
        s.conversation_id
    }

    async fn next_hop_for(
        &self,
        caller_connection_id: &str,
        caller_conv_id: Option<i32>,
    ) -> Result<u32, u32> {
        // Resolve the caller's SessionState handle before taking `self.hops`
        // (never hold `hops` across `ConnectionManager::connections`), then
        // inspect `latest_turn_is_human` while holding `self.hops` so a
        // concurrent `commit_hop` after `FeedbackSubmitted` / prompt publish
        // cannot be wiped by a stale human-turn snapshot.
        let caller_state = self.manager.get_state(caller_connection_id).await;
        let mut hops = self.hops.lock().await;
        let now = Instant::now();
        hops.prune_expired(now);
        if let Some(cid) = caller_conv_id {
            let caller_latest_turn_is_human = match caller_state.as_ref() {
                Some(state_arc) => {
                    let s = state_arc.read().await;
                    session_latest_turn_is_human(&s)
                }
                None => false,
            };
            if caller_latest_turn_is_human {
                hops.apply_human_reset(cid);
            }
        }
        compute_next_hop(&hops.records, caller_conv_id, now)
    }

    async fn reserve_hop(&self, target_session_id: i32, hop: u32) -> HopReservation {
        let mut hops = self.hops.lock().await;
        hops.reserve(target_session_id, hop, Instant::now())
    }

    async fn commit_hop(&self, reservation: HopReservation) {
        let mut hops = self.hops.lock().await;
        hops.commit(reservation, Instant::now());
    }

    async fn rollback_hop(&self, reservation: HopReservation) {
        let mut hops = self.hops.lock().await;
        hops.rollback(reservation, Instant::now());
    }

    async fn is_agent_disabled(&self, agent_type: AgentType) -> bool {
        let Ok(rows) = agent_setting_service::list(&self.db.conn).await else {
            return true;
        };
        rows.into_iter().any(|row| {
            !row.enabled
                && serde_json::from_str::<AgentType>(&row.agent_type).ok() == Some(agent_type)
        })
    }

    async fn find_live_target_connection(&self, target: &DbConversationSummary) -> Option<String> {
        let instance = target.agent_instance.clone().unwrap_or_else(|| codeg_protocol::agent::AgentInstanceId::default_for(target.agent_type));
        let fence = self.manager.relocation_fence(&self.db.conn, target.id).await;
        let dir = fence.as_ref().map(|(_, path)| path.as_str());
        let conn_id = match self
            .manager
            .find_connection_by_conversation_id_in(target.id, Some(&instance), dir)
            .await
        {
            Some(id) => id,
            None => {
                let ext_id = target
                    .external_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?;
                self.manager
                    .find_connection_by_external_id_in(ext_id, target.agent_type, Some(&instance), dir)
                    .await?
            }
        };
        let state_arc = self.manager.get_state(&conn_id).await?;
        let status = state_arc.read().await.status.clone();
        if matches!(
            status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return None;
        }
        Some(conn_id)
    }

    async fn deliver_to_live(
        &self,
        conn_id: &str,
        target: &DbConversationSummary,
        envelope: String,
        next_hop: u32,
        options: codeg_protocol::acp::session_options::SessionOptionOverrides,
    ) -> SendSessionMessageOutcome {
        let target_session_id = target.id;
        let folder_id = target.folder_id;
        let target_agent = Some(agent_type_str(target.agent_type));
        let target_title = target.title.clone().filter(|t| !t.trim().is_empty());
        let Some(state_arc) = self.manager.get_state(conn_id).await else {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "target_unavailable",
                "Target connection disappeared before delivery.",
            );
        };
        if !self.manager.matches_saved_session(conn_id, target).await {
            return SendSessionMessageOutcome::refused(
                target_session_id, "target_unavailable",
                "The session or account changed before delivery. Try again.",
            );
        }
        let (turn_in_flight, blocked_on_user) = {
            let s = state_arc.read().await;
            self.manager.session_action_status(&s)
        };
        if blocked_on_user {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "target_blocked_on_user",
                "Target session is waiting on a user permission, question, or plan approval.",
            );
        }

        if turn_in_flight && !options.is_empty() {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "cannot_change_options_while_running",
                "Target session has a turn in flight; wait until it finishes before changing model/effort/mode, or omit those fields to steer the active turn.",
            );
        }

        // When explicit options are requested on an idle live session, hold
        // `prompt_lock` continuously across the idle re-check, option RPCs,
        // hop reservation, and prompt enqueue so a competing send cannot start
        // a turn mid-override.
        if !turn_in_flight && !options.is_empty() {
            let blocks = vec![PromptInputBlock::Text { text: envelope }];
            let reserved = match self
                .manager
                .reserve_idle_and_apply_options(
                    conn_id,
                    &blocks,
                    folder_id,
                    target_session_id,
                    &PromptSource::delegation(),
                    &options,
                )
                .await
            {
                Ok(r) => r,
                Err(crate::acp::manager::IdleOptionError::Busy) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "cannot_change_options_while_running",
                        "Target session has a turn in flight; wait until it finishes before changing model/effort/mode, or omit those fields to steer the active turn.",
                    );
                }
                Err(crate::acp::manager::IdleOptionError::BlockedOnUser) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "target_blocked_on_user",
                        "Target session is waiting on a user permission, question, or plan approval.",
                    );
                }
                Err(crate::acp::manager::IdleOptionError::Denied(reason)) => {
                    return SendSessionMessageOutcome::refused(target_session_id, "denied", reason);
                }
                Err(crate::acp::manager::IdleOptionError::Options(err)) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        err.code,
                        err.message,
                    );
                }
                Err(crate::acp::manager::IdleOptionError::Failed(err)) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "send_failed",
                        err.to_string(),
                    );
                }
            };
            let applied = reserved.applied.clone();
            let reservation = self.reserve_hop(target_session_id, next_hop).await;
            let send_res = self
                .manager
                .send_prompt_linked_with_reservation(
                    &self.db,
                    conn_id,
                    reserved,
                    blocks,
                    folder_id,
                    target_session_id,
                    Vec::new(),
                    PromptSource::delegation(),
                )
                .await
                .and_then(PromptSendOutcome::into_result);
            return match send_res {
                Ok(_) => {
                    self.commit_hop(reservation).await;
                    SendSessionMessageOutcome::delivered(
                        target_session_id,
                        SessionMessageDelivery::StartedTurn,
                        target_agent,
                        target_title,
                        next_hop,
                        MAX_SESSION_MESSAGE_HOPS,
                    )
                    .with_applied_options(applied)
                }
                Err(e) => {
                    self.rollback_hop(reservation).await;
                    let code = if matches!(e, AcpError::TurnInProgress) {
                        "target_busy"
                    } else {
                        "send_failed"
                    };
                    SendSessionMessageOutcome::refused(target_session_id, code, e.to_string())
                }
            };
        }

        // Reserve the target's hop before any delivery path can expose the
        // message to the receiver, rolling back cleanly on failure/refusal
        // without clobbering a newer delivery.
        if turn_in_flight && envelope.chars().count() > MAX_FEEDBACK_CHARS {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "message_too_long_for_steer",
                format!(
                    "Target session is mid-turn; steered messages including sender header are limited to {MAX_FEEDBACK_CHARS} characters. Shorten the message or retry after its current turn finishes."
                ),
            );
        }
        let reservation = self.reserve_hop(target_session_id, next_hop).await;

        if turn_in_flight {
            match self
                .manager
                .submit_feedback_for_turn(
                    conn_id,
                    envelope.clone(),
                    None,
                    None,
                    PromptSource::delegation(),
                )
                .await
            {
                Ok(FeedbackSubmitOutcome::Submitted { item }) => {
                    let delivery = match item.status {
                        FeedbackStatus::Delivered | FeedbackStatus::Sent => {
                            SessionMessageDelivery::Steered
                        }
                        FeedbackStatus::Pending => SessionMessageDelivery::QueuedFeedback,
                        FeedbackStatus::Failed => {
                            self.rollback_hop(reservation).await;
                            return SendSessionMessageOutcome::refused(
                                target_session_id,
                                "send_failed",
                                item.delivery_error
                                    .unwrap_or_else(|| "Mid-turn steering failed.".into()),
                            );
                        }
                    };
                    self.commit_hop(reservation).await;
                    return SendSessionMessageOutcome::delivered(
                        target_session_id,
                        delivery,
                        target_agent,
                        target_title,
                        next_hop,
                        MAX_SESSION_MESSAGE_HOPS,
                    );
                }
                Ok(FeedbackSubmitOutcome::Rerouted(reroute)) => {
                    if let Some(handle) = reroute.handle {
                        prompt_admission::release_prompt_handles(&[handle]);
                    }
                    // Turn ended mid-race: fall through to starting a new turn,
                    // keeping the reservation active so a fast reply sees next_hop.
                }
                Ok(FeedbackSubmitOutcome::Denied(denial)) => {
                    self.rollback_hop(reservation).await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "denied",
                        denial.reason,
                    );
                }
                Err(AcpError::NoActiveTurn) => {
                    // Turn ended mid-race: fall through to starting a new turn,
                    // keeping the reservation active.
                }
                Err(AcpError::FeedbackDisabled) => {
                    self.rollback_hop(reservation).await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "target_busy",
                        "Target session is busy and live steering/feedback is disabled.",
                    );
                }
                Err(e) => {
                    self.rollback_hop(reservation).await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "send_failed",
                        e.to_string(),
                    );
                }
            }
        }

        // Idle send (or fall-through after a mid-race turn end).
        let send_res = self
            .manager
            .send_prompt_linked_with_suffix(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text: envelope }],
                Some(folder_id),
                Some(target_session_id),
                None,
                Vec::new(),
                PromptSource::delegation(),
            )
            .await
            .and_then(PromptSendOutcome::into_result);

        match send_res {
            Ok(_) => {
                self.commit_hop(reservation).await;
                SendSessionMessageOutcome::delivered(
                    target_session_id,
                    SessionMessageDelivery::StartedTurn,
                    target_agent,
                    target_title,
                    next_hop,
                    MAX_SESSION_MESSAGE_HOPS,
                )
            }
            Err(e) => {
                self.rollback_hop(reservation).await;
                let code = if matches!(e, AcpError::TurnInProgress) {
                    "target_busy"
                } else {
                    "send_failed"
                };
                SendSessionMessageOutcome::refused(target_session_id, code, e.to_string())
            }
        }
    }
}

#[async_trait]
impl SessionMessagingAccess for DbSessionMessaging {
    async fn list_sessions(
        &self,
        caller_connection_id: &str,
        query: ListSessionsQuery,
    ) -> SessionListOutcome {
        if !self.config.is_enabled().await {
            return SessionListOutcome::refused("Session messaging is disabled in settings.");
        }

        let caller_conv_id = self.caller_conversation_id(caller_connection_id).await;
        let live_map = self.manager.live_conversation_states().await;

        let folders = match folder_service::list_all_folder_details(&self.db.conn).await {
            Ok(list) => list,
            Err(e) => {
                return SessionListOutcome::refused(format!("Failed to list workspace folders: {e}"))
            }
        };
        let folder_map: HashMap<i32, _> = folders.into_iter().map(|f| (f.id, f)).collect();

        let folder_ids_filter = query.folder_path.as_deref().map(|raw| {
            let needle = normalize_path_for_compare(raw);
            folder_map
                .values()
                .filter(|f| normalize_path_for_compare(&f.path) == needle)
                .map(|f| f.id)
                .collect::<Vec<i32>>()
        });
        if let Some(ids) = &folder_ids_filter {
            if ids.is_empty() {
                return SessionListOutcome::ok(
                    caller_conv_id,
                    Vec::new(),
                    Some("No workspace folder matches that path.".to_string()),
                );
            }
        }

        let live_ids: Vec<i32> = live_map.keys().copied().collect();
        if query.active_only && live_ids.is_empty() {
            return SessionListOutcome::ok(caller_conv_id, Vec::new(), None);
        }

        let mut stmt = conversation::Entity::find()
            .filter(conversation::Column::DeletedAt.is_null())
            .filter(conversation::Column::Kind.ne(ConversationKind::Personal))
            .filter(conversation::Column::Kind.ne(ConversationKind::Loop));

        if let Some(ids) = folder_ids_filter {
            stmt = stmt.filter(conversation::Column::FolderId.is_in(ids));
        }
        if let Some(agent_type) = query.agent_type.as_deref() {
            stmt = stmt.filter(conversation::Column::AgentType.eq(agent_type));
        }
        if query.active_only {
            stmt = stmt.filter(conversation::Column::Id.is_in(live_ids));
        }

        let rows = match stmt
            .order_by_desc(conversation::Column::UpdatedAt)
            .order_by_desc(conversation::Column::Id)
            .limit(u64::from(query.limit.max(1)))
            .all(&self.db.conn)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                return SessionListOutcome::refused(format!("Failed to list sessions: {e}"))
            }
        };

        let sessions = rows
            .into_iter()
            .map(|row| {
                let folder = folder_map.get(&row.folder_id);
                let live = live_map.get(&row.id);
                let status = serde_json::to_value(&row.status)
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                SessionListItem {
                    session_id: row.id,
                    agent_type: row.agent_type,
                    title: row.title.filter(|t| !t.trim().is_empty()),
                    status,
                    workspace_path: folder.map(|f| f.path.clone()),
                    workspace_name: folder.map(|f| f.name.clone()),
                    git_branch: row.git_branch,
                    is_live: live.is_some(),
                    turn_in_flight: live.is_some_and(|l| l.turn_in_flight),
                    is_current: caller_conv_id == Some(row.id),
                    parent_id: row.parent_id,
                    updated_at: row.updated_at.to_rfc3339(),
                }
            })
            .collect();

        SessionListOutcome::ok(caller_conv_id, sessions, None)
    }

    async fn send_message(
        &self,
        caller_connection_id: &str,
        target_session_id: i32,
        message: String,
        options: codeg_protocol::acp::session_options::SessionOptionOverrides,
    ) -> SendSessionMessageOutcome {
        if !self.config.is_enabled().await {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "disabled",
                "Session messaging is disabled in settings.",
            );
        }

        let trimmed = message.trim();
        if trimmed.is_empty() {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "invalid_message",
                "Message cannot be empty.",
            );
        }
        if trimmed.chars().count() > MAX_SESSION_MESSAGE_CHARS {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "message_too_long",
                format!("Message exceeds {MAX_SESSION_MESSAGE_CHARS} characters."),
            );
        }

        let caller_conv_id = self.caller_conversation_id(caller_connection_id).await;
        if caller_conv_id == Some(target_session_id) {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "self_target",
                "Cannot send a cross-session message to the current session.",
            );
        }

        let target = match conversation_service::get_by_id(&self.db.conn, target_session_id).await {
            Ok(row) => row,
            Err(_) => {
                return SendSessionMessageOutcome::refused(
                    target_session_id,
                    "not_found",
                    format!("No session matches id {target_session_id}."),
                );
            }
        };

        if matches!(
            target.kind,
            ConversationKind::Personal | ConversationKind::Loop
        ) {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "unsupported_session",
                "Cannot send cross-session messages directly to this session kind.",
            );
        }

        let next_hop = match self
            .next_hop_for(caller_connection_id, caller_conv_id)
            .await
        {
            Ok(hop) => hop,
            Err(current) => {
                return SendSessionMessageOutcome::refused(
                    target_session_id,
                    "hop_limit_exceeded",
                    format!(
                        "Cross-session hop limit reached ({current}/{MAX_SESSION_MESSAGE_HOPS}). A human turn on the calling session resets the counter."
                    ),
                );
            }
        };

        let (caller_agent, caller_title) = match caller_conv_id {
            Some(cid) => match conversation_service::get_by_id(&self.db.conn, cid).await {
                Ok(row) => (Some(agent_type_str(row.agent_type)), row.title),
                Err(_) => (None, None),
            },
            None => (None, None),
        };

        let envelope = format_message_envelope(
            caller_conv_id,
            caller_agent.as_deref(),
            caller_title.as_deref(),
            trimmed,
        );

        let target_agent = Some(agent_type_str(target.agent_type));
        let target_title = target.title.clone().filter(|t| !t.trim().is_empty());

        if let Some(conn_id) = self.find_live_target_connection(&target).await {
            return self
                .deliver_to_live(&conn_id, &target, envelope, next_hop, options)
                .await;
        }

        // Target is offline — wake it from its stored `external_id`.
        let Some(external_id) = target.external_id.clone().filter(|id| !id.trim().is_empty()) else {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "not_resumable",
                "Target session is offline and has no stored agent session id to resume.",
            );
        };

        if self.is_agent_disabled(target.agent_type).await {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "agent_disabled",
                format!(
                    "Target agent '{}' is disabled in settings.",
                    agent_type_str(target.agent_type)
                ),
            );
        }

        let Some(folder) = folder_service::get_folder_by_id(&self.db.conn, target.folder_id)
            .await
            .ok()
            .flatten()
        else {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "folder_not_found",
                "Target session's workspace folder no longer exists.",
            );
        };

        let Some((emitter, owner_window)) = self
            .manager
            .parent_spawn_context(caller_connection_id)
            .await
        else {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "caller_not_found",
                "Calling connection is no longer active.",
            );
        };

        let instance = target.agent_instance.clone().unwrap_or_else(|| codeg_protocol::agent::AgentInstanceId::default_for(target.agent_type));
        let launch = match crate::commands::acp::resolve_for_spawn(
            &self.db,
            &instance,
            Some(&external_id),
            self.data_dir.as_path(),
        )
        .await
        {
            Ok(env) => env,
            Err(e) => {
                return SendSessionMessageOutcome::refused(
                    target_session_id,
                    "spawn_failed",
                    e.to_string(),
                );
            }
        };

        let mut selection = crate::commands::acp::resolve_connect_selection(
            &self.db.conn,
            &self.manager,
            &instance,
            Some(target_session_id),
            Some(&external_id),
            None,
            BTreeMap::new(),
        )
        .await;
        if !options.is_empty() {
            crate::acp::session_options::strip_overridden_prefs(
                &mut selection.mode_id,
                &mut selection.config_values,
                &options,
            );
        }

        let outcome = match self
            .manager
            .spawn_agent_for_conversation(
                LaunchPurpose::Session,
                instance,
                Some(folder.path),
                Some(external_id),
                launch,
                owner_window,
                emitter,
                selection.mode_id.clone(),
                selection.config_values.clone(),
                selection.row_id.or(Some(target_session_id)),
                selection.folder_id.or(Some(target.folder_id)),
            )
            .await
        {
            Ok(o) => o,
            Err(e) => {
                return SendSessionMessageOutcome::refused(
                    target_session_id,
                    "spawn_failed",
                    e.to_string(),
                );
            }
        };

        if let Some(err) = outcome.failure {
            return SendSessionMessageOutcome::refused(
                target_session_id,
                "spawn_failed",
                err.message,
            );
        }

        if !outcome.reused {
            let Some(state) = self.manager.get_state(&outcome.connection_id).await else {
                return SendSessionMessageOutcome::refused(
                    target_session_id, "target_unavailable", "The resumed connection ended.",
                );
            };
            let s = state.read().await;
            if self.manager.session_action_status(&s).1 {
                return SendSessionMessageOutcome::refused(
                    target_session_id, "target_blocked_on_user", "The target needs a user response.",
                );
            }
        }
        if outcome.reused {
            return self
                .deliver_to_live(&outcome.connection_id, &target, envelope, next_hop, options)
                .await;
        }

        // When waking an offline target with explicit overrides, hold
        // `prompt_lock` continuously across the idle check, option RPCs,
        // selection bind, hop reservation, and prompt enqueue so a concurrent
        // wake/attach cannot start a turn mid-override (spawn dedup only covers
        // establishment, not option application).
        if !options.is_empty() {
            let blocks = vec![PromptInputBlock::Text { text: envelope }];
            let disconnect_if_idle = || async {
                let should_disconnect = match self.manager.get_state(&outcome.connection_id).await {
                    Some(state_arc) => self.manager.session_action_status(&*state_arc.read().await) == (false, false),
                    None => false,
                };
                if should_disconnect {
                    let _ = self.manager.disconnect(&outcome.connection_id).await;
                }
            };
            let reserved = match self
                .manager
                .reserve_idle_and_apply_options(
                    &outcome.connection_id,
                    &blocks,
                    target.folder_id,
                    target_session_id,
                    &PromptSource::delegation(),
                    &options,
                )
                .await
            {
                Ok(r) => r,
                Err(crate::acp::manager::IdleOptionError::Busy) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "cannot_change_options_while_running",
                        "Target session has a turn in flight; wait until it finishes before changing model/effort/mode, or omit those fields to steer the active turn.",
                    );
                }
                Err(crate::acp::manager::IdleOptionError::BlockedOnUser) => {
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "target_blocked_on_user",
                        "Target session is waiting on a user permission, question, or plan approval.",
                    );
                }
                Err(crate::acp::manager::IdleOptionError::Denied(reason)) => {
                    disconnect_if_idle().await;
                    return SendSessionMessageOutcome::refused(target_session_id, "denied", reason);
                }
                Err(crate::acp::manager::IdleOptionError::Options(err)) => {
                    disconnect_if_idle().await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        err.code,
                        err.message,
                    );
                }
                Err(crate::acp::manager::IdleOptionError::Failed(err)) => {
                    disconnect_if_idle().await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "send_failed",
                        err.to_string(),
                    );
                }
            };

            if let Some(row_id) = selection.row_id {
                if let Err(err) = self
                    .manager
                    .bind_selection_conversation(
                        &outcome.connection_id,
                        row_id,
                        selection.composer_mode_id,
                    )
                    .await
                {
                    self.manager
                        .rollback_idle_reservation(&outcome.connection_id, reserved)
                        .await;
                    disconnect_if_idle().await;
                    return SendSessionMessageOutcome::refused(
                        target_session_id,
                        "spawn_failed",
                        err.to_string(),
                    );
                }
            }

            let applied = reserved.applied.clone();
            let reservation = self.reserve_hop(target_session_id, next_hop).await;
            let send_res = self
                .manager
                .send_prompt_linked_with_reservation(
                    &self.db,
                    &outcome.connection_id,
                    reserved,
                    blocks,
                    target.folder_id,
                    target_session_id,
                    Vec::new(),
                    PromptSource::delegation(),
                )
                .await
                .and_then(PromptSendOutcome::into_result);

            return match send_res {
                Ok(_) => {
                    self.commit_hop(reservation).await;
                    SendSessionMessageOutcome::delivered(
                        target_session_id,
                        SessionMessageDelivery::ResumedAndStarted,
                        target_agent,
                        target_title,
                        next_hop,
                        MAX_SESSION_MESSAGE_HOPS,
                    )
                    .with_applied_options(applied)
                }
                Err(e) => {
                    self.rollback_hop(reservation).await;
                    let is_busy = matches!(e, AcpError::TurnInProgress);
                    if !is_busy {
                        let should_disconnect =
                            match self.manager.get_state(&outcome.connection_id).await {
                                Some(state_arc) => {
                                    let active = self.manager.session_action_status(&*state_arc.read().await);
                                let turn_in_flight = active.0 || active.1;
                                    should_disconnect_after_spawn_send_error(&e, turn_in_flight)
                                }
                                None => false,
                            };
                        if should_disconnect {
                            let _ = self.manager.disconnect(&outcome.connection_id).await;
                        }
                    }
                    SendSessionMessageOutcome::refused(
                        target_session_id,
                        if is_busy {
                            "target_busy"
                        } else {
                            "send_failed"
                        },
                        e.to_string(),
                    )
                }
            };
        }

        if let Some(row_id) = selection.row_id {
            if let Err(err) = self
                .manager
                .bind_selection_conversation(
                    &outcome.connection_id,
                    row_id,
                    selection.composer_mode_id,
                )
                .await
            {
                let _ = self.manager.disconnect(&outcome.connection_id).await;
                return SendSessionMessageOutcome::refused(
                    target_session_id,
                    "spawn_failed",
                    err.to_string(),
                );
            }
        }

        let reservation = self.reserve_hop(target_session_id, next_hop).await;
        let send_res = self
            .manager
            .send_prompt_linked_with_suffix(
                &self.db,
                &outcome.connection_id,
                vec![PromptInputBlock::Text { text: envelope }],
                Some(target.folder_id),
                Some(target_session_id),
                None,
                Vec::new(),
                PromptSource::delegation(),
            )
            .await
            .and_then(PromptSendOutcome::into_result);

        match send_res {
            Ok(_) => {
                self.commit_hop(reservation).await;
                SendSessionMessageOutcome::delivered(
                    target_session_id,
                    SessionMessageDelivery::ResumedAndStarted,
                    target_agent,
                    target_title,
                    next_hop,
                    MAX_SESSION_MESSAGE_HOPS,
                )
            }
            Err(e) => {
                self.rollback_hop(reservation).await;
                // Only disconnect a freshly spawned connection when no other
                // caller has adopted it and started a turn. The spawn
                // deduplication lock is released before bind/send, so another
                // message or a user attaching during wake-up can reuse it.
                let is_busy = matches!(e, AcpError::TurnInProgress);
                if !is_busy {
                    let should_disconnect =
                        match self.manager.get_state(&outcome.connection_id).await {
                            Some(state_arc) => {
                                let active = self.manager.session_action_status(&*state_arc.read().await);
                                let turn_in_flight = active.0 || active.1;
                                should_disconnect_after_spawn_send_error(&e, turn_in_flight)
                            }
                            None => false,
                        };
                    if should_disconnect {
                        let _ = self.manager.disconnect(&outcome.connection_id).await;
                    }
                }
                SendSessionMessageOutcome::refused(
                    target_session_id,
                    if is_busy {
                        "target_busy"
                    } else {
                        "send_failed"
                    },
                    e.to_string(),
                )
            }
        }
    }
}

fn session_latest_turn_is_human(s: &crate::acp::SessionState) -> bool {
    let prompt_is_session_message = s.pending_user_message.as_ref().is_some_and(|m| {
        m.blocks.iter().any(|b| match b {
            crate::acp::types::UserMessageBlock::Text { text } => {
                text.trim_start().starts_with(SESSION_MESSAGE_HEADER_PREFIX)
            }
            _ => false,
        })
    });
    let feedback_is_session_message = s
        .feedback
        .iter()
        .any(|item| item.text.trim_start().starts_with(SESSION_MESSAGE_HEADER_PREFIX));
    s.pending_user_message.is_some() && !prompt_is_session_message && !feedback_is_session_message
}

fn should_disconnect_after_spawn_send_error(err: &AcpError, turn_in_flight: bool) -> bool {
    !matches!(err, AcpError::TurnInProgress) && !turn_in_flight
}

fn compute_next_hop(
    hops: &HashMap<i32, Vec<HopRecord>>,
    caller_conv_id: Option<i32>,
    now: Instant,
) -> Result<u32, u32> {
    let caller_hop = caller_conv_id
        .and_then(|cid| HopTable::current_hop(hops, cid, now))
        .unwrap_or(0);
    let next = caller_hop + 1;
    if next > MAX_SESSION_MESSAGE_HOPS {
        Err(caller_hop)
    } else {
        Ok(next)
    }
}

fn format_message_envelope(
    caller_conv_id: Option<i32>,
    caller_agent: Option<&str>,
    caller_title: Option<&str>,
    body: &str,
) -> String {
    match caller_conv_id {
        Some(cid) => {
            let title = caller_title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| truncate_chars(t, HEADER_TITLE_MAX_CHARS));
            let meta = match (caller_agent.filter(|a| !a.is_empty()), title) {
                (Some(a), Some(t)) => format!(" ({a} · {t})"),
                (Some(a), None) => format!(" ({a})"),
                (None, Some(t)) => format!(" ({t})"),
                (None, None) => String::new(),
            };
            format!(
                "{SESSION_MESSAGE_HEADER_PREFIX}{cid}{meta}]\n{body}\n\n(Reply to session #{cid} via send_session_message if a response is needed.)"
            )
        }
        None => format!("{SESSION_MESSAGE_HEADER_PREFIX}unknown]\n{body}"),
    }
}

fn normalize_path_for_compare(raw: &str) -> String {
    let normalized = raw.trim().replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let base = if trimmed.is_empty() { "/" } else { trimmed };
    if cfg!(windows) {
        base.to_ascii_lowercase()
    } else {
        base.to_string()
    }
}

fn agent_type_str(at: AgentType) -> String {
    serde_json::to_value(at)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

fn truncate_chars(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let mut out: String = s.chars().take(cap).collect();
    out.push('…');
    out
}

// ===========================================================================
// Settings persistence — `session_messaging.enabled` (default ON). Mirrors
// `crate::commands::session_info`.
// ===========================================================================

pub const KEY_SESSION_MESSAGING_ENABLED: &str = "session_messaging.enabled";

/// On by default (`enabled: true`). Users can turn cross-session messaging off
/// in Collaboration settings or the status-bar popover; the flag is re-checked
/// dynamically on every tool call.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionMessagingSettings {
    pub enabled: bool,
}

impl Default for SessionMessagingSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

impl SessionMessagingSettings {
    fn into_runtime_config(self) -> SessionMessagingConfig {
        SessionMessagingConfig {
            enabled: self.enabled,
        }
    }
}

pub async fn load_session_messaging_settings(conn: &DatabaseConnection) -> SessionMessagingSettings {
    let mut settings = SessionMessagingSettings::default();
    if let Ok(Some(raw)) =
        app_metadata_service::get_value(conn, KEY_SESSION_MESSAGING_ENABLED).await
    {
        if let Ok(v) = raw.parse::<bool>() {
            settings.enabled = v;
        }
    }
    settings
}

pub async fn apply_persisted_session_messaging_config(
    conn: &DatabaseConnection,
    config: &SessionMessagingRuntimeConfig,
) {
    let settings = load_session_messaging_settings(conn).await;
    config.set(settings.into_runtime_config()).await;
}

pub async fn set_session_messaging_settings_core(
    conn: &DatabaseConnection,
    config: &SessionMessagingRuntimeConfig,
    emitter: &EventEmitter,
    desired: SessionMessagingSettings,
) -> Result<SessionMessagingSettings, AppCommandError> {
    app_metadata_service::upsert_value(
        conn,
        KEY_SESSION_MESSAGING_ENABLED,
        &desired.enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    config.set(desired.clone().into_runtime_config()).await;
    emit_event(emitter, SESSION_MESSAGING_SETTINGS_CHANGED_EVENT, &desired);
    Ok(desired)
}

// -------- Tauri commands -----------------------------------------------------

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_session_messaging_settings(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<SessionMessagingSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(load_session_messaging_settings(&db.conn).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_session_messaging_settings(
    #[cfg(feature = "tauri-runtime")] app: tauri::AppHandle,
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    #[cfg(feature = "tauri-runtime")] config: tauri::State<'_, SessionMessagingRuntimeConfig>,
    settings: SessionMessagingSettings,
) -> Result<SessionMessagingSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        let emitter = EventEmitter::from_app(&app);
        set_session_messaging_settings_core(&db.conn, &config, &emitter, settings).await
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = settings;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn settings_default_on_and_round_trip() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        assert!(load_session_messaging_settings(&db.conn).await.enabled);

        let config = SessionMessagingRuntimeConfig::new();
        set_session_messaging_settings_core(
            &db.conn,
            &config,
            &EventEmitter::Noop,
            SessionMessagingSettings { enabled: false },
        )
        .await
        .unwrap();
        assert!(!load_session_messaging_settings(&db.conn).await.enabled);
        assert!(!config.is_enabled().await);
    }

    #[test]
    fn hop_counter_enforces_limit_and_resets_on_human_turn_or_expiry() {
        let now = Instant::now();
        let mut table = HopTable::default();
        assert_eq!(compute_next_hop(&table.records, Some(1), now), Ok(1));

        let r = table.reserve(1, MAX_SESSION_MESSAGE_HOPS, now);
        table.commit(r, now);
        assert_eq!(
            compute_next_hop(&table.records, Some(1), now),
            Err(MAX_SESSION_MESSAGE_HOPS)
        );
        // Expired TTL resets hop counter.
        assert_eq!(
            compute_next_hop(&table.records, Some(1), now + HOP_TTL + Duration::from_secs(1)),
            Ok(1)
        );
        // Human turn resets committed hop records when no steer is in flight.
        table.apply_human_reset(1);
        assert_eq!(compute_next_hop(&table.records, Some(1), now), Ok(1));

        // Human turn must NOT wipe an uncommitted incoming reservation (e.g.
        // fast reply to an in-flight native steer before feedback publishes).
        let old = table.reserve(1, 3, now);
        table.commit(old, now);
        let incoming = table.reserve(1, MAX_SESSION_MESSAGE_HOPS, now);
        table.apply_human_reset(1);
        assert_eq!(
            compute_next_hop(&table.records, Some(1), now),
            Err(MAX_SESSION_MESSAGE_HOPS)
        );
        // Once the in-flight steer commits, a later human turn resets it.
        table.commit(incoming, now);
        table.apply_human_reset(1);
        assert_eq!(compute_next_hop(&table.records, Some(1), now), Ok(1));
    }

    #[test]
    fn hop_reservation_rolls_back_without_clobbering_newer_delivery() {
        let now = Instant::now();
        let mut table = HopTable::default();

        // Reserve hop 1 on empty slot, then roll back -> removed.
        let r1 = table.reserve(10, 1, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(1));
        table.rollback(r1, now);
        assert!(!table.records.contains_key(&10));

        // Seed committed hop 2, reserve hop 3, roll back -> restored to hop 2.
        let r2 = table.reserve(10, 2, now);
        table.commit(r2, now);
        let r3 = table.reserve(10, 3, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(3));
        table.rollback(r3, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(2));

        // Newer delivery supersedes r4 -> rolling back r4 preserves r5.
        let r4 = table.reserve(10, 4, now);
        let r5 = table.reserve(10, 5, now);
        table.rollback(r4, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(5));
        table.commit(r5, now);

        // Two overlapping failed deliveries never resurrect the first failure.
        let a = table.reserve(10, 6, now);
        let b = table.reserve(10, 3, now);
        table.rollback(a, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(3));
        table.rollback(b, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(5));

        // If the earlier overlapping delivery commits and the newer fails, keep the committed one.
        let c = table.reserve(10, 6, now);
        let d = table.reserve(10, 4, now);
        table.commit(c, now);
        table.rollback(d, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(6));

        // If the newer overlapping delivery commits and the earlier fails, keep the newer one.
        let e = table.reserve(10, 2, now);
        let f = table.reserve(10, 3, now);
        table.commit(f, now);
        table.rollback(e, now);
        assert_eq!(HopTable::current_hop(&table.records, 10, now), Some(3));
    }

    #[test]
    fn spawn_send_error_preserves_busy_or_adopted_connections() {
        assert!(!should_disconnect_after_spawn_send_error(
            &AcpError::TurnInProgress,
            false
        ));
        assert!(!should_disconnect_after_spawn_send_error(
            &AcpError::TurnInProgress,
            true
        ));
        assert!(!should_disconnect_after_spawn_send_error(
            &AcpError::Protocol("boom".into()),
            true
        ));
        assert!(should_disconnect_after_spawn_send_error(
            &AcpError::Protocol("boom".into()),
            false
        ));
    }

    #[test]
    fn message_envelope_includes_prefix_and_reply_hint() {
        let env = format_message_envelope(Some(12), Some("antigravity"), Some("Main chat"), "hi");
        assert!(env.starts_with(SESSION_MESSAGE_HEADER_PREFIX));
        assert!(env.contains("12 (antigravity · Main chat)"));
        assert!(env.contains("hi"));
        assert!(env.contains("Reply to session #12 via send_session_message"));

        let anon = format_message_envelope(None, None, None, "hi");
        assert!(anon.starts_with(SESSION_MESSAGE_HEADER_PREFIX));
        assert!(anon.contains("unknown]"));
    }

    #[tokio::test]
    async fn disabled_and_not_found_and_empty_messages_are_refused() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = Arc::new(ConnectionManager::new());
        let config = SessionMessagingRuntimeConfig::new();
        let messaging = DbSessionMessaging::new(
            Arc::new(AppDatabase {
                conn: db.conn.clone(),
            }),
            manager,
            PathBuf::from("/tmp"),
            config.clone(),
        );

        let list_off = messaging
            .list_sessions("missing", ListSessionsQuery::default())
            .await;
        assert!(!list_off.ok);

        let send_off = messaging
            .send_message("missing", 1, "hi".into(), Default::default())
            .await;
        assert!(!send_off.ok);
        assert_eq!(send_off.error_code.as_deref(), Some("disabled"));

        config.set(SessionMessagingConfig { enabled: true }).await;

        let empty = messaging
            .send_message("missing", 1, "   ".into(), Default::default())
            .await;
        assert!(!empty.ok);
        assert_eq!(empty.error_code.as_deref(), Some("invalid_message"));

        let missing = messaging
            .send_message("missing", 999_999, "hi".into(), Default::default())
            .await;
        assert!(!missing.ok);
        assert_eq!(missing.error_code.as_deref(), Some("not_found"));
    }

    #[tokio::test]
    async fn live_running_session_refuses_option_overrides_without_consuming_hop() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let folder_id = crate::db::test_helpers::seed_folder(&db, "/tmp/session-msg-opt").await;
        let created = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("Running".into()),
            None,
        )
        .await
        .expect("create conversation");
        let target = conversation_service::get_by_id(&db.conn, created.id)
            .await
            .expect("get summary");
        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("live-run", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        let messaging = DbSessionMessaging::new(
            Arc::new(AppDatabase {
                conn: db.conn.clone(),
            }),
            manager,
            PathBuf::from("/tmp"),
            SessionMessagingRuntimeConfig::new(),
        );
        let manager = &messaging.manager;
        let unbound = messaging
            .deliver_to_live("live-run", &target, "hi".into(), 1, Default::default())
            .await;
        assert_eq!(unbound.error_code.as_deref(), Some("target_unavailable"));
        assert!(messaging.hops.lock().await.records.is_empty());
        {
            let state = manager.get_state("live-run").await.expect("state");
            // An unbound connection is not a valid cross-session target.
            assert!(!manager.matches_saved_session("live-run", &target).await);
            let mut live = state.write().await;
            live.conversation_id = Some(target.id);
            live.turn_in_flight = true;
        }
        let outcome = messaging
            .deliver_to_live(
                "live-run",
                &target,
                "hi".into(),
                1,
                codeg_protocol::acp::session_options::SessionOptionOverrides {
                    model: Some("gpt-5.4".into()),
                    ..Default::default()
                },
            )
            .await;
        assert!(!outcome.ok);
        assert_eq!(
            outcome.error_code.as_deref(),
            Some("cannot_change_options_while_running")
        );
        assert!(messaging.hops.lock().await.records.is_empty());
    }

    #[tokio::test]
    async fn find_live_target_connection_falls_back_to_external_id_and_skips_terminal() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let folder_id = crate::db::test_helpers::seed_folder(&db, "/tmp/session-msg-find").await;
        let created = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("Target".into()),
            None,
        )
        .await
        .expect("create conversation");
        let mut target = conversation_service::get_by_id(&db.conn, created.id)
            .await
            .expect("get summary");
        target.external_id = Some("ext-target-1".into());

        let manager = Arc::new(ConnectionManager::new());
        manager
            .insert_test_connection("live-ext", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        {
            let state = manager.get_state("live-ext").await.expect("state");
            state.write().await.external_id = Some("ext-target-1".into());
        }

        let messaging = DbSessionMessaging::new(
            Arc::new(AppDatabase {
                conn: db.conn.clone(),
            }),
            manager.clone(),
            PathBuf::from("/tmp"),
            SessionMessagingRuntimeConfig::new(),
        );

        assert_eq!(
            messaging.find_live_target_connection(&target).await.as_deref(),
            Some("live-ext")
        );

        assert!(manager.matches_saved_session("live-ext", &target).await);
        let mut another = target.clone();
        another.agent_instance = Some("codex@work".parse().unwrap());
        assert!(!manager.matches_saved_session("live-ext", &another).await);
        let live = manager.get_state("live-ext").await.unwrap();
        live.write().await.conversation_id = Some(target.id + 1);
        assert!(!manager.matches_saved_session("live-ext", &target).await);
        live.write().await.conversation_id = None;

        // Terminal statuses must be ignored so send_message wakes cleanly instead
        // of targeting a dying connection.
        for terminal in [ConnectionStatus::Disconnected, ConnectionStatus::Error] {
            {
                let state = manager.get_state("live-ext").await.expect("state");
                state.write().await.status = terminal;
            }
            assert_eq!(
                messaging.find_live_target_connection(&target).await,
                None
            );
        }
    }
}
