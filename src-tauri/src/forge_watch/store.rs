//! Persistent in-memory store for session-scoped forge watches.
//!
//! Persisted as a single JSON blob in `app_metadata` under
//! [`KEY_FORGE_WATCHES`] (no SeaORM migration required, avoiding upstream
//! migration-order conflicts). Unchanged polls (e.g. HTTP `304 Not Modified`)
//! skip SQLite writes completely via serialized-payload comparison.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::acp::forge_watch::{ForgeWatchKind, ForgeWatchState, ForgeWatchSummary};
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;
use crate::forge::feedback::FeedbackItem;
use crate::forge::github::WatchFeedbackPageState;
use crate::forge::{ForgeCheck, ForgeProvider};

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
    pub etag_status: Option<String>,
    #[serde(default)]
    pub cached_check_runs: Vec<ForgeCheck>,
    #[serde(default)]
    pub cached_check_runs_partial: bool,
    #[serde(default)]
    pub cached_statuses: Vec<ForgeCheck>,
    #[serde(default)]
    pub cached_statuses_partial: bool,
    #[serde(default)]
    pub feedback_page_etags: BTreeMap<String, String>,
    #[serde(default)]
    pub feedback_full_pages: BTreeSet<String>,
}

impl PrWatchSnapshot {
    pub fn feedback_page_state(&self, collection: &str) -> WatchFeedbackPageState {
        let prefix = format!("{collection}:p");
        let mut state = WatchFeedbackPageState::default();
        for (k, v) in &self.feedback_page_etags {
            if let Some(rest) = k.strip_prefix(&prefix) {
                if let Ok(page) = rest.parse::<u32>() {
                    state.etags.insert(page, v.clone());
                }
            }
        }
        for k in &self.feedback_full_pages {
            if let Some(rest) = k.strip_prefix(&prefix) {
                if let Ok(page) = rest.parse::<u32>() {
                    state.full_pages.insert(page);
                }
            }
        }
        state
    }

