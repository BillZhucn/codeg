//! Per-conversation selector persistence (codeg#1179).
//!
//! Every conversation keeps its OWN model / options / mode on its row
//! (`conversation.selector_state`), written here from the connection's
//! authoritative `SessionState` — the one place that sees every change: the
//! user's picks from any client, agent-initiated mode switches, a fork's
//! re-application. On connect, a conversation with a stored selection
//! replays only that (`commands::acp::resolve_connect_selection`); the
//! client's new-conversation default never reaches it.
//!
//! Writes for a given conversation row are serialized under a per-row async
//! mutex (never holding the manager-wide `owners` map across `.await`), and
//! each write reads the state AT THAT MOMENT while checking a monotonic per-row
//! authority generation, so whichever writer runs last leaves the row on the
//! latest state without blocking unrelated rows or connect-time lookups. Only
//! one connection may write a row at a time (its WRITE AUTHORITY, recorded in
//! `owners`): taken when a connection binds to the row — `acp_connect` for an
//! existing conversation, `ConversationLinked` for a draft's new row — latest
//! binder wins, and released by the connection's driver once its loop has
//! ended, after the final flush.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use sea_orm::{DatabaseConnection, EntityTrait};
use tokio::sync::{Mutex, MutexGuard, RwLock};

use crate::acp::connection::hosted;
use crate::acp::error::AcpError;
use crate::acp::session_state::SessionState;
use crate::acp::types::AcpEvent;
use crate::db::entities::conversation;
use crate::db::error::DbError;
use crate::db::service::conversation_service;
use crate::models::{AgentType, ConversationSelection};
use crate::acp::emit::emit_with_state_gated;
use crate::web::event_bridge::EventEmitter;

/// Row id → id of the connection that may write that row's selection.
pub type SelectionOwners = HashMap<i32, String>;

#[derive(Default)]
pub struct SelectionPersister {
    /// Installed once at bootstrap (`lifecycle_subscriber_task`). Tests that
    /// never install it simply persist nothing.
    db: OnceLock<DatabaseConnection>,
    /// Write-authority map (`row_id -> conn_id`). Kept as a short-lived leaf
    /// lock (never held across SQLite writes or event emission) so connect-time
    /// lookups and unrelated conversations never stall behind a busy row.
    owners: Mutex<SelectionOwners>,
    /// Monotonic per-row authority generation bumped whenever a row's write
    /// authority changes (`bind`, `take_authority_on_link`, `finalize`).
    generations: std::sync::Mutex<HashMap<i32, u64>>,
    /// Per-row async mutex serializing SQLite writes for a single conversation
    /// row without blocking any other row or `self.owners`.
    row_locks: std::sync::Mutex<HashMap<i32, Arc<Mutex<()>>>>,
}

/// The mode a session currently runs with.
fn applied_mode(s: &SessionState) -> Option<String> {
    if let Some(hosted) = hosted::of(&s.connection_id) {
        return hosted.selection().in_force().mode_id;
    }
    s.modes
        .as_ref()
        .map(|m| m.current_mode_id.clone())
        .or_else(|| s.current_mode.clone())
}

/// Whether the session's options are its own by now, and not still being
/// established: a natively hosted session opens with them.
fn settled(s: &SessionState) -> bool {
    match hosted::of(&s.connection_id) {
        Some(hosted) => hosted.is_open(),
        None => s.selectors_ready && !s.selectors_settling,
    }
}

/// What the row stores for this state.
pub fn selection_snapshot(s: &SessionState) -> ConversationSelection {
    if let Some(hosted) = hosted::of(&s.connection_id) {
        return ConversationSelection {
            composer_mode_id: s.composer_mode_id.clone(),
            picked_mode: s.picked_mode.clone(),
            ..hosted.selection()
        };
    }
    ConversationSelection {
        mode_id: applied_mode(s),
        composer_mode_id: s.composer_mode_id.clone(),
        picked_mode: s.picked_mode.clone(),
        config_values: s
            .config_options
            .as_deref()
            .map(crate::acp::connection::current_config_option_values)
            .unwrap_or_default(),
        // ACP doesn't say who chose a value.
        unchosen: Default::default(),
    }
}

