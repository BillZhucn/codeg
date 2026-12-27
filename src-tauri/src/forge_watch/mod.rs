//! Session-scoped PR and GitHub Actions workflow-run watch service.
//!
//! Exposes `watch_pull_request`, `unwatch_pull_request`, `watch_workflow_run`,
//! and `unwatch_workflow_run` to every coding agent via `codeg-mcp`, using
//! Codeg's configured forge accounts (`Settings -> Version Control`) and waking
//! the originating session automatically when meaningful events occur.

pub mod poll;
pub mod store;
pub mod wake;

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::Mutex;
use url::Url;

use crate::acp::forge_watch::{
    ForgeWatchAccess, ForgeWatchKind, ForgeWatchRuntimeConfig, ForgeWatchState, ForgeWatchSummary,
    UnwatchForgeInput, UnwatchForgeOutcome, WatchPullRequestInput, WatchPullRequestOutcome,
    WatchWorkflowRunInput, WatchWorkflowRunOutcome, MAX_ACTIVE_WATCHES_PER_SESSION,
    MAX_FORGE_WATCH_NOTE_CHARS,
};
use crate::acp::manager::ConnectionManager;
use crate::db::entities::conversation::ConversationStatus;
use crate::db::error::DbError;
use crate::db::service::conversation_service;
use crate::db::AppDatabase;
use crate::forge::{normalize_repo, DeliveryTarget, ForgeError, ForgeItemKind, ForgeProvider};
use crate::web::event_bridge::{
    emit_event, ConversationChange, EventEmitter, ForgeWatchChangedPayload,
    CONVERSATION_CHANGED_EVENT, FORGE_WATCH_CHANGED_EVENT,
};

use store::{
    new_shared_store, new_watch_id, PrWatchSnapshot, SharedWatchStore, StoredForgeWatch,
    WorkflowRunWatchSnapshot,
};

/// These consumers only need the row itself, without sidebar extras. An
/// empty result means deleted; a failed query must leave the watches intact.
async fn live_conversation(
    db: &AppDatabase,
    id: i32,
) -> Result<Option<crate::models::DbConversationSummary>, DbError> {
    Ok(conversation_service::list_by_ids(&db.conn, &[id]).await?.pop())
}

fn storage_failure(error: DbError) -> &'static str {
    tracing::warn!("[forge_watch] store operation failed: {error}");
    "Could not access the watch store. Check the database and retry."
}

/// Production [`ForgeWatchAccess`] implementation shared across Tauri and Axum.
pub struct ForgeWatchService {
    pub db: Arc<AppDatabase>,
    pub manager: Arc<ConnectionManager>,
    pub emitter: EventEmitter,
    pub data_dir: PathBuf,
    pub config: ForgeWatchRuntimeConfig,
    pub store: SharedWatchStore,
    /// Serializes in-process store mutations before acquiring the cross-process
    /// advisory lock file.
    pub write_gate: Arc<Mutex<()>>,
}

impl ForgeWatchService {
    pub fn new(
        db: Arc<AppDatabase>,
        manager: Arc<ConnectionManager>,
        emitter: EventEmitter,
        data_dir: PathBuf,
        config: ForgeWatchRuntimeConfig,
    ) -> Self {
        Self {
            db,
            manager,
            emitter,
            data_dir,
            config,
            store: new_shared_store(),
            write_gate: Arc::new(Mutex::new(())),
        }
    }

    async fn caller_conversation_id(&self, caller_connection_id: &str) -> Option<i32> {
        let state = self.manager.get_state(caller_connection_id).await?;
        let s = state.read().await;
        s.conversation_id
    }

    pub async fn emit_changed(&self, conversation_id: i32) {
        let watches = {
            let guard = self.store.lock().await;
            guard.active_summaries_for(conversation_id)
        };
        emit_event(
            &self.emitter,
            FORGE_WATCH_CHANGED_EVENT,
            &ForgeWatchChangedPayload {
                conversation_id,
                watches,
            },
        );
    }

    pub async fn list_active_for_conversation(
        &self,
        conversation_id: i32,
    ) -> Result<Vec<ForgeWatchSummary>, DbError> {
        store::refresh_from_db(&self.db.conn, &self.store).await?;
        let guard = self.store.lock().await;
        Ok(guard.active_summaries_for(conversation_id))
    }

    async fn ensure_loaded(&self) {
        if self.store.lock().await.is_loaded() {
            return;
        }
        if let Err(e) = store::refresh_from_db(&self.db.conn, &self.store).await {
            tracing::warn!("[forge_watch] failed to hydrate watch store from DB: {e}");
        }
    }

