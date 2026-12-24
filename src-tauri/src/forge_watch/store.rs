//! Persistent in-memory store for session-scoped forge watches.
//!
//! Persisted as a single JSON blob in `app_metadata` under
//! [`KEY_FORGE_WATCHES`] (no SeaORM migration required, avoiding upstream
//! migration-order conflicts). Unchanged polls (e.g. HTTP `304 Not Modified`)
//! skip SQLite writes completely via serialized-payload comparison.

use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::acp::forge_watch::{ForgeWatchKind, ForgeWatchState, ForgeWatchSummary};
use crate::db::service::app_metadata_service;
use crate::forge::feedback::FeedbackItem;
use crate::forge::ForgeProvider;

pub const KEY_FORGE_WATCHES: &str = "forge_watch.watches.v1";

/// Ended watches are kept briefly so UI / lookups can still see terminal state,
/// then pruned on the next dirty persist.
const ENDED_RETENTION_DAYS: i64 = 7;

/// Cap queued wake messages per watch so a long-blocked session cannot grow
/// unbounded metadata payloads.
pub const MAX_PENDING_WAKES_PER_WATCH: usize = 8;

/// Stored snapshot for a watched pull/merge request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrWatchSnapshot {
    pub pr_state: String,
    pub draft: bool,
    #[serde(default)]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub mergeable: Option<bool>,
    #[serde(default)]
    pub merge_state: Option<String>,
    #[serde(default)]
    pub checks_phase: String,
    #[serde(default)]
    pub total_checks: u32,
    #[serde(default)]
    pub passed_checks: u32,
    #[serde(default)]
    pub failed_checks: u32,
    #[serde(default)]
    pub pending_checks: u32,
    #[serde(default)]
    pub failed_check_keys: Vec<String>,
    #[serde(default)]
    pub notified_head_checks_key: Option<String>,
    #[serde(default)]
    pub feedback_digests: HashMap<String, String>,
    #[serde(default)]
    pub etag_pr: Option<String>,
    #[serde(default)]
    pub etag_checks: Option<String>,
    #[serde(default)]
    pub etag_issue_comments: Option<String>,
    #[serde(default)]
    pub etag_reviews: Option<String>,
    #[serde(default)]
    pub etag_line_comments: Option<String>,
}

impl PrWatchSnapshot {
    pub fn checks_summary_phrase(&self) -> Option<String> {
        if self.checks_phase == "unavailable" {
            return Some("checks unavailable".to_string());
        }
        if self.total_checks == 0 {
            return Some("no checks".to_string());
        }
        let mut s = format!("{}/{} checks passed", self.passed_checks, self.total_checks);
        if self.failed_checks > 0 {
            s.push_str(&format!(", {} failed", self.failed_checks));
        }
        if self.pending_checks > 0 {
            s.push_str(&format!(", {} running", self.pending_checks));
        }
        Some(s)
    }
}

/// Stored snapshot for a watched GitHub Actions workflow run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowRunWatchSnapshot {
    pub name: String,
    #[serde(default)]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub run_number: Option<i64>,
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub head_branch: Option<String>,
    #[serde(default)]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub etag: Option<String>,
}

/// Full persisted watch record.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredForgeWatch {
    pub watch_id: String,
    pub conversation_id: i32,
    pub folder_id: i32,
    pub kind: ForgeWatchKind,
    pub provider: ForgeProvider,
    pub server_host: String,
    pub api_base: String,
    pub account_id: String,
    pub account_username: String,
    pub owner_repo: String,
    pub number_or_run_id: i64,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub include_bot_comments: bool,
    pub wait_for_checks: bool,
    pub wait_for_reviews: bool,
    #[serde(default)]
    pub note: Option<String>,
    pub state: ForgeWatchState,
    #[serde(default)]
    pub ended_reason: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_change_at: DateTime<Utc>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub failures: u32,
    #[serde(default)]
    pub not_found_streak: u32,
    #[serde(default)]
    pub auth_error_notified: bool,
    #[serde(default)]
    pub pr_snapshot: Option<PrWatchSnapshot>,
    #[serde(default)]
    pub run_snapshot: Option<WorkflowRunWatchSnapshot>,
    #[serde(default)]
    pub pending_wake_messages: Vec<String>,
    #[serde(skip)]
    pub next_poll_at: Option<DateTime<Utc>>,
    #[serde(skip)]
    pub last_checked_at: Option<DateTime<Utc>>,
}