    pub fn set_feedback_page_state(&mut self, collection: &str, state: WatchFeedbackPageState) {
        let prefix = format!("{collection}:p");
        self.feedback_page_etags
            .retain(|k, _| !k.starts_with(&prefix));
        self.feedback_full_pages
            .retain(|k| !k.starts_with(&prefix));
        for (page, etag) in state.etags {
            self.feedback_page_etags
                .insert(format!("{prefix}{page}"), etag);
        }
        for page in state.full_pages {
            self.feedback_full_pages.insert(format!("{prefix}{page}"));
        }
    }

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
    use std::fmt::Write;
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(16);
    for b in digest.iter().take(8) {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn new_watch_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("fw_{}", &raw[..12])
}

#[derive(Clone, Default)]
pub struct WatchStore {
    pub watches: Vec<StoredForgeWatch>,
    // The single poller stops on an acknowledgement error. Retry only that
    // write, never a second prompt while this process still owns the poller.
    pub(super) pending_ack: Option<(String, Vec<String>)>,
    loaded: bool,
    last_persisted_json: Option<String>,
    /// Per-account rate-limit cooldown until timestamp (in-memory only).
    pub account_cooldowns: HashMap<(String, String, String), DateTime<Utc>>,
}

impl WatchStore {
    pub fn sync_from_db_raw(
        &mut self,
        raw: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<Vec<i32>, DbError> {
        if self.loaded && raw == self.last_persisted_json {
            return Ok(Vec::new());
        }
        let prev_active_by_conv: HashMap<i32, Vec<ForgeWatchSummary>> = {
            let mut map: HashMap<i32, Vec<ForgeWatchSummary>> = HashMap::new();
            for w in &self.watches {
                if w.state == ForgeWatchState::Watching {
                    map.entry(w.conversation_id)
                        .or_default()
                        .push(w.to_summary());
                }
            }
            map
        };
        struct PollClock {
            next_poll_at: Option<DateTime<Utc>>,
            last_checked_at: Option<DateTime<Utc>>,
            updated_at: DateTime<Utc>,
        }
        let prev_clocks: HashMap<String, PollClock> = self
            .watches
            .iter()
            .map(|w| {
                (
                    w.watch_id.clone(),
                    PollClock {
                        next_poll_at: w.next_poll_at,
                        last_checked_at: w.last_checked_at,
                        updated_at: w.updated_at,
                    },
                )
            })
            .collect();

        let mut next_watches = match raw.as_deref() {
            Some(json) => serde_json::from_str::<Vec<StoredForgeWatch>>(json)
                .map_err(|e| DbError::Validation(format!("Invalid forge watch data: {e}")))?,
            None => Vec::new(),
        };

        for item in &mut next_watches {
            if let Some(prev) = prev_clocks.get(&item.watch_id) {
                if prev.updated_at == item.updated_at {
                    item.next_poll_at = prev.next_poll_at;
                    item.last_checked_at = prev.last_checked_at;
                    continue;
                }
            }
            if item.state == ForgeWatchState::Watching {
                item.next_poll_at = Some(now);
            }
        }

        let next_active_by_conv: HashMap<i32, Vec<ForgeWatchSummary>> = {
            let mut map: HashMap<i32, Vec<ForgeWatchSummary>> = HashMap::new();
            for w in &next_watches {
                if w.state == ForgeWatchState::Watching {
                    map.entry(w.conversation_id)
                        .or_default()
                        .push(w.to_summary());
                }
            }
            map
        };

        let mut conv_ids: HashSet<i32> = prev_active_by_conv.keys().copied().collect();
        conv_ids.extend(next_active_by_conv.keys().copied());
        let mut changed_convs: Vec<i32> = conv_ids
            .into_iter()
            .filter(|cid| prev_active_by_conv.get(cid) != next_active_by_conv.get(cid))
            .collect();
        changed_convs.sort_unstable();

        self.watches = next_watches;
        self.loaded = true;
        self.last_persisted_json = raw;
        Ok(changed_convs)
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded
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

    /// True while any watch for `conversation_id` is actively polling or still
    /// holds undelivered wake-up messages awaiting hand-off to the session.
    pub fn is_holding_conversation(&self, conversation_id: i32) -> bool {
        self.watches.iter().any(|w| {
            w.conversation_id == conversation_id
                && (w.state == ForgeWatchState::Watching || !w.pending_wake_messages.is_empty())
        })
    }

    /// Sorted, deduplicated conversation IDs currently held in progress by at
    /// least one active watch or undelivered wake-up message.
    pub fn holding_conversation_ids(&self) -> Vec<i32> {
        let mut ids: Vec<i32> = self
            .watches
            .iter()
            .filter(|w| {
                w.state == ForgeWatchState::Watching || !w.pending_wake_messages.is_empty()
            })
            .map(|w| w.conversation_id)
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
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
    pub fn take_dirty_json(&mut self, now: DateTime<Utc>) -> Result<Option<String>, DbError> {
        self.prune_ended(now);
        let serialized = serde_json::to_string(&self.watches)
            .map_err(|e| DbError::Validation(format!("Cannot encode forge watches: {e}")))?;
        if self.last_persisted_json.as_deref() == Some(serialized.as_str()) {
            return Ok(None);
        }
        Ok(Some(serialized))
    }

    pub fn mark_persisted(&mut self, json: String) {
        self.last_persisted_json = Some(json);
    }
}

pub type SharedWatchStore = Arc<Mutex<WatchStore>>;

pub fn new_shared_store() -> SharedWatchStore {
    Arc::new(Mutex::new(WatchStore::default()))
}

/// Exclusive advisory lock file serializing read-modify-write store mutations
/// across desktop and server processes sharing the same `data_dir`.
async fn acquire_store_lock(data_dir: &Path) -> Result<std::fs::File, DbError> {
    let lock_path = data_dir.join(format!(
        "{}.forge-watch-store.lock",
        crate::db::database_file_name()
    ));
    tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)?;
        file.lock()?;
        Ok(file)
    })
    .await
    .map_err(std::io::Error::other)?
    .map_err(DbError::from)
}

/// Serialize the indexed read with publication of a successful write so an
/// older snapshot cannot overwrite a newer one.
pub async fn refresh_from_db(
    conn: &DatabaseConnection,
    store: &SharedWatchStore,
) -> Result<Vec<i32>, DbError> {
    let mut guard = store.lock().await;
    let raw = app_metadata_service::get_value(conn, KEY_FORGE_WATCHES).await?;
    guard.sync_from_db_raw(raw, Utc::now())
}

/// Never run a mutation against an unreadable snapshot or without the lock.
/// Stage it separately so a failed write (or cancellation during the await)
/// cannot make an uncommitted change visible to the poller or UI.
pub async fn mutate_and_persist<F, R>(
    conn: &DatabaseConnection,
    data_dir: &Path,
    write_gate: &Mutex<()>,
    store: &SharedWatchStore,
    mutate: F,
) -> Result<R, DbError>
where
    F: FnOnce(&mut WatchStore) -> R,
{
    let _gate = write_gate.lock().await;
    let _file_lock = acquire_store_lock(data_dir).await?;
    let mut guard = store.lock().await;
    let raw = app_metadata_service::get_value(conn, KEY_FORGE_WATCHES).await?;
    let now = Utc::now();
    guard.sync_from_db_raw(raw, now)?;
    let mut staged = guard.clone();
    let result = mutate(&mut staged);
    if let Some(json) = staged.take_dirty_json(now)? {
        app_metadata_service::upsert_value(conn, KEY_FORGE_WATCHES, &json).await?;
        staged.mark_persisted(json);
    }
    *guard = staged;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::acp::forge_watch::ForgeWatchRuntimeConfig;
    use crate::acp::manager::ConnectionManager;
    use crate::db::test_helpers::fresh_in_memory_db;
    use crate::forge_watch::{poll, ForgeWatchService};
    use crate::web::event_bridge::EventEmitter;
    use sea_orm::{ConnectionTrait, Database};

    async fn service_with_watch(dir: &Path, watch: StoredForgeWatch) -> ForgeWatchService {
        let db = fresh_in_memory_db().await;
        let json = serde_json::to_string(&[watch]).unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_FORGE_WATCHES, &json)
            .await
            .unwrap();
        let service = ForgeWatchService::new(
            Arc::new(db),
            Arc::new(ConnectionManager::new()),
            EventEmitter::Noop,
            dir.to_path_buf(),
            ForgeWatchRuntimeConfig::new(),
        );
        refresh_from_db(&service.db.conn, &service.store).await.unwrap();
        service
    }