    /// True while forge watching is enabled and `conversation_id` still has an
    /// active watch or an undelivered wake-up message.
    pub async fn is_holding_conversation_active(&self, conversation_id: i32) -> bool {
        if !self.config.is_enabled().await {
            return false;
        }
        self.ensure_loaded().await;
        self.store
            .lock()
            .await
            .is_holding_conversation(conversation_id)
    }

    /// Conversation IDs currently held in progress by active watches or
    /// undelivered wake-up messages while forge watching is enabled.
    pub async fn holding_conversation_ids_active(&self) -> Vec<i32> {
        if !self.config.is_enabled().await {
            return Vec::new();
        }
        self.ensure_loaded().await;
        self.store.lock().await.holding_conversation_ids()
    }

    /// If `conversation_id` is no longer held by any active watch / pending
    /// wake and has no live turn in flight, settle an `InProgress` row back to
    /// `PendingReview` and notify clients so it does not stay spinning forever.
    pub async fn settle_conversation_if_idle(&self, conversation_id: i32) {
        if self.is_holding_conversation_active(conversation_id).await {
            return;
        }
        if self
            .manager
            .has_live_turn_for_conversation(conversation_id)
            .await
        {
            return;
        }
        match conversation_service::update_status_if(
            &self.db.conn,
            conversation_id,
            ConversationStatus::InProgress,
            ConversationStatus::PendingReview,
        )
        .await
        {
            Ok(true) => {
                emit_event(
                    &self.emitter,
                    CONVERSATION_CHANGED_EVENT,
                    ConversationChange::Status {
                        id: conversation_id,
                        status: "pending_review".to_string(),
                    },
                );
                crate::commands::conversations::emit_conversation_upsert(
                    &self.emitter,
                    &self.db.conn,
                    conversation_id,
                )
                .await;
                crate::commands::conversations::emit_ancestor_sidebar_upserts(
                    &self.emitter,
                    &self.db.conn,
                    conversation_id,
                )
                .await;
            }
            Ok(false) => {}
            Err(e) => {
                tracing::warn!(
                    "[forge_watch] failed to settle idle conversation #{conversation_id}: {e}"
                );
            }
        }
    }

    /// Called when forge watching is disabled in settings: any idle session
    /// previously kept `InProgress` solely for active watches settles to
    /// `PendingReview`.
    pub async fn reconcile_after_disabled(&self) {
        if self.config.is_enabled().await {
            return;
        }
        self.ensure_loaded().await;
        let ids = self.store.lock().await.holding_conversation_ids();
        for cid in ids {
            self.settle_conversation_if_idle(cid).await;
        }
    }

    pub async fn cancel_by_watch_id(&self, watch_id: &str) -> Result<bool, DbError> {
        let conv_id = store::mutate_and_persist(
            &self.db.conn,
            &self.data_dir,
            &self.write_gate,
            &self.store,
            |guard| {
                let w = guard
                    .watches
                    .iter_mut()
                    .find(|w| w.watch_id == watch_id && w.state == ForgeWatchState::Watching)?;
                w.state = ForgeWatchState::Ended;
                w.ended_reason = Some("cancelled".to_string());
                w.updated_at = Utc::now();
                w.next_poll_at = None;
                w.pending_wake_messages.clear();
                Some(w.conversation_id)
            },
        )
        .await?;
        if let Some(cid) = conv_id {
            self.emit_changed(cid).await;
            self.settle_conversation_if_idle(cid).await;
        }
        Ok(conv_id.is_some())
    }