/// Whether the composer's pending pick has been reached by the agent and can
/// be cleared: only outside an establishment, so a fork's handshake default
/// that happens to equal the pick never clears it.
fn composer_pick_reached(s: &SessionState) -> bool {
    settled(s)
        && s.composer_mode_id.is_some()
        && s.composer_mode_id == applied_mode(s)
}

/// Save what a connection of `kind` runs with, if `row` names that agent. A
/// conversation on its way to another one keeps the selection it left with
/// until the move commits: it may have to go back to it.
async fn save(
    db: &DatabaseConnection,
    row: i32,
    kind: AgentType,
    selection: &ConversationSelection,
) -> Result<(), DbError> {
    let named = conversation::Entity::find_by_id(row).one(db).await?;
    if named.is_some_and(|named| named.agent_type == kind.as_wire()) {
        conversation_service::set_selector_state(db, row, selection).await?;
    }
    Ok(())
}

/// The mode the user picked in the conversation of `row`, if that names the
/// agent `kind`.
async fn picked_in(db: &DatabaseConnection, row: i32, kind: AgentType) -> Option<String> {
    let named = conversation::Entity::find_by_id(row).one(db).await.ok()??;
    let saved = ConversationSelection::parse(named.selector_state.as_deref())?;
    saved.picked_mode.filter(|_| named.agent_type == kind.as_wire())
}

impl SelectionPersister {
    pub fn install_db(&self, db: DatabaseConnection) {
        let _ = self.db.set(db);
    }

    /// The database [`Self::install_db`] installed, if bootstrap has run.
    pub fn db(&self) -> Option<&DatabaseConnection> {
        self.db.get()
    }