impl StoredForgeWatch {
    pub fn matches_identity(
        &self,
        conversation_id: i32,
        kind: ForgeWatchKind,
        provider: ForgeProvider,
        server_host: &str,
        owner_repo: &str,
        number_or_run_id: i64,
    ) -> bool {
        self.conversation_id == conversation_id
            && self.kind == kind
            && self.provider == provider
            && self.server_host.eq_ignore_ascii_case(server_host)
            && self.owner_repo.eq_ignore_ascii_case(owner_repo)
            && self.number_or_run_id == number_or_run_id
    }

    pub fn phase(&self) -> Option<String> {
        if self.state == ForgeWatchState::Ended {
            if let Some(reason) = &self.ended_reason {
                return Some(reason.clone());
            }
        }
        match self.kind {
            ForgeWatchKind::PullRequest => self.pr_snapshot.as_ref().map(|s| {
                if s.pr_state == "merged" {
                    "merged".to_string()
                } else if s.pr_state == "closed" {
                    "closed".to_string()
                } else if s.mergeable == Some(false) {
                    "conflict".to_string()
                } else if !s.checks_phase.is_empty() {
                    s.checks_phase.clone()
                } else {
                    "watching".to_string()
                }
            }),
            ForgeWatchKind::WorkflowRun => self.run_snapshot.as_ref().map(|s| {
                if s.status == "completed" {
                    s.conclusion
                        .clone()
                        .unwrap_or_else(|| "completed".to_string())
                } else if !s.status.is_empty() {
                    s.status.clone()
                } else {
                    "queued".to_string()
                }
            }),
        }
    }

    pub fn to_summary(&self) -> ForgeWatchSummary {
        let (head_sha, checks_summary) = match self.kind {
            ForgeWatchKind::PullRequest => match &self.pr_snapshot {
                Some(s) => (s.head_sha.clone(), s.checks_summary_phrase()),
                None => (None, None),
            },
            ForgeWatchKind::WorkflowRun => match &self.run_snapshot {
                Some(s) => {
                    let summary = if s.status == "completed" {
                        Some(format!(
                            "completed ({})",
                            s.conclusion.as_deref().unwrap_or("unknown")
                        ))
                    } else {
                        Some(s.status.clone())
                    };
                    (s.head_sha.clone(), summary)
                }
                None => (None, None),
            },
        };
        ForgeWatchSummary {
            watch_id: self.watch_id.clone(),
            conversation_id: self.conversation_id,
            kind: self.kind,
            provider: self.provider.as_str().to_string(),
            server_host: self.server_host.clone(),
            owner_repo: self.owner_repo.clone(),
            number_or_run_id: self.number_or_run_id,
            url: self.url.clone(),
            title: self.title.clone(),
            state: self.state,
            ended_reason: self.ended_reason.clone(),
            phase: self.phase(),
            head_sha,
            checks_summary,
            note: self.note.clone(),
            include_bot_comments: self.include_bot_comments,
            last_checked_at: self.last_checked_at.map(|t| t.to_rfc3339()),
            last_error: self.last_error.clone(),
            created_at: self.created_at.to_rfc3339(),
            updated_at: self.updated_at.to_rfc3339(),
        }
    }

    pub fn enqueue_wake(&mut self, msg: String) {
        if self.pending_wake_messages.len() >= MAX_PENDING_WAKES_PER_WATCH {
            let overflow = self.pending_wake_messages.len() + 1 - MAX_PENDING_WAKES_PER_WATCH;
            self.pending_wake_messages.drain(..overflow);
        }
        self.pending_wake_messages.push(msg);
    }

    pub fn target_label(&self) -> String {
        match self.kind {
            ForgeWatchKind::PullRequest => {
                let sigil = if self.provider == ForgeProvider::GitLab {
                    '!'
                } else {
                    '#'
                };
                format!("{}{sigil}{}", self.owner_repo, self.number_or_run_id)
            }
            ForgeWatchKind::WorkflowRun => {
                format!("{} run #{}", self.owner_repo, self.number_or_run_id)
            }
        }
    }

    pub fn account_key(&self) -> (String, String, String) {
        (
            self.provider.as_str().to_string(),
            self.server_host.to_ascii_lowercase(),
            self.account_id.clone(),
        )
    }
}

