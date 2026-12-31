//! Lossless edits are a choice at the normal prompt gate. The same connection
//! owns the source and the result. We never ask the driver to restore files
//! after applying a previewed worktree checkpoint here.
use super::*;
use crate::acp::rewind::RewindTarget;
use crate::driver::shell::{ConnectionShell, SessionTarget};
use crate::driver::turn::SessionEnd;
use codeg_protocol::agent::{CancelCause, ItemBody};

fn unavailable() -> AcpError {
    AcpError::RewindRefused(crate::acp::rewind::REASON_UNAVAILABLE.into())
}

/// Zero is ambiguous on a connection opened from saved history. A parser
/// fallback checks whether turn zero already has a saved baseline.
pub(super) fn loaded_user_count(conn_id: &str) -> Option<usize> {
    let shell = crate::driver::shell::shell_of(conn_id)?;
    if shell.lacks_history() {
        return None;
    }
    let count = shell.read_transcript(|transcript| {
        transcript.items().filter(|item| {
            item.parent_id.is_none() && matches!(item.body, ItemBody::UserMessage { .. })
        }).count()
    });
    (count > 0).then_some(count)
}

/// Count only top-level user messages. The preceding turn, not the edited
/// turn, is the last turn retained by a point fork.
fn edit_point(
    shell: &ConnectionShell, id: &ItemId, text: &str,
) -> Result<(usize, Option<TurnId>), AcpError> {
    if shell.lacks_history() {
        return Err(unavailable());
    }
    shell.rewind_cursor(id, text)?;
    shell.read_transcript(|transcript| {
        let mut users = 0;
        let mut previous = None;
        for item in transcript.items().filter(|i| i.parent_id.is_none()) {
            if &item.id == id {
                if !matches!(item.body, ItemBody::UserMessage { .. }) {
                    return Err(unavailable());
                }
                if users > 0 && (previous.is_none() || previous == item.turn_id) {
                    return Err(unavailable());
                }
                return Ok((users, previous));
            }
            if matches!(item.body, ItemBody::UserMessage { .. }) {
                users += 1;
            }
            if let Some(turn) = &item.turn_id {
                previous = Some(turn.clone());
            }
        }
        Err(unavailable())
    })
}

/// Open an existing branch, or start one at the first message. The manager
/// already holds prompt_lock, so use the shell directly (SessionHost::release
/// takes that same lock for account switches). Never silently accept a CLI's
/// fallback to a new session when it failed to resume the requested branch.
async fn swap_branch(
    shell: &ConnectionShell, destination: Option<&str>,
) -> Result<String, AcpError> {
    let released = shell
        .release_session(SessionEnd::Closed { failure: None }, CancelCause::Moved)
        .await
        .map_err(|e| AcpError::protocol(e.to_string()))?;
    let previous = released.previous.ok_or_else(unavailable)?;
    let mut next = previous.clone();
    next.session = match destination {
        Some(session_id) => SessionTarget::Resume { session_id: session_id.to_owned(), store: None },
        None => SessionTarget::New,
    };
    match shell.open_session(next).await {
        Ok(opened) if !opened.session_id.is_empty()
            && destination.is_none_or(|id| id == opened.session_id) =>
        {
            Ok(opened.session_id)
        }
        Ok(_) => Err(unavailable()),
        Err(error) => {
            let _ = shell.open_session(previous).await;
            Err(AcpError::protocol(error.to_string()))
        }
    }
}

/// A conversation returning to an earlier agent points into its older
/// session, not to its beginning. Resolve the same boundary in the new copy
/// before opening a database transaction. A missing or ambiguous boundary
/// aborts the edit, exactly like a normal fork.
struct BranchStart {
    movement: i32,
    before: String,
    after: String,
}

impl BranchStart {
    async fn for_session(
        came_back: Option<&CameBack>, session_id: &str,
    ) -> Result<Option<Self>, AcpError> {
        let Some(came_back) = came_back else {
            return Ok(None);
        };
        Ok(Some(Self {
            movement: came_back.row_id(),
            before: came_back.start.to_string(),
            after: came_back.start_in(session_id).await?,
        }))
    }