    async fn reject_writes(conn: &DatabaseConnection) {
        conn.execute_unprepared(
            "CREATE TRIGGER reject_writes BEFORE INSERT ON app_metadata
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn read_lock_and_decode_failures_never_apply_a_mutation() {
        let dir = tempfile::tempdir().unwrap();
        let service = service_with_watch(dir.path(), sample_watch("fw", 1, Utc::now())).await;
        let store = &service.store;
        let gate = &service.write_gate;
        let unavailable = Database::connect("sqlite::memory:").await.unwrap(); // No tables.
        assert!(refresh_from_db(&unavailable, store).await.is_err());
        fn never(_: &mut WatchStore) {
            panic!("mutation ran without a valid snapshot");
        }
        assert!(mutate_and_persist(&unavailable, dir.path(), gate, store, never).await.is_err());
        let conn = &service.db.conn;
        let missing_dir = dir.path().join("missing");
        assert!(mutate_and_persist(conn, &missing_dir, gate, store, never).await.is_err());
        app_metadata_service::upsert_value(conn, KEY_FORGE_WATCHES, "{").await.unwrap();
        assert!(service.list_active_for_conversation(1).await.is_err());
        assert!(service.cancel_by_watch_id("fw").await.is_err());
        assert_eq!(store.lock().await.active_count_for(1), 1);
        assert_eq!(
            app_metadata_service::get_value(conn, KEY_FORGE_WATCHES).await.unwrap().as_deref(),
            Some("{")
        );
    }

    #[tokio::test]
    async fn failed_write_leaves_the_committed_watch_and_no_phantom_registration() {
        let dir = tempfile::tempdir().unwrap();
        let service = service_with_watch(dir.path(), sample_watch("fw", 1, Utc::now())).await;
        let conn = &service.db.conn;
        reject_writes(conn).await;
        assert!(service.cancel_by_watch_id("fw").await.is_err());
        let result = mutate_and_persist(
            conn,
            dir.path(),
            &service.write_gate,
            &service.store,
            |guard| guard.watches.push(sample_watch("fw2", 2, Utc::now())),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(service.list_active_for_conversation(1).await.unwrap().len(), 1);
        assert!(service.list_active_for_conversation(2).await.unwrap().is_empty());
        // The same trigger would fail an unnecessary write.
        mutate_and_persist(conn, dir.path(), &service.write_gate, &service.store, |_| {})
            .await
            .unwrap();
        conn.execute_unprepared("DROP TRIGGER reject_writes").await.unwrap();
        assert!(service.cancel_by_watch_id("fw").await.unwrap());
    }

    #[tokio::test]
    async fn not_modified_advances_the_clock_without_writing_or_masking_a_failed_clear() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let delay = Duration::seconds(45);
        let mut watch = sample_watch("fw", 1, now);
        let service = service_with_watch(dir.path(), watch.clone()).await;
        let conn = &service.db.conn;
        reject_writes(conn).await;
        poll::record_not_modified(&service, &watch, now, delay).await.unwrap();
        assert_eq!(service.store.lock().await.watches[0].next_poll_at, Some(now + delay));

        conn.execute_unprepared("DROP TRIGGER reject_writes").await.unwrap();
        watch.last_error = Some("rate limit".into());
        let raw = serde_json::to_string(std::slice::from_ref(&watch)).unwrap();
        app_metadata_service::upsert_value(conn, KEY_FORGE_WATCHES, &raw).await.unwrap();
        refresh_from_db(conn, &service.store).await.unwrap();
        reject_writes(conn).await;
        assert!(poll::record_not_modified(&service, &watch, now, delay).await.is_err());
        assert_eq!(service.store.lock().await.watches[0].last_error, watch.last_error);
        conn.execute_unprepared("DROP TRIGGER reject_writes").await.unwrap();
        poll::record_not_modified(&service, &watch, now, delay).await.unwrap();
        assert!(service.store.lock().await.watches[0].last_error.is_none());
    }

    #[tokio::test]
    async fn failed_acknowledgement_retries_the_write_only() {
        let dir = tempfile::tempdir().unwrap();
        let mut watch = sample_watch("fw", 1, Utc::now());
        watch.state = ForgeWatchState::Ended;
        watch.enqueue_wake("done".into());
        let service = service_with_watch(dir.path(), watch).await;
        let conn = &service.db.conn;
        service.store.lock().await.pending_ack = Some(("fw".into(), vec!["done".into()]));
        reject_writes(conn).await;
        assert!(poll::poller_tick(&service).await.is_err());
        assert!(service.store.lock().await.pending_ack.is_some());
        conn.execute_unprepared("DROP TRIGGER reject_writes").await.unwrap();
        poll::poller_tick(&service).await.unwrap();
        let guard = service.store.lock().await;
        assert!(guard.pending_ack.is_none());
        assert!(guard.watches[0].pending_wake_messages.is_empty());
    }

    fn sample_watch(watch_id: &str, conv_id: i32, updated_at: DateTime<Utc>) -> StoredForgeWatch {
        StoredForgeWatch {
            watch_id: watch_id.into(),
            conversation_id: conv_id,
            folder_id: 1,
            kind: ForgeWatchKind::PullRequest,
            provider: ForgeProvider::GitHub,
            server_host: "github.com".into(),
            api_base: "https://api.github.com".into(),
            account_id: "acc1".into(),
            account_username: "user".into(),
            owner_repo: "owner/repo".into(),
            number_or_run_id: 80,
            url: Some("https://github.com/owner/repo/pull/80".into()),
            title: Some("PR".into()),
            include_bot_comments: true,
            wait_for_checks: true,
            wait_for_reviews: true,
            note: None,
            state: ForgeWatchState::Watching,
            ended_reason: None,
            created_at: updated_at,
            updated_at,
            last_change_at: updated_at,
            last_error: None,
            failures: 0,
            not_found_streak: 0,
            auth_error_notified: false,
            pr_snapshot: Some(PrWatchSnapshot::default()),
            run_snapshot: None,
            pending_wake_messages: Vec::new(),
            next_poll_at: None,
            last_checked_at: None,
        }
    }

    #[test]
    fn sync_from_db_picks_up_external_add_and_cancel_while_keeping_unchanged_clocks() {
        let t0 = Utc::now() - Duration::seconds(120);
        let t1 = t0 + Duration::seconds(60);
        let future_poll = t0 + Duration::seconds(300);

        let mut store = WatchStore::default();
        let mut w1 = sample_watch("fw_1", 10, t0);
        w1.next_poll_at = Some(future_poll);
        w1.last_checked_at = Some(t0);
        let raw_initial = serde_json::to_string(&vec![w1.clone()]).unwrap();
        let changed = store.sync_from_db_raw(Some(raw_initial.clone()), t1).unwrap();
        assert_eq!(changed, vec![10]);

        // Unchanged raw JSON is a strict no-op and preserves poll clock.
        store.watches[0].next_poll_at = Some(future_poll);
        assert!(store.sync_from_db_raw(Some(raw_initial), t1).unwrap().is_empty());
        assert_eq!(store.watches[0].next_poll_at, Some(future_poll));

        // External process registers fw_2 on conv 20 and cancels fw_1 on conv 10.
        let mut w1_cancelled = w1;
        w1_cancelled.state = ForgeWatchState::Ended;
        w1_cancelled.ended_reason = Some("cancelled".into());
        w1_cancelled.updated_at = t1;
        let w2 = sample_watch("fw_2", 20, t1);
        let raw_next = serde_json::to_string(&vec![w1_cancelled, w2]).unwrap();
        let changed = store.sync_from_db_raw(Some(raw_next), t1).unwrap();
        assert_eq!(changed, vec![10, 20]);
        assert_eq!(store.watches[0].state, ForgeWatchState::Ended);
        assert_eq!(store.watches[1].next_poll_at, Some(t1));
    }

    #[test]
    fn feedback_page_state_round_trips_and_prunes_stale_pages() {
        let mut snap = PrWatchSnapshot::default();
        let mut state = WatchFeedbackPageState::default();
        state.etags.insert(1, "\"e1\"".into());
        state.etags.insert(2, "\"e2\"".into());
        state.full_pages.insert(1);
        snap.set_feedback_page_state("reviews", state.clone());
        assert_eq!(snap.feedback_page_state("reviews"), state);

        let mut shrunk = WatchFeedbackPageState::default();
        shrunk.etags.insert(1, "\"e1b\"".into());
        snap.set_feedback_page_state("reviews", shrunk.clone());
        assert_eq!(snap.feedback_page_state("reviews"), shrunk);
        assert!(!snap.feedback_page_etags.contains_key("reviews:p2"));
        assert!(!snap.feedback_full_pages.contains("reviews:p1"));
    }

    #[tokio::test]
    async fn cancel_watch_and_disable_settle_idle_in_progress_conversation() {
        use crate::acp::forge_watch::ForgeWatchConfig;
        use crate::db::entities::conversation::ConversationStatus;
        use crate::db::service::conversation_service;
        use crate::db::test_helpers::seed_folder;
        use crate::models::AgentType;

        let dir = tempfile::tempdir().unwrap();
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/fw-settle").await;
        let conv = conversation_service::create(&db.conn, folder_id, AgentType::Codex, None, None)
            .await
            .unwrap();
        let conv_done =
            conversation_service::create(&db.conn, folder_id, AgentType::Codex, None, None)
                .await
                .unwrap();
        conversation_service::update_status(&db.conn, conv_done.id, ConversationStatus::Completed)
            .await
            .unwrap();

        let now = Utc::now();
        let w1 = sample_watch("fw_a", conv.id, now);
        let mut w2 = sample_watch("fw_b", conv.id, now);
        w2.number_or_run_id = 81;
        let w_done = sample_watch("fw_done", conv_done.id, now);
        let json = serde_json::to_string(&[w1, w2, w_done]).unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_FORGE_WATCHES, &json)
            .await
            .unwrap();

        let config = ForgeWatchRuntimeConfig::new();
        config.set(ForgeWatchConfig { enabled: true }).await;
        let service = ForgeWatchService::new(
            Arc::new(db),
            Arc::new(ConnectionManager::new()),
            EventEmitter::Noop,
            dir.path().to_path_buf(),
            config.clone(),
        );

        // Lazy hydration from DB reports both conversations held while enabled.
        assert!(service.is_holding_conversation_active(conv.id).await);
        assert_eq!(
            service.holding_conversation_ids_active().await,
            vec![conv.id, conv_done.id]
        );

        // Cancelling one of two watches leaves the conversation InProgress.
        assert!(service.cancel_by_watch_id("fw_a").await.unwrap());
        assert_eq!(
            conversation_service::get_by_id(&service.db.conn, conv.id)
                .await
                .unwrap()
                .status,
            "in_progress"
        );

        // Cancelling the last watch while idle settles InProgress -> PendingReview.
        assert!(service.cancel_by_watch_id("fw_b").await.unwrap());
        assert_eq!(
            conversation_service::get_by_id(&service.db.conn, conv.id)
                .await
                .unwrap()
                .status,
            "pending_review"
        );

        // Cancelling a watch on a conversation manually marked Completed must
        // preserve Completed (CAS).
        assert!(service.cancel_by_watch_id("fw_done").await.unwrap());
        assert_eq!(
            conversation_service::get_by_id(&service.db.conn, conv_done.id)
                .await
                .unwrap()
                .status,
            "completed"
        );

        // Re-arm a watch on an InProgress conversation, then disable forge
        // watch in settings: reconcile_after_disabled settles idle rows.
        conversation_service::update_status(&service.db.conn, conv.id, ConversationStatus::InProgress)
            .await
            .unwrap();
        mutate_and_persist(
            &service.db.conn,
            &service.data_dir,
            &service.write_gate,
            &service.store,
            |guard| {
                guard.watches.push(sample_watch("fw_c", conv.id, Utc::now()));
            },
        )
        .await
        .unwrap();
        assert!(service.is_holding_conversation_active(conv.id).await);

        config.set(ForgeWatchConfig { enabled: false }).await;
        assert!(!service.is_holding_conversation_active(conv.id).await);
        service.reconcile_after_disabled().await;
        assert_eq!(
            conversation_service::get_by_id(&service.db.conn, conv.id)
                .await
                .unwrap()
                .status,
            "pending_review"
        );
    }

    #[tokio::test]
    async fn acknowledge_wake_settles_ended_watch_when_idle() {
        use crate::acp::forge_watch::ForgeWatchConfig;
        use crate::db::service::conversation_service;
        use crate::db::test_helpers::seed_folder;
        use crate::models::AgentType;

        let dir = tempfile::tempdir().unwrap();
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/fw-ack").await;
        let conv = conversation_service::create(&db.conn, folder_id, AgentType::Codex, None, None)
            .await
            .unwrap();

        let mut watch = sample_watch("fw_ack", conv.id, Utc::now());
        watch.state = ForgeWatchState::Ended;
        watch.enqueue_wake("merged".into());
        let json = serde_json::to_string(&[watch]).unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_FORGE_WATCHES, &json)
            .await
            .unwrap();

        let config = ForgeWatchRuntimeConfig::new();
        config.set(ForgeWatchConfig { enabled: true }).await;
        let service = ForgeWatchService::new(
            Arc::new(db),
            Arc::new(ConnectionManager::new()),
            EventEmitter::Noop,
            dir.path().to_path_buf(),
            config,
        );
        refresh_from_db(&service.db.conn, &service.store).await.unwrap();

        // Still held while pending_wake_messages is non-empty.
        assert!(service.is_holding_conversation_active(conv.id).await);

        // Once pending_ack flushes and drains the queue while idle, the row
        // settles to pending_review so a fast turn cannot leave it spinning.
        service.store.lock().await.pending_ack = Some(("fw_ack".into(), vec!["merged".into()]));
        poll::poller_tick(&service).await.unwrap();
        assert!(!service.is_holding_conversation_active(conv.id).await);
        assert_eq!(
            conversation_service::get_by_id(&service.db.conn, conv.id)
                .await
                .unwrap()
                .status,
            "pending_review"
        );
    }
}