    async fn resolve_target(
        &self,
        folder_id: i32,
        kind: ForgeWatchKind,
        url: Option<&str>,
        repository: Option<&str>,
        number_or_run_id: Option<i64>,
        host: Option<&str>,
    ) -> Result<(ForgeProvider, String, String, Option<i64>, Option<String>), (String, String)> {
        if let Some(raw_url) = url.map(str::trim).filter(|s| !s.is_empty()) {
            let parsed = parse_forge_url(raw_url, kind).ok_or_else(|| {
                (
                    "invalid_url".to_string(),
                    format!("Could not parse {raw_url} as a supported {} URL.", kind.as_str()),
                )
            })?;
            let provider = match parsed.provider_hint {
                Some(p) => p,
                None => crate::forge::auth::host_profile(&self.db.conn, &parsed.host)
                    .await
                    .provider,
            };
            return Ok((
                provider,
                parsed.host,
                parsed.owner_repo,
                Some(parsed.number),
                Some(raw_url.to_string()),
            ));
        }

        let (resolved_host, resolved_repo, resolved_provider) =
            if let Some(raw_repo) = repository.map(str::trim).filter(|s| !s.is_empty()) {
                let repo = normalize_repo(raw_repo).ok_or_else(|| {
                    (
                        "invalid_repository".to_string(),
                        format!("Invalid repository '{raw_repo}'; expected 'owner/repo'."),
                    )
                })?;
                let h = if let Some(explicit_host) = host.map(str::trim).filter(|s| !s.is_empty()) {
                    explicit_host.to_ascii_lowercase()
                } else if let Ok(Some(remote)) =
                    crate::commands::forge::folder_forge_remote_core(&self.db, folder_id).await
                {
                    remote.server_host
                } else {
                    "github.com".to_string()
                };
                let provider = crate::forge::auth::host_profile(&self.db.conn, &h)
                    .await
                    .provider;
                (h, repo, provider)
            } else {
                let remote = crate::commands::forge::folder_forge_remote_core(&self.db, folder_id)
                    .await
                    .map_err(|e| ("remote_lookup_failed".to_string(), e.to_string()))?
                    .ok_or_else(|| {
                        (
                            "missing_repository".to_string(),
                            "Could not determine repository from this folder's git origin remote. Pass `url` or `repository`.".to_string(),
                        )
                    })?;
                let h = host
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_ascii_lowercase)
                    .unwrap_or(remote.server_host);
                (h, remote.owner_repo, remote.provider)
            };

        Ok((resolved_provider, resolved_host, resolved_repo, number_or_run_id, None))
    }

    async fn resolve_auth_or_msg(
        &self,
        provider: ForgeProvider,
        server_host: &str,
    ) -> Result<crate::forge::ResolvedAuth, (String, String)> {
        crate::forge::auth::resolve_forge_auth(&self.db.conn, provider, server_host, None)
            .await
            .map_err(|err| match err {
                ForgeError::NoAccount { host, .. } => (
                    "no_account".to_string(),
                    format!("No configured account for {host}. Add one in Settings → Version Control."),
                ),
                other => ("auth_error".to_string(), other.to_string()),
            })
    }
}