    /// Hold the persister mutex, e.g. while reading a row's selection at
    /// connect, so a reconnect never reads mid-write.
    pub async fn lock(&self) -> MutexGuard<'_, SelectionOwners> {
        self.owners.lock().await
    }

    /// Acquire the per-row write mutex for `row_id`. Callers that also acquire
    /// [`Self::lock`] MUST acquire `lock_row(row_id)` first (`row_lock -> owners`)
    /// so same-row readers/forks serialize behind an in-flight `persist` /
    /// `finalize` SQLite write without blocking unrelated rows.
    pub async fn lock_row(&self, row_id: i32) -> tokio::sync::OwnedMutexGuard<()> {
        self.row_lock(row_id).lock_owned().await
    }

    /// Whether `conn_id` currently holds the write authority for `row_id`.
    pub async fn owns(&self, row_id: i32, conn_id: &str) -> bool {
        self.owners
            .lock()
            .await
            .get(&row_id)
            .is_some_and(|owner| owner == conn_id)
    }

    fn row_lock(&self, row_id: i32) -> Arc<Mutex<()>> {
        let mut map = self
            .row_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            map.entry(row_id)
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    fn bump_generation(&self, row_id: i32) -> u64 {
        let mut gens = self
            .generations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = gens.entry(row_id).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    }

    fn current_generation(&self, row_id: i32) -> u64 {
        self.generations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&row_id)
            .copied()
            .unwrap_or(0)
    }

    fn try_prune_row_state(&self, row_id: i32, row_mutex: &Arc<Mutex<()>>) {
        let mut map = self
            .row_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // `map` holds 1 Arc and `row_mutex` in the caller holds 1 Arc: when
        // strong_count <= 2, no concurrent waiter is parked on this row's lock.
        let pruned = map
            .get(&row_id)
            .is_some_and(|stored| Arc::ptr_eq(stored, row_mutex) && Arc::strong_count(stored) <= 2);
        if pruned {
            map.remove(&row_id);
            drop(map);
            self.generations
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&row_id);
        }
    }

    /// Bind a connection to an existing conversation's row before its first
    /// prompt links it (`acp_connect`, chat-channel resume, task rerun): take
    /// the row's write authority (latest binder wins; idempotent for the
    /// current owner), restore the stored composer intent when this
    /// connection has none yet, then persist once as a catch-up — the
    /// connection's `SelectorsReady` may already have been processed, or a
    /// reused connection may emit no further selector event.
    ///
    /// Refused (`ConnectionNotFound`) once the connection's loop has ended.
    pub async fn bind(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        emitter: &EventEmitter,
        row_id: i32,
        stored_composer_mode_id: Option<String>,
    ) -> Result<(), AcpError> {
        let row_mutex = self.row_lock(row_id);
        let _row_guard = row_mutex.lock().await;
        let kind = state.read().await.agent_type;
        let picked = match self.db.get() {
            Some(db) => picked_in(db, row_id, kind).await,
            None => None,
        };
        {
            let mut s = state.write().await;
            if s.selection_finalized {
                return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
            }
            if s.picked_mode.is_none() {
                s.picked_mode = picked;
            }
            if s.conversation_id.is_none() {
                s.selection_conversation_id = Some(row_id);
            }
        }
        {
            let mut owners = self.owners.lock().await;
            owners.insert(row_id, conn_id.to_string());
            self.bump_generation(row_id);
        }
        if let Some(mode) = stored_composer_mode_id {
            // One-time initialization: never overwrites a pick made on this
            // connection (any surface), nor a pending one.
            emit_with_state_gated(
                state,
                emitter,
                AcpEvent::ComposerModeChanged {
                    mode_id: Some(mode),
                    explicit: false,
                },
                |s| {
                    !s.selection_finalized
                        && !s.composer_mode_touched
                        && s.composer_mode_id.is_none()
                },
            )
            .await;
        }
        if let Some(db) = self.db.get() {
            self.persist_with_row_guard(db, row_id, conn_id, state, Some(emitter))
                .await;
        }
        Ok(())
    }

    /// `ConversationLinked`: the connection now runs `row_id` (a draft's
    /// first prompt created it, or a resumed conversation's first prompt
    /// linked it). Takes the row's write authority unless the connection's
    /// loop has already ended. Called at the link itself, before the event
    /// is emitted.
    pub async fn take_authority_on_link(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        row_id: i32,
    ) {
        let row_mutex = self.row_lock(row_id);
        let _row_guard = row_mutex.lock().await;
        let (finalized, snapshot) = {
            let mut s = state.write().await;
            if !s.selection_finalized && s.conversation_id.is_none() {
                s.selection_conversation_id = Some(row_id);
            }
            let settled = settled(&s);
            (
                s.selection_finalized,
                settled.then(|| selection_snapshot(&s)),
            )
        };
        if !finalized {
            let mut owners = self.owners.lock().await;
            owners.insert(row_id, conn_id.to_string());
            self.bump_generation(row_id);
            return;
        }
        // The loop already ended (its final flush ran before this link, so it
        // had no row to write): record the selection the connection ended
        // with — but only into a row that has none yet and no live writer,
        // so it can never overwrite anyone's newer selection.
        {
            let owners = self.owners.lock().await;
            if owners.contains_key(&row_id) {
                return;
            }
        }
        if let (Some(db), Some(snapshot)) = (self.db.get(), snapshot) {
            if let Err(e) =
                conversation_service::set_selector_state_if_absent(db, row_id, &snapshot).await
            {
                tracing::warn!(target: "codeg_lib::acp::selection", "[selection] late link of conversation {row_id} failed: {e}");
            }
        }
    }

    /// Persist the connection's current selection to its row, if it has one,
    /// its selectors are settled, and it holds the row's write authority.
    /// With an emitter, first clears a composer pick the agent has reached
    /// (gated under the state lock, so a newer pick landing in between vetoes
    /// the clear instead of being erased).
    pub async fn persist(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        emitter: Option<&EventEmitter>,
    ) {
        let Some(db) = self.db.get() else {
            return;
        };
        let row = {
            let s = state.read().await;
            if !settled(&s) {
                return;
            }
            s.conversation_id.or(s.selection_conversation_id)
        };
        let Some(row) = row else {
            return;
        };
        if !self.owns(row, conn_id).await {
            return;
        }
        let row_mutex = self.row_lock(row);
        let _row_guard = row_mutex.lock().await;
        self.persist_with_row_guard(db, row, conn_id, state, emitter)
            .await;
    }

    async fn persist_with_row_guard(
        &self,
        db: &DatabaseConnection,
        row: i32,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        emitter: Option<&EventEmitter>,
    ) {
        let authority_gen = {
            let owners = self.owners.lock().await;
            if owners.get(&row).map(String::as_str) != Some(conn_id) {
                return;
            }
            self.current_generation(row)
        };
        let should_clear = {
            let s = state.read().await;
            if !settled(&s) {
                return;
            }
            if s.conversation_id.or(s.selection_conversation_id) != Some(row) {
                return;
            }
            composer_pick_reached(&s)
        };
        if should_clear {
            if let Some(emitter) = emitter {
                emit_with_state_gated(
                    state,
                    emitter,
                    AcpEvent::ComposerModeChanged {
                        mode_id: None,
                        explicit: false,
                    },
                    composer_pick_reached,
                )
                .await;
            }
        }
        {
            let owners = self.owners.lock().await;
            if owners.get(&row).map(String::as_str) != Some(conn_id)
                || self.current_generation(row) != authority_gen
            {
                return;
            }
        }
        // Fresh read AFTER the reconciliation, without holding `self.owners`.
        let (kind, snapshot) = {
            let s = state.read().await;
            if !settled(&s) {
                return;
            }
            if s.conversation_id.or(s.selection_conversation_id) != Some(row) {
                return;
            }
            (s.agent_type, selection_snapshot(&s))
        };
        if let Err(e) = save(db, row, kind, &snapshot).await {
            tracing::warn!(target: "codeg_lib::acp::selection", "[selection] persist conversation {row} failed: {e}");
        }
    }

    /// The driver's final flush, run once the connection's loop has ended
    /// (queued commands drained): close the admission barrier, flush with the
    /// state it now holds, and release the row's authority — only if this
    /// connection still owns it.
    pub async fn finalize(&self, conn_id: &str, state: &Arc<RwLock<SessionState>>) {
        let (row, kind, snapshot) = {
            let mut s = state.write().await;
            s.selection_finalized = true;
            let row = s.conversation_id.or(s.selection_conversation_id);
            (row, s.agent_type, settled(&s).then(|| selection_snapshot(&s)))
        };
        let Some(row) = row else {
            return;
        };
        let row_mutex = self.row_lock(row);
        {
            let _row_guard = row_mutex.lock().await;
            let authority_gen = {
                let owners = self.owners.lock().await;
                if owners.get(&row).map(String::as_str) != Some(conn_id) {
                    return;
                }
                self.current_generation(row)
            };
            if let (Some(db), Some(snapshot)) = (self.db.get(), snapshot) {
                if let Err(e) = save(db, row, kind, &snapshot).await {
                    tracing::warn!(target: "codeg_lib::acp::selection", "[selection] final flush of conversation {row} failed: {e}");
                }
            }
            let mut owners = self.owners.lock().await;
            if owners.get(&row).map(String::as_str) == Some(conn_id)
                && self.current_generation(row) == authority_gen
            {
                owners.remove(&row);
                self.bump_generation(row);
                self.try_prune_row_state(row, &row_mutex);
            }
        }
    }
}