/// Stable digest of a feedback item so edits (including bot in-place edits)
/// are detected accurately while identical polls stay silent.
pub fn digest_feedback_item(item: &FeedbackItem) -> String {
    let stamp = item
        .updated_at
        .as_deref()
        .or(item.at.as_deref())
        .unwrap_or("");
    let hash = sha256_prefix(&item.body);
    let verdict = item
        .verdict
        .map(|v| format!("{v:?}"))
        .unwrap_or_default();
    format!("{stamp}|{verdict}|{hash}")
}

pub fn sha256_prefix(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(16);
    for b in digest.iter().take(8) {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn new_watch_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("fw_{}", &raw[..12])
}

#[derive(Default)]
pub struct WatchStore {
    pub watches: Vec<StoredForgeWatch>,
    loaded: bool,
    last_persisted_json: Option<String>,
    /// Per-account rate-limit cooldown until timestamp (in-memory only).
    pub account_cooldowns: HashMap<(String, String, String), DateTime<Utc>>,
}

impl WatchStore {
    pub fn ensure_loaded_from_raw(&mut self, raw: Option<String>) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        if let Some(json) = raw {
            match serde_json::from_str::<Vec<StoredForgeWatch>>(&json) {
                Ok(mut items) => {
                    let now = Utc::now();
                    for item in &mut items {
                        if item.state == ForgeWatchState::Watching {
                            item.next_poll_at = Some(now);
                        }
                    }
                    self.watches = items;
                    self.last_persisted_json = Some(json);
                }
                Err(e) => {
                    tracing::warn!("[forge_watch] failed to parse persisted watches: {e}");
                }
            }
        }
    }

    pub fn active_summaries_for(&self, conversation_id: i32) -> Vec<ForgeWatchSummary> {
        self.watches
            .iter()
            .filter(|w| w.conversation_id == conversation_id && w.state == ForgeWatchState::Watching)
            .map(StoredForgeWatch::to_summary)
            .collect()
    }

    pub fn active_count_for(&self, conversation_id: i32) -> usize {
        self.watches
            .iter()
            .filter(|w| w.conversation_id == conversation_id && w.state == ForgeWatchState::Watching)
            .count()
    }

    pub fn prune_ended(&mut self, now: DateTime<Utc>) {
        let cutoff = now - Duration::days(ENDED_RETENTION_DAYS);
        self.watches.retain(|w| {
            w.state == ForgeWatchState::Watching
                || !w.pending_wake_messages.is_empty()
                || w.updated_at >= cutoff
        });
    }

    /// Returns the serialized JSON to write if persistence state changed,
    /// or `None` when nothing changed (zero-write guarantee).
    pub fn take_dirty_json(&mut self, now: DateTime<Utc>) -> Option<String> {
        self.prune_ended(now);
        let serialized = serde_json::to_string(&self.watches).ok()?;
        if self.last_persisted_json.as_deref() == Some(serialized.as_str()) {
            return None;
        }
        Some(serialized)
    }

    pub fn mark_persisted(&mut self, json: String) {
        self.last_persisted_json = Some(json);
    }
}

pub type SharedWatchStore = Arc<Mutex<WatchStore>>;

pub fn new_shared_store() -> SharedWatchStore {
    Arc::new(Mutex::new(WatchStore::default()))
}

pub async fn ensure_loaded(conn: &DatabaseConnection, store: &SharedWatchStore) {
    let needs_load = {
        let guard = store.lock().await;
        !guard.loaded
    };
    if !needs_load {
        return;
    }
    let raw = app_metadata_service::get_value(conn, KEY_FORGE_WATCHES)
        .await
        .ok()
        .flatten();
    let mut guard = store.lock().await;
    guard.ensure_loaded_from_raw(raw);
}

/// Persist the store only when its serialized JSON actually changed.
pub async fn persist_if_dirty(conn: &DatabaseConnection, store: &SharedWatchStore) {
    let payload = {
        let mut guard = store.lock().await;
        guard.take_dirty_json(Utc::now())
    };
    let Some(json) = payload else {
        return;
    };
    match app_metadata_service::upsert_value(conn, KEY_FORGE_WATCHES, &json).await {
        Ok(()) => {
            let mut guard = store.lock().await;
            guard.mark_persisted(json);
        }
        Err(e) => {
            tracing::warn!("[forge_watch] failed to persist watches: {e}");
        }
    }
}