#[async_trait]
impl ForgeWatchAccess for ForgeWatchService {
    async fn watch_pull_request(
        &self,
        caller_connection_id: &str,
        input: WatchPullRequestInput,
    ) -> WatchPullRequestOutcome {
        if !self.config.is_enabled().await {
            return WatchPullRequestOutcome::refused(
                "disabled",
                "PR watching is disabled in settings.",
            );
        }
        let Some(conversation_id) = self.caller_conversation_id(caller_connection_id).await else {
            return WatchPullRequestOutcome::refused(
                "no_conversation",
                "Calling connection is not bound to a persisted conversation.",
            );
        };
        let conv = match live_conversation(&self.db, conversation_id).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return WatchPullRequestOutcome::refused(
                    "conversation_not_found",
                    "The calling conversation no longer exists.",
                )
            }
            Err(e) => return WatchPullRequestOutcome::refused("storage_error", storage_failure(e)),
        };

        let (provider, server_host, owner_repo, maybe_num, maybe_url) = match self
            .resolve_target(
                conv.folder_id,
                ForgeWatchKind::PullRequest,
                input.url.as_deref(),
                input.repository.as_deref(),
                input.number,
                input.host.as_deref(),
            )
            .await
        {
            Ok(t) => t,
            Err((code, msg)) => return WatchPullRequestOutcome::refused(code, msg),
        };
        let Some(number) = maybe_num.filter(|n| *n > 0) else {
            return WatchPullRequestOutcome::refused(
                "missing_number",
                "Specify a PR/MR `url` or a positive `number`.",
            );
        };
        if provider == ForgeProvider::Cnb {
            return WatchPullRequestOutcome::refused(
                "unsupported_provider",
                "PR watching is supported for GitHub, GitLab, and Gitea.",
            );
        }

        let auth = match self.resolve_auth_or_msg(provider, &server_host).await {
            Ok(a) => a,
            Err((code, msg)) => return WatchPullRequestOutcome::refused(code, msg),
        };

        let profile = crate::forge::auth::host_profile(&self.db.conn, &server_host).await;
        let default_url = provider.item_url(
            &profile.web_origin,
            &owner_repo,
            ForgeItemKind::Change,
            number,
        );
        let mut url = maybe_url.unwrap_or(default_url);
        let mut title: Option<String> = None;
        let mut snap = PrWatchSnapshot::default();

        if provider == ForgeProvider::GitHub {
            let payload = match crate::forge::github::watch_pull_conditional(
                &auth,
                &owner_repo,
                number,
                None,
            )
            .await
            {
                Ok(Some(p)) => p,
                Ok(None) => {
                    return WatchPullRequestOutcome::refused(
                        "unexpected_not_modified",
                        "Unexpected 304 response on initial PR fetch.",
                    )
                }
                Err(e) => {
                    return WatchPullRequestOutcome::refused("fetch_failed", e.to_string())
                }
            };
            snap.pr_state = payload.state;
            snap.draft = payload.draft;
            snap.head_sha = payload.head_sha;
            snap.mergeable = payload.mergeable;
            snap.merge_state = payload.merge_state;
            snap.etag_pr = payload.etag;
            title = payload.title;
            if let Some(u) = payload.html_url {
                url = u;
            }
            if snap.pr_state == "merged" || snap.pr_state == "closed" {
                return WatchPullRequestOutcome::ok(
                    false,
                    None,
                    Some(format!("PR {owner_repo}#{number} is already {}.", snap.pr_state)),
                    Some("No background watch started because the PR is already closed.".into()),
                );
            }
            if let Some(sha) = snap.head_sha.clone() {
                if let Ok(res) = crate::forge::github::watch_head_checks_conditional(
                    &auth,
                    &owner_repo,
                    &sha,
                    None,
                    None,
                )
                .await
                {
                    if let Some(checks) = poll::combine_github_checks(&mut snap, res) {
                        poll::apply_checks_to_snapshot(&mut snap, &checks);
                        if snap.checks_phase == "checks_passed" && snap.total_checks > 0 {
                            // Seed already-passed baseline to avoid immediate false-positive wake.
                            snap.notified_head_checks_key = Some(format!("passed@{sha}"));
                        }
                    }
                }
            }
            let empty_pages = crate::forge::github::WatchFeedbackPageState::default();
            for collection in ["issue_comments", "reviews", "line_comments"] {
                if let Ok(res) = crate::forge::github::watch_feedback_collection_conditional(
                    &auth,
                    &owner_repo,
                    number,
                    collection,
                    &empty_pages,
                )
                .await
                {
                    snap.feedback_digests
                        .extend(poll::seed_feedback_digests(&res.items));
                    snap.set_feedback_page_state(collection, res.state);
                }
            }
        } else {
            let target = DeliveryTarget {
                provider,
                server_host: server_host.clone(),
                account_id: auth.account_id.clone(),
                owner_repo: owner_repo.clone(),
            };
            let detail = match crate::commands::forge::change_detail_at(&self.db, &target, number).await {
                Ok(d) => d,
                Err(e) => {
                    return WatchPullRequestOutcome::refused("fetch_failed", e.to_string())
                }
            };
            snap.pr_state = detail.state;
            snap.draft = detail.draft;
            snap.head_sha = detail.head_sha.clone();
            snap.mergeable = detail.mergeable;
            snap.merge_state = detail.merge_state;
            if snap.pr_state == "merged" || snap.pr_state == "closed" {
                return WatchPullRequestOutcome::ok(
                    false,
                    None,
                    Some(format!("PR {owner_repo}#{number} is already {}.", snap.pr_state)),
                    Some("No background watch started because the PR is already closed.".into()),
                );
            }
            poll::apply_checks_to_snapshot(&mut snap, &detail.checks);
            if snap.checks_phase == "checks_passed" && snap.total_checks > 0 {
                if let Some(sha) = snap.head_sha.as_deref() {
                    snap.notified_head_checks_key = Some(format!("passed@{sha}"));
                }
            }
            if let Ok(fb) =
                crate::forge::feedback::change_feedback(&auth, &owner_repo, number, None).await
            {
                snap.feedback_digests.extend(poll::seed_feedback_digests(&fb.items));
            }
        }

        let include_bot_comments = input.include_bot_comments.unwrap_or(true);
        let wait_for_checks = input.wait_for_checks.unwrap_or(true);
        let wait_for_reviews = input.wait_for_reviews.unwrap_or(true);
        let note = normalize_note(input.note);
        let now = Utc::now();

        let summary = match store::mutate_and_persist(
            &self.db.conn,
            &self.data_dir,
            &self.write_gate,
            &self.store,
            |guard| {
                if let Some(existing) = guard.watches.iter_mut().find(|w| {
                    w.state == ForgeWatchState::Watching
                        && w.matches_identity(
                            conversation_id,
                            ForgeWatchKind::PullRequest,
                            provider,
                            &server_host,
                            &owner_repo,
                            number,
                        )
                }) {
                    existing.include_bot_comments = include_bot_comments;
                    existing.wait_for_checks = wait_for_checks;
                    existing.wait_for_reviews = wait_for_reviews;
                    if note.is_some() {
                        existing.note = note;
                    }
                    existing.title = title.or_else(|| existing.title.clone());
                    existing.url = Some(url);
                    existing.pr_snapshot = Some(snap.clone());
                    existing.updated_at = now;
                    existing.last_checked_at = Some(now);
                    existing.next_poll_at = Some(now + chrono::Duration::seconds(45));
                    existing.last_error = None;
                    existing.failures = 0;
                    existing.not_found_streak = 0;
                    existing.auth_error_notified = false;
                    Some(existing.to_summary())
                } else {
                    if guard.active_count_for(conversation_id) >= MAX_ACTIVE_WATCHES_PER_SESSION {
                        return None;
                    }
                    let record = StoredForgeWatch {
                        watch_id: new_watch_id(),
                        conversation_id,
                        folder_id: conv.folder_id,
                        kind: ForgeWatchKind::PullRequest,
                        provider,
                        server_host,
                        api_base: auth.api_base,
                        account_id: auth.account_id,
                        account_username: auth.username,
                        owner_repo: owner_repo.clone(),
                        number_or_run_id: number,
                        url: Some(url),
                        title,
                        include_bot_comments,
                        wait_for_checks,
                        wait_for_reviews,
                        note,
                        state: ForgeWatchState::Watching,
                        ended_reason: None,
                        created_at: now,
                        updated_at: now,
                        last_change_at: now,
                        last_error: None,
                        failures: 0,
                        not_found_streak: 0,
                        auth_error_notified: false,
                        pr_snapshot: Some(snap.clone()),
                        run_snapshot: None,
                        pending_wake_messages: Vec::new(),
                        next_poll_at: Some(now + chrono::Duration::seconds(45)),
                        last_checked_at: Some(now),
                    };
                    let summary = record.to_summary();
                    guard.watches.push(record);
                    Some(summary)
                }
            },
        )
        .await
        {
            Ok(Some(summary)) => summary,
            Ok(None) => {
                return WatchPullRequestOutcome::refused(
                    "limit_exceeded",
                    format!(
                        "This session already has {MAX_ACTIVE_WATCHES_PER_SESSION} active watches. Unwatch one first."
                    ),
                )
            }
            Err(e) => return WatchPullRequestOutcome::refused("storage_error", storage_failure(e)),
        };

        self.emit_changed(conversation_id).await;

        let checks_phrase = snap
            .checks_summary_phrase()
            .unwrap_or_else(|| "checks unknown".to_string());
        let snap_summary = format!(
            "State: {}{} · {checks_phrase} · {} existing feedback item(s) baselined.",
            snap.pr_state,
            if snap.draft { " (draft)" } else { "" },
            snap.feedback_digests.len()
        );
        WatchPullRequestOutcome::ok(true, Some(summary), Some(snap_summary), None)
    }

    async fn watch_workflow_run(
        &self,
        caller_connection_id: &str,
        input: WatchWorkflowRunInput,
    ) -> WatchWorkflowRunOutcome {
        if !self.config.is_enabled().await {
            return WatchWorkflowRunOutcome::refused(
                "disabled",
                "Workflow-run watching is disabled in settings.",
            );
        }
        let Some(conversation_id) = self.caller_conversation_id(caller_connection_id).await else {
            return WatchWorkflowRunOutcome::refused(
                "no_conversation",
                "Calling connection is not bound to a persisted conversation.",
            );
        };
        let conv = match live_conversation(&self.db, conversation_id).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return WatchWorkflowRunOutcome::refused(
                    "conversation_not_found",
                    "The calling conversation no longer exists.",
                )
            }
            Err(e) => return WatchWorkflowRunOutcome::refused("storage_error", storage_failure(e)),
        };

        let (provider, server_host, owner_repo, maybe_run_id, maybe_url) = match self
            .resolve_target(
                conv.folder_id,
                ForgeWatchKind::WorkflowRun,
                input.url.as_deref(),
                input.repository.as_deref(),
                input.run_id,
                input.host.as_deref(),
            )
            .await
        {
            Ok(t) => t,
            Err((code, msg)) => return WatchWorkflowRunOutcome::refused(code, msg),
        };
        if provider != ForgeProvider::GitHub {
            return WatchWorkflowRunOutcome::refused(
                "unsupported_provider",
                "Workflow-run watching currently supports GitHub Actions only.",
            );
        }

        let auth = match self.resolve_auth_or_msg(provider, &server_host).await {
            Ok(a) => a,
            Err((code, msg)) => return WatchWorkflowRunOutcome::refused(code, msg),
        };

        let run_id = match maybe_run_id.filter(|n| *n > 0) {
            Some(id) => id,
            None => {
                let branch = input
                    .branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| conv.git_branch.as_deref().filter(|s| !s.trim().is_empty()));
                match crate::forge::github::latest_workflow_run_id(
                    &auth,
                    &owner_repo,
                    branch,
                    input.workflow.as_deref(),
                )
                .await
                {
                    Ok(Some(id)) => id,
                    Ok(None) => {
                        return WatchWorkflowRunOutcome::refused(
                            "not_found",
                            "No matching GitHub Actions workflow run found.",
                        )
                    }
                    Err(e) => {
                        return WatchWorkflowRunOutcome::refused("fetch_failed", e.to_string())
                    }
                }
            }
        };

        let run = match crate::forge::github::workflow_run_detail(
            &auth,
            &owner_repo,
            run_id,
            None,
            true,
        )
        .await
        {
            Ok(Some(d)) => d,
            Ok(None) => {
                return WatchWorkflowRunOutcome::refused(
                    "unexpected_not_modified",
                    "Unexpected 304 response on initial workflow-run fetch.",
                )
            }
            Err(e) => return WatchWorkflowRunOutcome::refused("fetch_failed", e.to_string()),
        };

        let snap_summary = poll::format_workflow_run_summary(&run);
        if run.status == "completed" {
            return WatchWorkflowRunOutcome::completed(
                None,
                run.conclusion,
                Some(snap_summary),
                Some("No background watch started because the run has already finished.".into()),
            );
        }

        let note = normalize_note(input.note);
        let now = Utc::now();
        let url = maybe_url.or(run.html_url);
        let snap = WorkflowRunWatchSnapshot {
            name: run.name.clone(),
            workflow_name: run.workflow_name,
            run_number: run.run_number,
            status: run.status,
            conclusion: run.conclusion,
            head_branch: run.head_branch,
            head_sha: run.head_sha,
            etag: run.etag,
        };

        let summary = match store::mutate_and_persist(
            &self.db.conn,
            &self.data_dir,
            &self.write_gate,
            &self.store,
            |guard| {
                if let Some(existing) = guard.watches.iter_mut().find(|w| {
                    w.state == ForgeWatchState::Watching
                        && w.matches_identity(
                            conversation_id,
                            ForgeWatchKind::WorkflowRun,
                            provider,
                            &server_host,
                            &owner_repo,
                            run_id,
                        )
                }) {
                    if note.is_some() {
                        existing.note = note;
                    }
                    existing.title = Some(run.name);
                    existing.url = url;
                    existing.run_snapshot = Some(snap);
                    existing.updated_at = now;
                    existing.last_checked_at = Some(now);
                    existing.next_poll_at = Some(now + chrono::Duration::seconds(30));
                    existing.last_error = None;
                    existing.failures = 0;
                    existing.not_found_streak = 0;
                    existing.auth_error_notified = false;
                    Some(existing.to_summary())
                } else {
                    if guard.active_count_for(conversation_id) >= MAX_ACTIVE_WATCHES_PER_SESSION {
                        return None;
                    }
                    let record = StoredForgeWatch {
                        watch_id: new_watch_id(),
                        conversation_id,
                        folder_id: conv.folder_id,
                        kind: ForgeWatchKind::WorkflowRun,
                        provider,
                        server_host,
                        api_base: auth.api_base,
                        account_id: auth.account_id,
                        account_username: auth.username,
                        owner_repo: owner_repo.clone(),
                        number_or_run_id: run_id,
                        url,
                        title: Some(run.name),
                        include_bot_comments: false,
                        wait_for_checks: false,
                        wait_for_reviews: false,
                        note,
                        state: ForgeWatchState::Watching,
                        ended_reason: None,
                        created_at: now,
                        updated_at: now,
                        last_change_at: now,
                        last_error: None,
                        failures: 0,
                        not_found_streak: 0,
                        auth_error_notified: false,
                        pr_snapshot: None,
                        run_snapshot: Some(snap),
                        pending_wake_messages: Vec::new(),
                        next_poll_at: Some(now + chrono::Duration::seconds(30)),
                        last_checked_at: Some(now),
                    };
                    let summary = record.to_summary();
                    guard.watches.push(record);
                    Some(summary)
                }
            },
        )
        .await
        {
            Ok(Some(summary)) => summary,
            Ok(None) => {
                return WatchWorkflowRunOutcome::refused(
                    "limit_exceeded",
                    format!(
                        "This session already has {MAX_ACTIVE_WATCHES_PER_SESSION} active watches. Unwatch one first."
                    ),
                )
            }
            Err(e) => return WatchWorkflowRunOutcome::refused("storage_error", storage_failure(e)),
        };

        self.emit_changed(conversation_id).await;

        WatchWorkflowRunOutcome::watching(summary, Some(snap_summary), None)
    }

    async fn unwatch(
        &self,
        caller_connection_id: &str,
        input: UnwatchForgeInput,
    ) -> UnwatchForgeOutcome {
        let Some(conversation_id) = self.caller_conversation_id(caller_connection_id).await else {
            return UnwatchForgeOutcome::refused(
                "no_conversation",
                "Calling connection is not bound to a persisted conversation.",
            );
        };

        let parsed_url = input.url.as_deref().and_then(|u| {
            let kind_hint = input.kind.unwrap_or(ForgeWatchKind::PullRequest);
            parse_forge_url(u, kind_hint)
                .or_else(|| parse_forge_url(u, ForgeWatchKind::WorkflowRun))
                .or_else(|| parse_forge_url(u, ForgeWatchKind::PullRequest))
        });

        let target_repo = input
            .repository
            .as_deref()
            .and_then(normalize_repo)
            .or_else(|| parsed_url.as_ref().map(|p| p.owner_repo.clone()));
        let target_host = input
            .host
            .as_deref()
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .or_else(|| parsed_url.as_ref().map(|p| p.host.clone()));
        let target_num = input
            .number_or_run_id
            .or_else(|| parsed_url.as_ref().map(|p| p.number));

        let now = Utc::now();
        let (removed_ids, remaining) = match store::mutate_and_persist(
            &self.db.conn,
            &self.data_dir,
            &self.write_gate,
            &self.store,
            |guard| {
                let mut removed = Vec::new();
                for w in guard.watches.iter_mut() {
                    if w.conversation_id != conversation_id || w.state != ForgeWatchState::Watching
                    {
                        continue;
                    }
                    let matches = if let Some(ref wid) = input.watch_id {
                        w.watch_id == *wid
                    } else if input.all {
                        input.kind.is_none_or(|k| w.kind == k)
                    } else if let Some(num) = target_num {
                        let kind_ok = input.kind.is_none_or(|k| w.kind == k);
                        let repo_ok = target_repo
                            .as_deref()
                            .is_none_or(|r| w.owner_repo.eq_ignore_ascii_case(r));
                        let host_ok = target_host
                            .as_deref()
                            .is_none_or(|h| w.server_host.eq_ignore_ascii_case(h));
                        kind_ok && repo_ok && host_ok && w.number_or_run_id == num
                    } else {
                        false
                    };
                    if matches {
                        w.state = ForgeWatchState::Ended;
                        w.ended_reason = Some("unwatched".to_string());
                        w.updated_at = now;
                        w.next_poll_at = None;
                        w.pending_wake_messages.clear();
                        removed.push(w.watch_id.clone());
                    }
                }
                let remaining = guard.active_summaries_for(conversation_id);
                (removed, remaining)
            },
        )
        .await
        {
            Ok(result) => result,
            Err(e) => return UnwatchForgeOutcome::refused("storage_error", storage_failure(e)),
        };

        if !removed_ids.is_empty() {
            self.emit_changed(conversation_id).await;
            if remaining.is_empty() {
                self.settle_conversation_if_idle(conversation_id).await;
            }
        }
        UnwatchForgeOutcome::ok(removed_ids, remaining, None)
    }

    async fn is_holding_conversation(&self, conversation_id: i32) -> bool {
        self.is_holding_conversation_active(conversation_id).await
    }

    async fn holding_conversation_ids(&self) -> Vec<i32> {
        self.holding_conversation_ids_active().await
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedForgeUrl {
    pub provider_hint: Option<ForgeProvider>,
    pub host: String,
    pub owner_repo: String,
    pub number: i64,
}

/// Parse a GitHub PR, GitLab MR, Gitea PR, or GitHub Actions run URL.
pub fn parse_forge_url(raw: &str, kind: ForgeWatchKind) -> Option<ParsedForgeUrl> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let segs: Vec<&str> = url
        .path_segments()?
        .filter(|s| !s.is_empty())
        .collect();

    match kind {
        ForgeWatchKind::WorkflowRun => {
            // /<owner>/<repo>/actions/runs/<run_id>
            if segs.len() >= 5 && segs[2] == "actions" && segs[3] == "runs" {
                let run_id = segs[4].parse::<i64>().ok().filter(|n| *n > 0)?;
                let repo = normalize_repo(&format!("{}/{}", segs[0], segs[1]))?;
                return Some(ParsedForgeUrl {
                    provider_hint: Some(ForgeProvider::GitHub),
                    host,
                    owner_repo: repo,
                    number: run_id,
                });
            }
            None
        }
        ForgeWatchKind::PullRequest => {
            // GitLab: /<group...>/<repo>/-/merge_requests/<iid>
            if let Some(dash_idx) = segs.iter().position(|s| *s == "-") {
                if dash_idx >= 2
                    && segs.get(dash_idx + 1).copied() == Some("merge_requests")
                {
                    let num = segs
                        .get(dash_idx + 2)?
                        .parse::<i64>()
                        .ok()
                        .filter(|n| *n > 0)?;
                    let repo = normalize_repo(&segs[..dash_idx].join("/"))?;
                    return Some(ParsedForgeUrl {
                        provider_hint: Some(ForgeProvider::GitLab),
                        host,
                        owner_repo: repo,
                        number: num,
                    });
                }
            }
            // GitHub / GHE: /<owner>/<repo>/pull/<n>
            if segs.len() >= 4 && segs[2] == "pull" {
                let num = segs[3].parse::<i64>().ok().filter(|n| *n > 0)?;
                let repo = normalize_repo(&format!("{}/{}", segs[0], segs[1]))?;
                return Some(ParsedForgeUrl {
                    provider_hint: Some(ForgeProvider::GitHub),
                    host,
                    owner_repo: repo,
                    number: num,
                });
            }
            // Gitea: /<owner>/<repo>/pulls/<n>
            if segs.len() >= 4 && segs[2] == "pulls" {
                let num = segs[3].parse::<i64>().ok().filter(|n| *n > 0)?;
                let repo = normalize_repo(&format!("{}/{}", segs[0], segs[1]))?;
                return Some(ParsedForgeUrl {
                    provider_hint: Some(ForgeProvider::Gitea),
                    host,
                    owner_repo: repo,
                    number: num,
                });
            }
            None
        }
    }
}