/// Record the composer's pending mode pick on a connection (never sent to
/// the agent). `initial` = a draft's one-time hand-over of its pick at its
/// first send: applied only while no surface has picked on this connection
/// and nothing is pending. Returns whether it applied.
pub async fn set_composer_mode(
    conn_id: &str,
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    mode_id: Option<String>,
    initial: bool,
) -> Result<bool, AcpError> {
    if state.read().await.selection_finalized {
        return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
    }
    let mut finalized = false;
    let applied = emit_with_state_gated(
        state,
        emitter,
        AcpEvent::ComposerModeChanged {
            mode_id,
            explicit: !initial,
        },
        |s| {
            if s.selection_finalized {
                finalized = true;
                return false;
            }
            !initial || (!s.composer_mode_touched && s.composer_mode_id.is_none())
        },
    )
    .await;
    if finalized {
        return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{SessionModeInfo, SessionModeStateInfo};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use crate::models::AgentType;

    fn ready_state(conn: &str, mode: &str) -> Arc<RwLock<SessionState>> {
        let mut s = SessionState::new(conn.into(), AgentType::Codex, None, "w".into(), None);
        s.apply_event(&AcpEvent::SessionStarted {
            session_id: "S".into(),
        });
        s.apply_event(&AcpEvent::SessionModes {
            modes: SessionModeStateInfo {
                current_mode_id: mode.into(),
                available_modes: vec![
                    SessionModeInfo {
                        id: "a".into(),
                        name: "A".into(),
                        description: None,
                    },
                    SessionModeInfo {
                        id: "b".into(),
                        name: "B".into(),
                        description: None,
                    },
                ],
            },
        });
        s.apply_event(&AcpEvent::SelectorsReady);
        Arc::new(RwLock::new(s))
    }

    async fn row(db: &crate::db::AppDatabase) -> i32 {
        let folder = seed_folder(db, "/tmp/codeg-selection").await;
        conversation_service::create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("row")
            .id
    }

    fn emitter() -> EventEmitter {
        EventEmitter::Noop
    }

    #[tokio::test]
    async fn bind_persists_and_only_the_owner_writes() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());

        let a = ready_state("A", "a");
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));

        // A newer connection binds; the retiring one can no longer write.
        let b = ready_state("B", "b");
        p.bind("B", &b, &emitter(), id, None).await.unwrap();
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "a".into(),
        });
        p.persist("A", &a, None).await;
        p.finalize("A", &a).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
        assert!(p.owns(id, "B").await);
    }

    #[tokio::test]
    async fn nothing_is_written_while_selectors_settle() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        // A new establishment starts (resume / fork): its defaults are
        // transitional.
        a.write().await.apply_event(&AcpEvent::SessionStarted {
            session_id: "S2".into(),
        });
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "b".into(),
        });
        p.persist("A", &a, None).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));
        a.write().await.apply_event(&AcpEvent::SelectorsReady);
        p.persist("A", &a, None).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
    }

    #[tokio::test]
    async fn composer_pick_is_stored_apart_and_cleared_once_reached() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        let em = emitter();
        p.bind("A", &a, &em, id, None).await.unwrap();
        assert!(set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap());
        p.persist("A", &a, Some(&em)).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));
        assert_eq!(stored.composer_mode_id.as_deref(), Some("b"));

        // The tab's send applied it.
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "b".into(),
        });
        p.persist("A", &a, Some(&em)).await;
        assert_eq!(a.read().await.composer_mode_id, None);
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
        assert_eq!(stored.composer_mode_id, None);
    }

    #[tokio::test]
    async fn an_initial_hand_over_never_overwrites_an_explicit_pick() {
        let a = ready_state("A", "a");
        let em = emitter();
        assert!(set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap());
        // Cleared since — still touched.
        a.write().await.apply_event(&AcpEvent::ComposerModeChanged {
            mode_id: None,
            explicit: false,
        });
        assert!(!set_composer_mode("A", &a, &em, Some("a".into()), true)
            .await
            .unwrap());
        assert_eq!(a.read().await.composer_mode_id, None);
    }

    #[tokio::test]
    async fn after_finalization_picks_are_refused_and_the_flush_has_the_last_one() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        let em = emitter();
        p.bind("A", &a, &em, id, None).await.unwrap();
        set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap();
        p.finalize("A", &a).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.composer_mode_id.as_deref(), Some("b"));
        assert!(set_composer_mode("A", &a, &em, Some("a".into()), false)
            .await
            .is_err());
        assert!(p.bind("A", &a, &em, id, None).await.is_err());
        assert!(!p.owns(id, "A").await);
    }

    /// The conversation is on its way to the agent of "B", or has left that.
    #[tokio::test]
    async fn only_the_agent_the_row_names_writes_its_selection() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-selection-other-agent").await;
        let id = conversation_service::create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("row")
            .id;
        let left_with = ConversationSelection {
            mode_id: Some("plan".into()),
            picked_mode: Some("plan".into()),
            ..ConversationSelection::default()
        };
        conversation_service::set_selector_state(&db.conn, id, &left_with)
            .await
            .unwrap();
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let b = ready_state("B", "b");
        p.bind("B", &b, &emitter(), id, None).await.unwrap();
        assert_eq!(b.read().await.picked_mode, None, "picked for the other one");
        p.finalize("B", &b).await;
        let stored = conversation_service::get_selector_state(&db.conn, id).await;
        assert_eq!(stored.unwrap(), Some(left_with));
        assert!(!p.owns(id, "B").await);
    }

    /// What the user picked is known again once the conversation was closed and
    /// opened, and is told from what the agent is in by itself.
    #[tokio::test]
    async fn a_mode_the_user_picked_is_kept_as_that() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let saved = || async {
            let stored = conversation_service::get_selector_state(&db.conn, id).await;
            stored.unwrap().unwrap().picked_mode
        };

        let a = ready_state("A", "a");
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        assert_eq!(saved().await, None);
        a.write().await.picked_mode = Some("a".into());
        p.finalize("A", &a).await;
        assert_eq!(saved().await.as_deref(), Some("a"));

        let b = ready_state("B", "a");
        p.bind("B", &b, &emitter(), id, None).await.unwrap();
        assert_eq!(b.read().await.picked_mode.as_deref(), Some("a"));
        p.finalize("B", &b).await;
        assert_eq!(saved().await.as_deref(), Some("a"));

        // The newer pick is the one that counts.
        let c = ready_state("C", "b");
        c.write().await.picked_mode = Some("b".into());
        p.bind("C", &c, &emitter(), id, None).await.unwrap();
        assert_eq!(saved().await.as_deref(), Some("b"));
    }

    #[tokio::test]
    async fn blocked_row_write_never_stalls_global_owners_lock_or_other_rows() {
        use std::time::Duration;

        let db = fresh_in_memory_db().await;
        let id1 = row(&db).await;
        let id2 = row(&db).await;
        let p = Arc::new(SelectionPersister::default());
        p.install_db(db.conn.clone());

        let a = ready_state("A", "a");
        let em = emitter();
        p.bind("A", &a, &em, id1, None).await.unwrap();

        // Hold row 1's per-row write mutex to simulate an in-flight SQLite
        // write on `id1`, then park a real `persist("A")` call behind it.
        let row1_mutex = p.row_lock(id1);
        let hold_row1 = row1_mutex.lock().await;
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "b".into(),
        });
        let p_for_a = Arc::clone(&p);
        let a_for_task = Arc::clone(&a);
        let persist_a = tokio::spawn(async move {
            p_for_a.persist("A", &a_for_task, None).await;
        });
        tokio::task::yield_now().await;

        // While row 1's write is parked:
        // 1. `p.lock()` (used by connect-time `resolve_connect_selection` and
        //    fork) MUST remain uncontended.
        // 2. Another conversation `id2` MUST be able to `bind`, `persist`, and
        //    `finalize` immediately without waiting on row 1.
        let b = ready_state("B", "b");
        tokio::time::timeout(Duration::from_millis(500), async {
            let guard = p.lock().await;
            assert_eq!(guard.get(&id1).map(String::as_str), Some("A"));
            drop(guard);

            p.bind("B", &b, &em, id2, None).await.unwrap();
            p.persist("B", &b, Some(&em)).await;
            p.finalize("B", &b).await;
        })
        .await
        .expect("other rows and p.lock() must not block on row 1's write");

        let stored2 = conversation_service::get_selector_state(&db.conn, id2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored2.mode_id.as_deref(), Some("b"));
        assert!(!p.owns(id2, "B").await);

        // Release row 1's hold and confirm A's parked write completes and
        // finalization prunes idle per-row lock entries.
        drop(hold_row1);
        drop(row1_mutex);
        persist_a.await.unwrap();
        let stored1 = conversation_service::get_selector_state(&db.conn, id1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored1.mode_id.as_deref(), Some("b"));

        p.finalize("A", &a).await;
        assert!(!p.owns(id1, "A").await);
        assert!(
            p.row_locks.lock().unwrap().is_empty(),
            "finalized rows without waiters must prune their row_locks entry"
        );
        assert!(
            p.generations.lock().unwrap().is_empty(),
            "finalized rows without waiters must prune their generations entry"
        );
    }

    #[tokio::test]
    async fn take_authority_on_link_handles_live_and_already_finalized_connections() {
        let db = fresh_in_memory_db().await;
        let id_live = row(&db).await;
        let id_late = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());

        // Live link before `ConversationLinked` applies to SessionState:
        // `take_authority_on_link` records the row so `persist` and `finalize`
        // flush and release cleanly.
        let a = ready_state("A", "b");
        p.take_authority_on_link("A", &a, id_live).await;
        assert!(p.owns(id_live, "A").await);
        p.persist("A", &a, None).await;
        p.finalize("A", &a).await;
        assert!(!p.owns(id_live, "A").await);
        let stored_live = conversation_service::get_selector_state(&db.conn, id_live)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored_live.mode_id.as_deref(), Some("b"));

        // Late link after the connection's loop already finalized writes once
        // into an unowned empty row without retaining authority.
        let late = ready_state("LATE", "a");
        p.finalize("LATE", &late).await;
        p.take_authority_on_link("LATE", &late, id_late).await;
        assert!(!p.owns(id_late, "LATE").await);
        let stored_late = conversation_service::get_selector_state(&db.conn, id_late)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored_late.mode_id.as_deref(), Some("a"));
    }
}