    async fn rebind(
        self, txn: &sea_orm::DatabaseTransaction, conversation_id: i32,
    ) -> Result<(), sea_orm::DbErr> {
        use crate::db::entities::conversation_instance_move::{self, Column, MoveStatus};
        use sea_orm::{ColumnTrait, QueryFilter};
        let changed = conversation_instance_move::Entity::update_many()
            .set(conversation_instance_move::ActiveModel {
                to_start: Set(Some(self.after)),
                ..Default::default()
            })
            .filter(Column::ConversationId.eq(conversation_id))
            .filter(Column::Id.eq(self.movement))
            .filter(Column::Status.eq(MoveStatus::Committed))
            .filter(Column::ToStart.eq(self.before))
            .exec(txn).await?;
        if changed.rows_affected != 1 {
            return Err(sea_orm::DbErr::Custom("Conversation moved while branching".into()));
        }
        Ok(())
    }
}

impl ConnectionManager {
    /// Validate the exact item the UI previewed again at edit time.
    #[codeg_macros::boxed_async]
    pub async fn edit_user_index(
        &self, conn_id: &str, item_id: &str, text: &str,
    ) -> Result<usize, AcpError> {
        let shell = crate::driver::shell::shell_of(conn_id).ok_or(AcpError::ProcessExited)?;
        edit_point(&shell, &ItemId::new(item_id), text).map(|point| point.0)
    }

    pub(super) async fn restore_for_edit(
        &self, db: &AppDatabase, conn_id: &str, conversation_id: i32,
        target: &RewindTarget, user_index: usize, current: &str,
    ) -> Result<crate::worktree_checkpoint::AppliedCheckpointRestore, AcpError> {
        let context = self.resolve_conversation_worktree_context(
            &db.conn, Some(conn_id), conversation_id, None,
        ).await;
        let path = match context {
            Some((_, _, true)) => return Err(AcpError::RewindRefused("worktree_shared".into())),
            Some((_, path, false)) => path,
            None => return Err(AcpError::RewindRefused("checkpoint_unavailable".into())),
        };
        let prepared = crate::worktree_checkpoint::prepare_checkpoint_restore(
            &db.conn, conversation_id, Some(current), user_index, &path,
        ).await.map_err(AcpError::RewindRefused)?;
        apply_previewed_restore(prepared, target.preview_token.as_deref()).await
    }