fn normalize_note(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= MAX_FORGE_WATCH_NOTE_CHARS {
        return Some(trimmed);
    }
    Some(trimmed.chars().take(MAX_FORGE_WATCH_NOTE_CHARS).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_forge_urls_covers_github_gitlab_gitea_and_actions() {
        let gh = parse_forge_url(
            "https://github.com/BillZhucn/codeg/pull/80/files",
            ForgeWatchKind::PullRequest,
        )
        .unwrap();
        assert_eq!(gh.provider_hint, Some(ForgeProvider::GitHub));
        assert_eq!(gh.host, "github.com");
        assert_eq!(gh.owner_repo, "billzhucn/codeg");
        assert_eq!(gh.number, 80);

        let gl = parse_forge_url(
            "https://gitlab.example.com/org/sub/app/-/merge_requests/12",
            ForgeWatchKind::PullRequest,
        )
        .unwrap();
        assert_eq!(gl.provider_hint, Some(ForgeProvider::GitLab));
        assert_eq!(gl.owner_repo, "org/sub/app");
        assert_eq!(gl.number, 12);

        let gt = parse_forge_url(
            "https://gitea.local/team/repo/pulls/5",
            ForgeWatchKind::PullRequest,
        )
        .unwrap();
        assert_eq!(gt.provider_hint, Some(ForgeProvider::Gitea));
        assert_eq!(gt.number, 5);

        let run = parse_forge_url(
            "https://github.com/BillZhucn/codeg/actions/runs/987654321/job/123",
            ForgeWatchKind::WorkflowRun,
        )
        .unwrap();
        assert_eq!(run.provider_hint, Some(ForgeProvider::GitHub));
        assert_eq!(run.number, 987654321);
    }
}