    /// The caller owns prompt_lock, and rechecks extension admission before
    /// invoking this. An unsuccessful operation keeps the old row and rolls
    /// back the exact file restore, never overwriting subsequent user edits.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn branch_locked(
        &self, db: &AppDatabase, conn_id: &str, conversation_id: i32,
        target: &RewindTarget, edited: &[PromptInputBlock], hold_token: &str,
        admission: Option<&PromptAdmission>, extensions: crate::acp::ext_launch::LaunchExtensions,
    ) -> Result<Option<crate::acp::rewind::RewindOutcome>, AcpError> {
        let (state, emitter, instance, cmd_tx) = {
            let connections = self.connections.lock().await;
            let c = connections.get(conn_id).ok_or(AcpError::ProcessExited)?;
            (c.state.clone(), c.emitter.clone(), c.instance().clone(), c.cmd_tx.clone())
        };
        not_while_moving(conn_id)?;
        let (current, version, inherited) = {
            let s = state.read().await;
            if s.known_conversation_id().is_some_and(|id| id != conversation_id)
                || !s.branch_edit_supported || session_capabilities(&s).fork != ForkSupport::Checkpoint
            {
                return Err(unavailable());
            }
            (
                s.external_id.clone().ok_or_else(unavailable)?,
                s.agent_info.as_ref().map(|(_, v)| v.clone()),
                crate::acp::selection::selection_snapshot(&s).to_json(),
            )
        };
        let item = ItemId::new(target.item_id.as_str());
        let shell = crate::driver::shell::shell_of(conn_id).ok_or(AcpError::ProcessExited)?;
        if !in_current_segment(&db.conn, conversation_id, &instance, &item).await
            || shell.would_forget(&item, false)
        {
            return Err(unavailable());
        }
        let (index, previous) = edit_point(&shell, &item, &target.text)?;
        let kind = instance.kind();
        let point = if index == 0 {
            None
        } else if hosted::of(conn_id).is_some() {
            let previous = previous.ok_or_else(unavailable)?;
            let last = shell.last_item_of(&previous).ok_or_else(unavailable)?;
            if !in_current_segment(&db.conn, conversation_id, &instance, &last).await {
                return Err(unavailable());
            }
            Some(crate::acp::fork::ForkPoint {
                message_id: previous.to_string(), message_fingerprint: None,
                message_occurrence: None,
            })
        } else {
            let (detail, _) = crate::commands::conversation_ops::get_current_session_conversation_core(
                &db.conn, conversation_id,
            ).await.map_err(|e| AcpError::protocol(e.to_string()))?;
            let place = shell.message_place(&item).ok_or_else(unavailable)?;
            if place.in_doubt(&detail.turns) {
                return Err(unavailable());
            }
            let reply = crate::acp::rewind::reply_before(&detail.turns, Some(&place))
                .ok_or_else(unavailable)?;
            let point = crate::acp::fork::resolve_fork_point(&detail.turns, reply, kind)
                .ok_or_else(unavailable)?;
            crate::acp::fork::check_fork_point_support(kind, version.as_deref(), Some(&point))?;
            Some(point)
        };
        let row = conversation_service::get_by_id(&db.conn, conversation_id).await
            .map_err(|e| AcpError::protocol(e.to_string()))?;
        if row.external_id.as_deref() != Some(current.as_str())
            || row.agent_type != kind
            || row.agent_instance.unwrap_or_else(|| AgentInstanceId::default_for(kind)) != instance
        {
            return Err(unavailable());
        }
        let came_back = CameBack::of(&db.conn, conversation_id).await?;
        let launch = crate::acp::ext_launch::commit_fork(extensions)?;
        let applied = if target.restore_files {
            Some(self.restore_for_edit(db, conn_id, conversation_id, target, index, &current).await?)
        } else {
            None
        };
        let stopped = {
            let mut s = state.write().await;
            if admission.is_some_and(|a| prompt_admission::stopped_since_admitted(a, &s))
                || hosted::turn_in_flight(&s) || s.external_id.as_ref() != Some(&current)
            {
                true
            } else {
                s.rewind_hold = Some(crate::acp::rewind::RewindHold::new(hold_token.into()));
                s.fork_writes_session = true;
                false
            }
        };
        if stopped {
            if let Some(applied) = &applied {
                rollback_edit_restore(applied).await?;
            }
            return Ok(None);
        }

        let mut switched = None;
        let result: Result<String, AcpError> = async {
            let (new_sid, selection) = if let Some(fork_point) = point {
                let (reply, outcome) = tokio::sync::oneshot::channel();
                cmd_tx.send(ConnectionCommand::Fork {
                    fork_point: Some(fork_point),
                    extensions: launch,
                    reply,
                }).await.map_err(|_| AcpError::ProcessExited)?;
                let result = outcome.await.map_err(|_| AcpError::ProcessExited)?
                    .map_err(|e| if crate::acp::edit_branch::is_subagent_fork_refusal(&e) {
                        AcpError::RewindRefused("subagent_fork_unsupported".into())
                    } else { e })?;
                switched = Some(result.forked_session_id.clone());
                if result.original_session_id != current || result.forked_session_id == current {
                    return Err(unavailable());
                }
                // ACP sends the protocol reply before it actually resumes the
                // newly forked child. Don't commit the row for a failed resume.
                if hosted::of(conn_id).is_none() {
                    tokio::time::timeout(Duration::from_secs(SPAWN_HANDSHAKE_TIMEOUT_SECS), async {
                        loop {
                            {
                                let s = state.read().await;
                                if s.external_id.as_deref() == Some(result.forked_session_id.as_str()) {
                                    return Ok(());
                                }
                                if matches!(s.status, ConnectionStatus::Error | ConnectionStatus::Disconnected) {
                                    return Err(AcpError::ProcessExited);
                                }
                            }
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }).await.map_err(|_| AcpError::ProcessExited)??;
                }
                (result.forked_session_id, result.inherited_selection.to_json())
            } else {
                let fresh = match swap_branch(&shell, None).await {
                    Ok(session) => session,
                    Err(e) => {
                        let _ = self.disconnect(conn_id).await;
                        return Err(e);
                    }
                };
                switched = Some(fresh.clone());
                if fresh == current {
                    return Err(unavailable());
                }
                (fresh, inherited)
            };
            let begins = BranchStart::for_session(came_back.as_ref(), &new_sid).await?;
            let row_guard = self.selection.lock_row(conversation_id).await;
            let owns = self.selection.owns(conversation_id, conn_id).await;
            let original = conversation_branch_service::make_preview(&target.text);
            let updated = user_prompt_text_preview(edited)
                .as_deref().and_then(conversation_branch_service::make_preview);
            Self::persist_branch_edit_outcome(
                &db.conn, conversation_id, &current, &new_sid, index,
                original, updated, Some(selection), owns, begins,
            ).await?;
            drop(row_guard);
            Ok(new_sid)
        }.await;
        let new_sid = match result {
            Ok(id) => id,
            Err(error) => {
                if let Some(id) = switched {
                    self.give_up_fork(conn_id, &id);
                    let _ = self.disconnect(conn_id).await;
                }
                {
                    let mut s = state.write().await;
                    s.fork_writes_session = false;
                    s.rewind_hold = None;
                }
                if let Some(applied) = &applied {
                    rollback_edit_restore(applied).await?;
                }
                return Err(error);
            }
        };
        let mirror = {
            let mut s = state.write().await;
            s.external_id = Some(new_sid.clone());
            s.fork_writes_session = false;
            s.mirror.clone()
        };
        read_again(conn_id, mirror.as_deref(), conversation_id, new_sid.clone()).await;
        crate::commands::conversation_ops::emit_conversation_upsert(
            &emitter, &db.conn, conversation_id,
        ).await;
        if let Some(applied) = applied {
            if let Err(error) = crate::worktree_checkpoint::record_restored_checkpoint_baseline(
                &db.conn, &applied.prepared, Some(&new_sid),
            ).await {
                tracing::warn!(target: "codeg_lib::acp::manager", conversation_id, %error,
                    "failed to record the restored branch baseline");
            }
        } else {
            self.capture_edit_baseline(db, conn_id, conversation_id, index, &new_sid).await;
        }
        Ok(Some(crate::acp::rewind::RewindOutcome::done()))
    }

    pub(super) async fn capture_edit_baseline(
        &self, db: &AppDatabase, conn_id: &str, conversation_id: i32,
        index: usize, session: &str,
    ) {
        if let Some((_, path, false)) = self.resolve_conversation_worktree_context(
            &db.conn, Some(conn_id), conversation_id, None,
        ).await {
            if let Err(error) = crate::worktree_checkpoint::capture_pre_turn_checkpoint(
                &db.conn, conversation_id, Some(session), index, &path,
            ).await {
                tracing::warn!(target: "codeg_lib::acp::manager", conversation_id, %error,
                    "could not capture the edit's baseline");
            }
        }
    }

    /// Switch within the same saved conversation. Never mutate the live
    /// session's files when navigating between alternative histories.
    #[codeg_macros::boxed_async]
    pub async fn switch_conversation_branch(
        &self, db: &AppDatabase, conversation_id: i32, branch_id: &str,
        connection_id: Option<&str>,
    ) -> Result<conversation_branch_service::ConversationBranchState, AcpError> {
        let manager = self.clone_ref();
        let db = AppDatabase { conn: db.conn.clone() };
        let branch = branch_id.to_string();
        let connection = connection_id.map(str::to_owned);
        tokio::spawn(async move {
            manager.switch_branch_inner(&db, conversation_id, &branch, connection).await
        }).await.map_err(|e| AcpError::protocol(e.to_string()))?
    }

    async fn switch_branch_inner(
        &self, db: &AppDatabase, conversation_id: i32, branch_id: &str,
        connection_id: Option<String>,
    ) -> Result<conversation_branch_service::ConversationBranchState, AcpError> {
        let live = match connection_id {
            Some(id) if self.get_state(&id).await.is_some() => Some(id),
            _ => self.find_connection_by_conversation_id(conversation_id).await,
        };
        let _guard = if let Some(id) = live.as_deref() {
            Some(self.clone_prompt_lock(id).await?.lock_owned().await)
        } else {
            None
        };
        let row = conversation_service::get_by_id(&db.conn, conversation_id).await
            .map_err(|e| AcpError::protocol(e.to_string()))?;
        let current = row.external_id.ok_or_else(unavailable)?;
        let mut tree = conversation_branch_service::load_tree(&db.conn, conversation_id).await
            .map_err(|e| AcpError::protocol(e.to_string()))?.ok_or_else(unavailable)?;
        if tree.agent_type != row.agent_type.as_wire()
            || !conversation_branch_service::reconcile_active_for_external_id(&mut tree, &current)
        {
            return Err(unavailable());
        }
        // Never resume this side of a branch with another account's home.
        if let Some(id) = live.as_deref() {
            let on = self.source_of(id).await.ok_or(AcpError::ProcessExited)?;
            let expected = row.agent_instance.clone().unwrap_or_else(||
                AgentInstanceId::default_for(row.agent_type));
            if on != expected {
                return Err(unavailable());
            }
        }
        let target = tree.nodes.iter().find(|node| node.id == branch_id)
            .map(|node| node.external_id.clone()).ok_or_else(unavailable)?;
        if target == current {
            return self.get_conversation_branches(db, conversation_id).await;
        }
        let came_back = CameBack::of(&db.conn, conversation_id).await?;
        let begins = BranchStart::for_session(came_back.as_ref(), &target).await?;
        if let Some(id) = live.as_deref() {
            not_while_moving(id)?;
            let (state, emitter) = self.get_state_and_emitter(id).await.ok_or(AcpError::ProcessExited)?;
            let shell = crate::driver::shell::shell_of(id).ok_or(AcpError::ProcessExited)?;
            {
                let mut s = state.write().await;
                if s.known_conversation_id() != Some(conversation_id)
                    || s.external_id.as_ref() != Some(&current)
                    || s.agent_type != row.agent_type
                {
                    return Err(unavailable());
                }
                if hosted::turn_in_flight(&s)
                    || crate::acp::rewind::hold_blocks(s.rewind_hold.as_ref(), None)
                    || teardown_blocker(&s, chrono::Utc::now(), |_| true).is_some()
                {
                    return Err(AcpError::TurnInProgress);
                }
                s.fork_writes_session = true;
            }
            let result = async {
                swap_branch(&shell, Some(&target)).await?;
                let _row = self.selection.lock_row(conversation_id).await;
                Self::persist_branch_switch(&db.conn, conversation_id, branch_id, &current, begins).await
            }.await;
            if let Err(error) = result {
                self.give_up_fork(id, &target);
                let _ = self.disconnect(id).await;
                return Err(error);
            }
            let mirror = {
                let mut s = state.write().await;
                s.external_id = Some(target.clone());
                s.fork_writes_session = false;
                s.mirror.clone()
            };
            read_again(id, mirror.as_deref(), conversation_id, target).await;
            crate::commands::conversation_ops::emit_conversation_upsert(
                &emitter, &db.conn, conversation_id,
            ).await;
        } else {
            let _row = self.selection.lock_row(conversation_id).await;
            Self::persist_branch_switch(&db.conn, conversation_id, branch_id, &current, begins).await?;
        }
        self.get_conversation_branches(db, conversation_id).await
    }

    /// Persist a branching message edit inside one write-first transaction:
    /// re-point `conversation.external_id` to `new_external_id` (without touching
    /// `title` or `title_locked`) and record the branch node in `app_metadata`.
    #[allow(clippy::too_many_arguments)]
    async fn persist_branch_edit_outcome(
        db_conn: &DatabaseConnection,
        conversation_id: i32,
        current_external_id: &str,
        new_external_id: &str,
        fork_user_index: usize,
        original_preview: Option<String>,
        edited_preview: Option<String>,
        inherited_selection: Option<String>,
        write_current: bool,
        begins: Option<BranchStart>,
    ) -> Result<(), AcpError> {
        use sea_orm::sea_query::Expr;
        use sea_orm::{ColumnTrait, QueryFilter};

        let current_external_id = current_external_id.to_string();
        let new_external_id = new_external_id.to_string();

        db_conn
            .transaction::<_, (), sea_orm::DbErr>(|txn| {
                Box::pin(async move {
                    let now = chrono::Utc::now();
                    let claimed = conversation::Entity::update_many()
                        .col_expr(conversation::Column::UpdatedAt, Expr::value(now))
                        .filter(conversation::Column::Id.eq(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .exec(txn)
                        .await?;
                    if claimed.rows_affected == 0 {
                        return Err(sea_orm::DbErr::Custom(format!(
                            "conversation {conversation_id} not found or already deleted"
                        )));
                    }

                    let current = conversation::Entity::find_by_id(conversation_id)
                        .one(txn)
                        .await?
                        .ok_or_else(|| {
                            sea_orm::DbErr::Custom(format!(
                                "conversation {conversation_id} not found"
                            ))
                        })?;

                    if current.external_id.as_ref() != Some(&current_external_id) {
                        return Err(sea_orm::DbErr::Custom("Conversation changed while branching".into()));
                    }
                    let existing_tree =
                        conversation_branch_service::load_tree(txn, conversation_id)
                            .await
                            .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;
                    let next_tree = conversation_branch_service::record_edit_branch(
                        existing_tree,
                        &current.agent_type,
                        &current_external_id,
                        &new_external_id,
                        fork_user_index,
                        original_preview,
                        edited_preview,
                        now,
                    );
                    conversation_branch_service::save_tree(txn, conversation_id, &next_tree)
                        .await
                        .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;

                    let ext_changed =
                        current.external_id.as_deref() != Some(new_external_id.as_str());
                    let mut active: conversation::ActiveModel = current.into();
                    active.external_id = Set(Some(new_external_id));
                    active.updated_at = Set(now);
                    if write_current && inherited_selection.is_some() {
                        active.selector_state = Set(inherited_selection);
                    }
                    active.update(txn).await?;
                    if let Some(start) = begins {
                        start.rebind(txn, conversation_id).await?;
                    }
                    if ext_changed {
                        token_usage_service::clear_checkpoint_for_rebind(txn, conversation_id)
                            .await
                            .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;
                    }
                    Ok(())
                })
            })
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))
    }

    /// Return the conversation's `< 1 / 2 >` branch state, enriching switcher
    /// coordinates with rendered `turn_id` and `agent_message_id` when branches exist.
    #[codeg_macros::boxed_async]
    pub async fn get_conversation_branches(
        &self,
        db: &AppDatabase,
        conversation_id: i32,
    ) -> Result<conversation_branch_service::ConversationBranchState, AcpError> {
        let Some(mut tree) = conversation_branch_service::load_tree(&db.conn, conversation_id)
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))?
        else {
            return Ok(conversation_branch_service::ConversationBranchState::default());
        };

        let conv = conversation_service::get_by_id(&db.conn, conversation_id)
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))?;
        let Some(ext_id) = conv.external_id.as_deref() else {
            return Ok(conversation_branch_service::ConversationBranchState::default());
        };
        if !conversation_branch_service::reconcile_active_for_external_id(&mut tree, ext_id) {
            return Ok(conversation_branch_service::ConversationBranchState::default());
        }

        let mut switchers = conversation_branch_service::compute_switchers(&tree);
        // The live client names items, not parser turns. If its transcript
        // is already in memory, reuse it instead of parsing the history again.
        let mut live = false;
        if !switchers.is_empty() {
            if let Some(id) = self.find_connection_by_conversation_id(conversation_id).await {
                if let Some(shell) = crate::driver::shell::shell_of(&id) {
                    live = shell.read_transcript(|transcript| {
                        let users: Vec<_> = transcript.items()
                            .filter(|item| item.parent_id.is_none()
                                && matches!(item.body, ItemBody::UserMessage { .. }))
                            .collect();
                        for switcher in &mut switchers {
                            if let Some(item) = users.get(switcher.fork_user_index) {
                                switcher.turn_id = Some(item.id.to_string());
                            }
                        }
                        !users.is_empty()
                    });
                }
            }
        }
        if !live && !switchers.is_empty() {
            if let Ok((detail, _)) =
                crate::commands::conversation_ops::get_folder_conversation_core(
                    &db.conn,
                    conversation_id,
                )
                .await
            {
                let user_turns: Vec<&crate::models::message::MessageTurn> = detail
                    .turns
                    .iter()
                    .filter(|t| matches!(t.role, crate::models::message::TurnRole::User))
                    .collect();
                for switcher in &mut switchers {
                    if let Some(turn) = user_turns.get(switcher.fork_user_index) {
                        switcher.turn_id = Some(turn.id.clone());
                        switcher.agent_message_id = turn.agent_message_id.clone();
                    }
                }
            }
        }

        Ok(conversation_branch_service::ConversationBranchState {
            active_branch_id: Some(tree.active_branch_id),
            active_external_id: Some(ext_id.to_string()),
            switchers,
        })
    }

    async fn persist_branch_switch(
        db_conn: &DatabaseConnection,
        conversation_id: i32,
        target_branch_id: &str,
        expected_session: &str,
        begins: Option<BranchStart>,
    ) -> Result<(), AcpError> {
        use sea_orm::sea_query::Expr;
        use sea_orm::{ColumnTrait, QueryFilter};

        let target_branch_id = target_branch_id.to_string();
        let expected_session = expected_session.to_owned();
        db_conn
            .transaction::<_, (), sea_orm::DbErr>(|txn| {
                Box::pin(async move {
                    let now = chrono::Utc::now();
                    let claimed = conversation::Entity::update_many()
                        .col_expr(
                            conversation::Column::UpdatedAt,
                            Expr::col(conversation::Column::UpdatedAt),
                        )
                        .filter(conversation::Column::Id.eq(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .exec(txn)
                        .await?;
                    if claimed.rows_affected == 0 {
                        return Err(sea_orm::DbErr::Custom(format!(
                            "conversation {conversation_id} not found or already deleted"
                        )));
                    }

                    let current = conversation::Entity::find_by_id(conversation_id)
                        .one(txn)
                        .await?
                        .ok_or_else(|| {
                            sea_orm::DbErr::Custom(format!(
                                "conversation {conversation_id} not found"
                            ))
                        })?;

                    if current.external_id.as_ref() != Some(&expected_session) {
                        return Err(sea_orm::DbErr::Custom("Conversation changed while switching branches".into()));
                    }
                    let mut tree = conversation_branch_service::load_tree(txn, conversation_id)
                        .await
                        .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?
                        .ok_or_else(|| {
                            sea_orm::DbErr::Custom(
                                "No branch history exists for this conversation".to_string(),
                            )
                        })?;

                    let target_ext = conversation_branch_service::activate_branch(
                        &mut tree,
                        &target_branch_id,
                        now,
                    )
                    .ok_or_else(|| {
                        sea_orm::DbErr::Custom(format!("Branch {target_branch_id} not found"))
                    })?;

                    let ext_changed = current.external_id.as_deref() != Some(target_ext.as_str());
                    if ext_changed {
                        let holder = conversation::Entity::find()
                            .filter(conversation_service::holds_session_on(
                                &target_ext, &current.agent_type, current.agent_instance.as_deref(),
                            ))
                            .filter(conversation::Column::Id.ne(conversation_id))
                            .one(txn)
                            .await?;
                        if let Some(holder) = holder {
                            return Err(sea_orm::DbErr::Custom(format!(
                                "branch session {target_ext} is already bound to conversation {}",
                                holder.id
                            )));
                        }
                    }

                    conversation_branch_service::save_tree(txn, conversation_id, &tree)
                        .await
                        .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;

                    let mut active: conversation::ActiveModel = current.into();
                    active.external_id = Set(Some(target_ext));
                    active.update(txn).await?;
                    if let Some(start) = begins {
                        start.rebind(txn, conversation_id).await?;
                    }
                    if ext_changed {
                        token_usage_service::clear_checkpoint_for_rebind(txn, conversation_id)
                            .await
                            .map_err(|e| sea_orm::DbErr::Custom(e.to_string()))?;
                    }
                    Ok(())
                })
            })
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};

    #[tokio::test]
    async fn branch_and_switch_are_guarded_by_the_session_that_was_previewed() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/branch-preview").await;
        let kind = AgentType::Codex;
        let row = conversation_service::create(
            &db.conn, folder, kind, Some("kept".to_owned()), None,
        ).await.unwrap();
        let id = row.id;
        conversation_service::bind_external_id(&db.conn, id, "parent", &[]).await.unwrap();
        let manager = ConnectionManager::new();

        ConnectionManager::persist_branch_edit_outcome(
            &db.conn, id, "parent", "child", 1,
            Some("before".to_owned()), Some("after".to_owned()), None, false, None,
        ).await.expect("the intended parent is current");

        let stale = ConnectionManager::persist_branch_edit_outcome(
            &db.conn, id, "parent", "stale", 1, None, None, None, false, None,
        ).await;
        assert!(stale.is_err());
        let tree = conversation_branch_service::load_tree(&db.conn, id)
            .await.unwrap().expect("the first branch persisted");
        assert_eq!(tree.nodes.len(), 2);
        let parent = tree.nodes.iter().find(|node| node.external_id == "parent").unwrap();
        let old_switch = ConnectionManager::persist_branch_switch(
            &db.conn, id, &parent.id, "obsolete", None,
        ).await;
        assert!(old_switch.is_err());
        // A late SessionStarted for the branch we just left cannot win.
        let (bound, _) = manager.bind_session(&db.conn, id, "late", kind, "parent").await.unwrap();
        assert!(!bound);
        let current = conversation_service::get_by_id(&db.conn, id).await.unwrap();
        assert_eq!(current.external_id.as_deref(), Some("child"));
        assert_eq!(current.title.as_deref(), Some("kept"));

        // Switching a branch preserves updated_at. The external id alone must
        // invalidate both a completed read and one still in flight.
        use crate::db::service::conversation_search_service as search;
        let first = search::begin_read(&db.conn, id).await.unwrap().unwrap();
        let empty = search::Said::default();
        assert_eq!(search::store(&db.conn, &first, &empty).await.unwrap(), search::Stored::Kept);
        assert!(!search::due(&db.conn, 10).await.unwrap().contains(&id));
        let pending = search::begin_read(&db.conn, id).await.unwrap().unwrap();
        ConnectionManager::persist_branch_switch(&db.conn, id, &parent.id, "child", None)
            .await.expect("the intended child is current");
        let returned = conversation_service::get_by_id(&db.conn, id).await.unwrap();
        assert_eq!(returned.external_id.as_deref(), Some("parent"));
        assert_eq!(returned.updated_at, current.updated_at);
        assert_eq!(search::store(&db.conn, &pending, &empty).await.unwrap(), search::Stored::Refused);
        assert!(search::due(&db.conn, 10).await.unwrap().contains(&id));
    }
}
