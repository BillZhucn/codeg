//! Bounded conversation-detail cache, regular-file checked reads, strong
//! content tokens, and reusable byte-bounded LRU storage.
//!
//! This module intentionally does NOT import `rusqlite`; SQLite-aware header
//! fingerprints live in [`super::sqlite_ro`].
//!
//! ## Platform contract
//!
//! - On **Unix**, cross-call detail/auxiliary caches, patch LRUs, and
//!   [`StrongFileToken`] validation are disabled so unchanged reads never pay
//!   extra validation opens or perturb fault-injection order.
//! - On **Windows**, append-only transcripts use [`StrongFileToken::AppendOnly`]
//!   (full SHA-256 up to 8 KiB, or 4 KiB head + 4 KiB tail above 8 KiB — an
//!   interior-only rewrite of an append-only file larger than 8 KiB that keeps
//!   the exact same size and mtime is outside the append-only assumption).
//!   Mutable sidecars and mutable patch targets ALWAYS use
//!   [`StrongFileToken::ExactContent`].

use std::collections::{BTreeMap, HashMap};
use std::fs::{File, Metadata};
use std::hash::Hash;
use std::io::{ErrorKind, Read};
#[cfg(not(unix))]
use std::io::{Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(not(unix))]
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

#[cfg(not(unix))]
use sha2::{Digest, Sha256};

use crate::models::{AgentType, ConversationDetail};

// Only platforms with validated cross-call detail reuse can benefit from
// waiting. Unix deliberately does not keep those entries.
#[cfg(not(unix))]
pub(super) mod flight;

#[cfg_attr(unix, allow(dead_code))]
pub(crate) const DETAIL_CACHE_MAX_ENTRIES: usize = 16;
#[cfg_attr(unix, allow(dead_code))]
pub(crate) const DETAIL_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
#[cfg_attr(unix, allow(dead_code))]
pub(crate) const DETAIL_CACHE_MAX_ENTRY_BYTES: usize = 32 * 1024 * 1024;

#[cfg(not(unix))]
const APPEND_ONLY_FULL_HASH_LIMIT: u64 = 8 * 1024;
#[cfg(not(unix))]
const APPEND_ONLY_EDGE_BYTES: usize = 4 * 1024;

/// Cache key scoping a parsed [`ConversationDetail`] entry.
#[cfg_attr(unix, allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct DetailCacheKey {
    pub agent_type: AgentType,
    pub primary_path: PathBuf,
    pub conversation_id: String,
    /// Parser-specific display variant (Codex: `Display => 0`, `Fork => 1`;
    /// all other agents: `0`).
    pub variant: u8,
    /// Parser root / home scope so overlapping roots never collide.
    pub scope_key: PathBuf,
}

/// Three-state dependency check result used for fail-closed cache admission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DependencyState<T> {
    Absent,
    Verified(T),
    Unverifiable,
}

impl<T> DependencyState<T> {
    #[allow(dead_code)]
    pub(crate) fn is_verified(&self) -> bool {
        matches!(self, Self::Verified(_))
    }

    #[allow(dead_code)]
    pub(crate) fn is_unverifiable(&self) -> bool {
        matches!(self, Self::Unverifiable)
    }

    #[allow(dead_code)]
    pub(crate) fn verified(&self) -> Option<&T> {
        match self {
            Self::Verified(value) => Some(value),
            Self::Absent | Self::Unverifiable => None,
        }
    }
}

/// Typed read failure so checked cache fills distinguish clean absence from
/// transient I/O errors, non-regular files (FIFOs/dirs), and oversized inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ReadFailure {
    NonRegular,
    Oversized,
    Io(ErrorKind, String),
}

impl ReadFailure {
    pub(crate) fn is_not_found(&self) -> bool {
        matches!(self, Self::Io(ErrorKind::NotFound, _))
    }

    pub(crate) fn into_io_error(self) -> std::io::Error {
        match self {
            Self::NonRegular => {
                std::io::Error::new(ErrorKind::InvalidInput, "path is not a regular file")
            }
            Self::Oversized => {
                std::io::Error::new(ErrorKind::InvalidData, "file exceeds size limit")
            }
            Self::Io(kind, msg) => std::io::Error::new(kind, msg),
        }
    }
}

impl From<std::io::Error> for ReadFailure {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.kind(), err.to_string())
    }
}

/// Stat-only file identity used on Windows warm-hit validation paths (0 file
/// opens, 0 SHA-256 reads).
#[cfg_attr(unix, allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FastFileMeta {
    pub size: u64,
    pub mtime: Option<SystemTime>,
}

/// Content fingerprint used to validate cached entries on Windows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StrongFileToken {
    /// Append-only file fingerprint: full SHA-256 for files `<= 8 KiB`, or
    /// 4 KiB head + 4 KiB tail SHA-256 for files `> 8 KiB`.
    #[cfg_attr(unix, allow(dead_code))]
    AppendOnly {
        size: u64,
        mtime: Option<SystemTime>,
        digest: [u8; 32],
        full_hash: bool,
    },
    /// Exact full-content SHA-256 for mutable sidecars and patch targets.
    #[cfg_attr(unix, allow(dead_code))]
    ExactContent {
        size: u64,
        mtime: Option<SystemTime>,
        digest: [u8; 32],
    },
}

impl StrongFileToken {
    #[cfg_attr(unix, allow(dead_code))]
    pub(crate) fn fast_meta(&self) -> FastFileMeta {
        match self {
            Self::AppendOnly { size, mtime, .. } | Self::ExactContent { size, mtime, .. } => {
                FastFileMeta {
                    size: *size,
                    mtime: *mtime,
                }
            }
        }
    }
}

/// Outcome of reading a mutable sidecar file in a single open.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) enum MutableRead {
    Verified {
        bytes: Vec<u8>,
        token: StrongFileToken,
    },
    Oversized(Vec<u8>),
    Uncached(Vec<u8>),
}

impl MutableRead {
    #[allow(dead_code)]
    pub(crate) fn bytes(&self) -> &[u8] {
        match self {
            Self::Verified { bytes, .. } | Self::Oversized(bytes) | Self::Uncached(bytes) => bytes,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn into_bytes(self) -> Vec<u8> {
        match self {
            Self::Verified { bytes, .. } | Self::Oversized(bytes) | Self::Uncached(bytes) => bytes,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn verified_token(&self) -> Option<&StrongFileToken> {
        match self {
            Self::Verified { token, .. } => Some(token),
            Self::Oversized(_) | Self::Uncached(_) => None,
        }
    }
}

/// Extra lineage/dependency metadata validated on Windows detail-cache hits.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct DetailCacheEntry<M = ()> {
    pub primary_token: StrongFileToken,
    pub detail: ConversationDetail,
    pub metadata: M,
}

/// Reusable exact-order LRU cache bounded by both entry count and heap bytes.
///
/// Entries whose `size_bytes > max_entry_bytes` are silently refused so one
/// huge conversation never evicts the entire working set.
pub struct ByteBoundedLru<K, V> {
    max_entries: usize,
    max_bytes: usize,
    max_entry_bytes: usize,
    total_bytes: usize,
    next_tick: u64,
    map: HashMap<K, (u64, usize, V)>,
    order: BTreeMap<u64, K>,
}

impl<K: Clone + Eq + Hash, V> ByteBoundedLru<K, V> {
    pub fn new(max_entries: usize, max_bytes: usize, max_entry_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            max_entry_bytes,
            total_bytes: 0,
            next_tick: 0,
            map: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    #[allow(dead_code)]
    pub(crate) fn len(&self) -> usize {
        self.map.len()
    }

    #[allow(dead_code)]
    pub(crate) fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    fn alloc_tick(&mut self) -> u64 {
        let tick = self.next_tick;
        self.next_tick = self.next_tick.wrapping_add(1);
        tick
    }

    pub(crate) fn get<Q>(&mut self, key: &Q) -> Option<&V>
    where
        K: std::borrow::Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let (old_tick, cloned_key) = {
            let entry = self.map.get(key)?;
            let old_tick = entry.0;
            let k = self.order.get(&old_tick)?.clone();
            (old_tick, k)
        };
        let new_tick = self.alloc_tick();
        self.order.remove(&old_tick);
        self.order.insert(new_tick, cloned_key);
        if let Some(entry) = self.map.get_mut(key) {
            entry.0 = new_tick;
            Some(&entry.2)
        } else {
            None
        }
    }

    #[allow(dead_code)]
    pub fn get_cloned<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: std::borrow::Borrow<Q>,
        Q: Hash + Eq + ?Sized,
        V: Clone,
    {
        self.get(key).cloned()
    }

    pub fn insert(&mut self, key: K, value: V, size_bytes: usize) -> bool {
        if self.max_entries == 0 || size_bytes > self.max_entry_bytes || size_bytes > self.max_bytes
        {
            return false;
        }
        if let Some((old_tick, old_bytes, _)) = self.map.remove(&key) {
            self.order.remove(&old_tick);
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
        }
        while self.map.len() >= self.max_entries
            || self.total_bytes.saturating_add(size_bytes) > self.max_bytes
        {
            let Some((_, oldest_key)) = self.order.pop_first() else {
                break;
            };
            if let Some((_, evicted_bytes, _)) = self.map.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
            }
        }
        let tick = self.alloc_tick();
        self.order.insert(tick, key.clone());
        self.map.insert(key, (tick, size_bytes, value));
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
        true
    }

    #[allow(dead_code)]
    pub(crate) fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: std::borrow::Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let (old_tick, old_bytes, val) = self.map.remove(key)?;
        self.order.remove(&old_tick);
        self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
        Some(val)
    }

    #[allow(dead_code)]
    pub(crate) fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

/// Typed, metadata-erased Windows detail cache slot stored as `Arc<dyn Any + Send + Sync>`.
#[cfg(not(unix))]
type AnyDetailEntry = Arc<dyn std::any::Any + Send + Sync>;

#[cfg(not(unix))]
fn global_detail_cache() -> &'static Mutex<ByteBoundedLru<DetailCacheKey, AnyDetailEntry>> {
    static CACHE: OnceLock<Mutex<ByteBoundedLru<DetailCacheKey, AnyDetailEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(ByteBoundedLru::new(
            DETAIL_CACHE_MAX_ENTRIES,
            DETAIL_CACHE_MAX_BYTES,
            DETAIL_CACHE_MAX_ENTRY_BYTES,
        ))
    })
}

/// Fetch an `Arc`-wrapped cached entry and immediately release the global
/// mutex so callers run all filesystem validation and cloning lock-free.
#[cfg(not(unix))]
pub(crate) fn global_detail_cache_get<M>(key: &DetailCacheKey) -> Option<Arc<DetailCacheEntry<M>>>
where
    M: 'static + Send + Sync,
{
    let any_entry = {
        let mut guard = global_detail_cache().lock().ok()?;
        guard.get(key).map(Arc::clone)?
    };
    Arc::downcast::<DetailCacheEntry<M>>(any_entry).ok()
}

#[cfg(not(unix))]
pub(crate) fn global_detail_cache_remove(key: &DetailCacheKey) {
    if let Ok(mut guard) = global_detail_cache().lock() {
        guard.remove(key);
    }
}

#[cfg(not(unix))]
pub(crate) fn global_detail_cache_store<M>(
    key: DetailCacheKey,
    entry: DetailCacheEntry<M>,
    estimated_bytes: usize,
) -> bool
where
    M: 'static + Send + Sync,
{
    let Ok(mut guard) = global_detail_cache().lock() else {
        return false;
    };
    guard.insert(key, Arc::new(entry) as AnyDetailEntry, estimated_bytes)
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn global_detail_cache_get<M>(_key: &DetailCacheKey) -> Option<Arc<DetailCacheEntry<M>>>
where
    M: 'static + Send + Sync,
{
    None
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn global_detail_cache_remove(_key: &DetailCacheKey) {}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn global_detail_cache_store<M>(
    _key: DetailCacheKey,
    _entry: DetailCacheEntry<M>,
    _estimated_bytes: usize,
) -> bool
where
    M: 'static + Send + Sync,
{
    false
}

/// Stat-only dependency check (0 file opens, 0 SHA-256 reads).
#[cfg(not(unix))]
pub(crate) fn fast_file_meta(path: &Path) -> DependencyState<FastFileMeta> {
    let meta = match hook_path_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return DependencyState::Absent,
        Err(_) => return DependencyState::Unverifiable,
    };
    if !meta.file_type().is_file() {
        return DependencyState::Unverifiable;
    }
    DependencyState::Verified(FastFileMeta {
        size: meta.len(),
        mtime: meta.modified().ok(),
    })
}

/// Returns `true` iff `path` is a regular file whose `(size, mtime)` matches
/// `expected` (0 file opens, 0 SHA-256 reads).
#[cfg(not(unix))]
pub(crate) fn fast_meta_matches_token(path: &Path, expected: &StrongFileToken) -> bool {
    matches!(
        fast_file_meta(path),
        DependencyState::Verified(live) if live == expected.fast_meta()
    )
}

/// Three-state stat-only match against a cached `StrongFileToken` state.
#[cfg(not(unix))]
pub(crate) fn fast_meta_matches_token_state(
    path: &Path,
    expected: &DependencyState<StrongFileToken>,
) -> bool {
    match expected {
        DependencyState::Absent => matches!(fast_file_meta(path), DependencyState::Absent),
        DependencyState::Verified(tok) => fast_meta_matches_token(path, tok),
        DependencyState::Unverifiable => false,
    }
}

/// Zero-allocation recursive byte estimator for opaque JSON metadata values.
#[cfg_attr(unix, allow(dead_code))]
fn estimate_json_bytes(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Null => 4,
        serde_json::Value::Bool(_) => 5,
        serde_json::Value::Number(n) => n.to_string().len(),
        serde_json::Value::String(s) => s.len() + 2,
        serde_json::Value::Array(items) => {
            2 + items.iter().map(|v| estimate_json_bytes(v) + 1).sum::<usize>()
        }
        serde_json::Value::Object(map) => {
            2 + map
                .iter()
                .map(|(k, v)| k.len() + 4 + estimate_json_bytes(v))
                .sum::<usize>()
        }
    }
}

/// Conservative heap byte estimate for nested [`crate::models::AgentExecutionStats`].
#[cfg_attr(unix, allow(dead_code))]
fn estimate_agent_stats_bytes(stats: &crate::models::AgentExecutionStats) -> usize {
    let mut total = std::mem::size_of_val(stats)
        + stats.agent_type.as_deref().map_or(0, str::len)
        + stats.status.as_deref().map_or(0, str::len)
        + stats.recovered_result.as_deref().map_or(0, str::len)
        + stats.child_session_id.as_deref().map_or(0, str::len);
    for call in &stats.tool_calls {
        total += std::mem::size_of_val(call)
            + call.tool_name.len()
            + call.input_preview.as_deref().map_or(0, str::len)
            + call.output_preview.as_deref().map_or(0, str::len);
    }
    for entry in &stats.timeline {
        total += std::mem::size_of_val(entry)
            + entry.entry_type.len()
            + entry.text.as_deref().map_or(0, str::len);
    }
    total
}

/// Conservative heap size estimate for a [`ConversationDetail`] entry so the
/// bounded LRU enforces its byte budget without expensive serialization.
#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn estimate_detail_bytes(detail: &ConversationDetail) -> usize {
    let mut total = std::mem::size_of::<ConversationDetail>();
    total += detail.summary.id.len();
    total += detail.summary.folder_path.as_deref().map_or(0, str::len);
    total += detail.summary.folder_name.as_deref().map_or(0, str::len);
    total += detail.summary.title.as_deref().map_or(0, str::len);
    total += detail.summary.model.as_deref().map_or(0, str::len);
    total += detail.summary.git_branch.as_deref().map_or(0, str::len);
    for id in &detail.synthetic_timestamp_turn_ids {
        total += std::mem::size_of_val(id) + id.len();
    }
    for turn in &detail.turns {
        total += std::mem::size_of_val(turn)
            + turn.id.len()
            + turn.model.as_deref().map_or(0, str::len)
            + turn.agent_message_id.as_deref().map_or(0, str::len)
            + turn.send_id.as_deref().map_or(0, str::len);
        for ext in &turn.extension_appended {
            total += ext.extension.len() + ext.text.len();
        }
        for block in &turn.blocks {
            total += std::mem::size_of_val(block);
            match block {
                crate::models::ContentBlock::Text { text }
                | crate::models::ContentBlock::Thinking { text } => total += text.len(),
                crate::models::ContentBlock::Image {
                    data,
                    mime_type,
                    uri,
                } => {
                    total += data.len() + mime_type.len() + uri.as_deref().map_or(0, str::len);
                }
                crate::models::ContentBlock::ImageGeneration {
                    revised_prompt,
                    image,
                } => {
                    total += revised_prompt.as_deref().map_or(0, str::len);
                    if let Some(img) = image {
                        total += img.data.len()
                            + img.mime_type.len()
                            + img.uri.as_deref().map_or(0, str::len);
                    }
                }
                crate::models::ContentBlock::ToolUse {
                    tool_use_id,
                    tool_name,
                    input_preview,
                    status,
                    meta,
                } => {
                    total += tool_use_id.as_deref().map_or(0, str::len)
                        + tool_name.len()
                        + input_preview.as_deref().map_or(0, str::len)
                        + status.as_deref().map_or(0, str::len);
                    if let Some(v) = meta {
                        total += estimate_json_bytes(v);
                    }
                }
                crate::models::ContentBlock::ToolResult {
                    tool_use_id,
                    output_preview,
                    agent_stats,
                    images,
                    ..
                } => {
                    total += tool_use_id.as_deref().map_or(0, str::len)
                        + output_preview.as_deref().map_or(0, str::len);
                    if let Some(stats) = agent_stats {
                        total += estimate_agent_stats_bytes(stats);
                    }
                    for img in images {
                        total += img.data.len()
                            + img.mime_type.len()
                            + img.uri.as_deref().map_or(0, str::len);
                    }
                }
                crate::models::ContentBlock::TurnError { message, details } => {
                    total += message.len() + details.as_deref().map_or(0, str::len);
                }
            }
        }
    }
    total
}

#[cfg(test)]
pub(crate) use test_hooks::ReaderTag;

#[cfg(not(test))]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) enum ReaderTag {
    Primary,
    Statistics,
    Patch,
    Index,
    AttributionPhaseA,
    AttributionPhaseB,
    PrimarySqlite,
    SummarySqlite,
    WindowsFingerprint,
    #[default]
    Other,
}

#[inline]
pub(crate) fn with_reader_tag<T, F: FnOnce() -> T>(tag: ReaderTag, f: F) -> T {
    #[cfg(test)]
    {
        test_hooks::with_reader_tag(tag, f)
    }
    #[cfg(not(test))]
    {
        let _ = tag;
        f()
    }
}

/// Shared Unix/Windows test instrumentation hooks so differential tests track
/// `open`, `path_metadata`, `fd_fstat`, and `windows_fingerprint_opens`
/// independently inside ONE global per-path injector.
#[cfg(test)]
#[allow(dead_code)]
pub(crate) mod test_hooks {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::io;
    use std::path::{Path, PathBuf};

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum FaultOp {
        Open,
        DirEnum,
        PathMetadata,
        FdFstat,
    }

    #[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum ReaderTag {
        Primary,
        Statistics,
        Patch,
        Index,
        AttributionPhaseA,
        AttributionPhaseB,
        PrimarySqlite,
        SummarySqlite,
        WindowsFingerprint,
        #[default]
        Other,
    }

    #[derive(Debug, Default, Clone)]
    pub(crate) struct IoCounters {
        pub rollout_tree_walks: usize,
        pub dir_read_calls: usize,
        pub dir_enum_errors: usize,
        pub path_metadata_calls: usize,
        pub fd_fstat_calls: usize,
        pub primary_open_attempts: usize,
        pub statistics_open_attempts: usize,
        pub patch_open_attempts: usize,
        pub index_open_attempts: usize,
        pub attribution_parser_open_attempts: usize,
        pub attribution_lineage_repair_opens: usize,
        pub successful_parser_opens: usize,
        pub primary_sqlite_open_attempts: usize,
        pub summary_sqlite_open_attempts: usize,
        pub windows_fingerprint_opens: usize,
        pub opens_by_path: HashMap<PathBuf, usize>,
        pub phase_a_opens_by_path: HashMap<PathBuf, usize>,
        pub phase_b_opens_by_path: HashMap<PathBuf, usize>,
    }

    impl IoCounters {
        pub(crate) fn attribution_total_physical_opens(&self) -> usize {
            self.attribution_parser_open_attempts + self.attribution_lineage_repair_opens
        }

        pub(crate) fn attribution_opens_for(&self, path: &Path) -> usize {
            self.phase_a_opens_by_path.get(path).copied().unwrap_or(0)
                + self.phase_b_opens_by_path.get(path).copied().unwrap_or(0)
        }

        pub(crate) fn total_physical_opens(&self) -> usize {
            self.primary_open_attempts
                + self.statistics_open_attempts
                + self.patch_open_attempts
                + self.index_open_attempts
                + self.attribution_parser_open_attempts
                + self.attribution_lineage_repair_opens
                + self.primary_sqlite_open_attempts
                + self.summary_sqlite_open_attempts
        }
    }

    pub(crate) type AfterOpenHook = Box<dyn FnOnce()>;
    pub(crate) type BeforeOpenOutcome = (io::Result<()>, Option<AfterOpenHook>);

    #[derive(Default)]
    struct HookState {
        counters: IoCounters,
        reader_tag: ReaderTag,
        /// Per `(path, op)` queued fault decision by 1-based attempt number.
        fault_steps: HashMap<(PathBuf, FaultOpKey), HashMap<usize, io::ErrorKind>>,
        attempt_counts: HashMap<(PathBuf, FaultOpKey), usize>,
        /// Optional callback invoked right after a file open (e.g. atomic rename tests).
        after_open_hooks: HashMap<(PathBuf, usize), AfterOpenHook>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    enum FaultOpKey {
        Open,
        DirEnum,
        PathMetadata,
        FdFstat,
    }

    impl From<FaultOp> for FaultOpKey {
        fn from(op: FaultOp) -> Self {
            match op {
                FaultOp::Open => Self::Open,
                FaultOp::DirEnum => Self::DirEnum,
                FaultOp::PathMetadata => Self::PathMetadata,
                FaultOp::FdFstat => Self::FdFstat,
            }
        }
    }

    thread_local! {
        static STATE: RefCell<Option<HookState>> = const { RefCell::new(None) };
    }

    pub(crate) struct HookGuard;

    impl Drop for HookGuard {
        fn drop(&mut self) {
            STATE.with(|s| {
                *s.borrow_mut() = None;
            });
        }
    }

    pub(crate) fn install() -> HookGuard {
        STATE.with(|s| {
            *s.borrow_mut() = Some(HookState::default());
        });
        HookGuard
    }

    pub(crate) fn snapshot_counters() -> IoCounters {
        STATE.with(|s| {
            s.borrow()
                .as_ref()
                .map(|st| st.counters.clone())
                .unwrap_or_default()
        })
    }

    pub(crate) fn reset_counters() {
        STATE.with(|s| {
            if let Some(st) = s.borrow_mut().as_mut() {
                st.counters = IoCounters::default();
            }
        });
    }

    pub(crate) fn inject_fault(path: &Path, op: FaultOp, attempt_1based: usize, kind: io::ErrorKind) {
        STATE.with(|s| {
            if let Some(st) = s.borrow_mut().as_mut() {
                st.fault_steps
                    .entry((path.to_path_buf(), op.into()))
                    .or_default()
                    .insert(attempt_1based, kind);
            }
        });
    }

    pub(crate) fn on_after_open<F: FnOnce() + 'static>(path: &Path, attempt_1based: usize, f: F) {
        STATE.with(|s| {
            if let Some(st) = s.borrow_mut().as_mut() {
                st.after_open_hooks
                    .insert((path.to_path_buf(), attempt_1based), Box::new(f));
            }
        });
    }

    pub(crate) fn with_reader_tag<T, F: FnOnce() -> T>(tag: ReaderTag, f: F) -> T {
        let prev = STATE.with(|s| {
            s.borrow_mut().as_mut().map(|st| {
                let old = st.reader_tag;
                st.reader_tag = tag;
                old
            })
        });
        let out = f();
        if let Some(old) = prev {
            STATE.with(|s| {
                if let Some(st) = s.borrow_mut().as_mut() {
                    st.reader_tag = old;
                }
            });
        }
        out
    }

    pub(crate) fn record_tree_walk() {
        STATE.with(|s| {
            if let Some(st) = s.borrow_mut().as_mut() {
                st.counters.rollout_tree_walks += 1;
            }
        });
    }

    pub(crate) fn record_dir_enum(path: &Path) -> io::Result<()> {
        STATE.with(|s| {
            let mut borrow = s.borrow_mut();
            let Some(st) = borrow.as_mut() else {
                return Ok(());
            };
            st.counters.dir_read_calls += 1;
            let key = (path.to_path_buf(), FaultOpKey::DirEnum);
            let n = st.attempt_counts.entry(key.clone()).or_insert(0);
            *n += 1;
            if let Some(&kind) = st.fault_steps.get(&key).and_then(|m| m.get(n)) {
                st.counters.dir_enum_errors += 1;
                return Err(io::Error::new(kind, "injected dir_enum fault"));
            }
            Ok(())
        })
    }

    pub(crate) fn check_path_metadata(path: &Path) -> io::Result<()> {
        STATE.with(|s| {
            let mut borrow = s.borrow_mut();
            let Some(st) = borrow.as_mut() else {
                return Ok(());
            };
            st.counters.path_metadata_calls += 1;
            let key = (path.to_path_buf(), FaultOpKey::PathMetadata);
            let n = st.attempt_counts.entry(key.clone()).or_insert(0);
            *n += 1;
            if let Some(&kind) = st.fault_steps.get(&key).and_then(|m| m.get(n)) {
                return Err(io::Error::new(kind, "injected path_metadata fault"));
            }
            Ok(())
        })
    }

    pub(crate) fn check_fd_fstat(path: &Path) -> io::Result<()> {
        STATE.with(|s| {
            let mut borrow = s.borrow_mut();
            let Some(st) = borrow.as_mut() else {
                return Ok(());
            };
            st.counters.fd_fstat_calls += 1;
            let key = (path.to_path_buf(), FaultOpKey::FdFstat);
            let n = st.attempt_counts.entry(key.clone()).or_insert(0);
            *n += 1;
            if let Some(&kind) = st.fault_steps.get(&key).and_then(|m| m.get(n)) {
                return Err(io::Error::new(kind, "injected fd_fstat fault"));
            }
            Ok(())
        })
    }

    pub(crate) fn before_open(path: &Path, explicit_tag: Option<ReaderTag>) -> BeforeOpenOutcome {
        STATE.with(|s| {
            let mut borrow = s.borrow_mut();
            let Some(st) = borrow.as_mut() else {
                return (Ok(()), None);
            };
            let tag = explicit_tag.unwrap_or(st.reader_tag);
            match tag {
                ReaderTag::Primary => st.counters.primary_open_attempts += 1,
                ReaderTag::Statistics => st.counters.statistics_open_attempts += 1,
                ReaderTag::Patch => st.counters.patch_open_attempts += 1,
                ReaderTag::Index => st.counters.index_open_attempts += 1,
                ReaderTag::AttributionPhaseA => {
                    st.counters.attribution_parser_open_attempts += 1;
                    *st.counters.phase_a_opens_by_path.entry(path.to_path_buf()).or_insert(0) += 1;
                }
                ReaderTag::AttributionPhaseB => {
                    st.counters.attribution_lineage_repair_opens += 1;
                    *st.counters.phase_b_opens_by_path.entry(path.to_path_buf()).or_insert(0) += 1;
                }
                ReaderTag::PrimarySqlite => st.counters.primary_sqlite_open_attempts += 1,
                ReaderTag::SummarySqlite => st.counters.summary_sqlite_open_attempts += 1,
                ReaderTag::WindowsFingerprint => st.counters.windows_fingerprint_opens += 1,
                ReaderTag::Other => {}
            }
            if tag != ReaderTag::WindowsFingerprint {
                *st.counters.opens_by_path.entry(path.to_path_buf()).or_insert(0) += 1;
            }

            let key = (path.to_path_buf(), FaultOpKey::Open);
            let n = st.attempt_counts.entry(key.clone()).or_insert(0);
            *n += 1;
            let attempt = *n;
            if let Some(&kind) = st.fault_steps.get(&key).and_then(|m| m.get(&attempt)) {
                return (Err(io::Error::new(kind, "injected open fault")), None);
            }
            let after = st.after_open_hooks.remove(&(path.to_path_buf(), attempt));
            (Ok(()), after)
        })
    }

    pub(crate) fn record_open_success() {
        STATE.with(|s| {
            if let Some(st) = s.borrow_mut().as_mut() {
                st.counters.successful_parser_opens += 1;
            }
        });
    }
}

pub(crate) fn hook_path_metadata(path: &Path) -> std::io::Result<Metadata> {
    #[cfg(test)]
    test_hooks::check_path_metadata(path)?;
    std::fs::metadata(path)
}

#[allow(dead_code)]
pub(crate) fn hook_symlink_metadata(path: &Path) -> std::io::Result<Metadata> {
    #[cfg(test)]
    test_hooks::check_path_metadata(path)?;
    std::fs::symlink_metadata(path)
}

pub(crate) fn hook_fd_fstat(file: &File, path: &Path) -> std::io::Result<Metadata> {
    #[cfg(not(test))]
    let _ = path;
    #[cfg(test)]
    test_hooks::check_fd_fstat(path)?;
    file.metadata()
}

/// Run `fd_fstat` on an already-open descriptor, retrying ONCE on transient
/// error (0 extra file opens) before failing closed.
pub(crate) fn fd_fstat_retry_once(file: &File, path: &Path) -> std::io::Result<Metadata> {
    match hook_fd_fstat(file, path) {
        Ok(meta) => Ok(meta),
        Err(_) => hook_fd_fstat(file, path),
    }
}

/// Open `path` read-only with regular-file verification and zero FIFO blocking
/// on Unix (`O_NONBLOCK | O_CLOEXEC` + retry-once `fd_fstat` on the open fd).
pub(crate) fn open_checked_regular_file(path: &Path) -> Result<(File, Metadata), ReadFailure> {
    #[cfg(test)]
    let after_hook = {
        let (res, hook) = test_hooks::before_open(path, None);
        res?;
        hook
    };

    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)?
    };
    #[cfg(not(unix))]
    let file = {
        let pre = hook_path_metadata(path)?;
        if !pre.file_type().is_file() {
            return Err(ReadFailure::NonRegular);
        }
        File::open(path)?
    };

    #[cfg(test)]
    {
        test_hooks::record_open_success();
        if let Some(hook) = after_hook {
            hook();
        }
    }

    let meta = fd_fstat_retry_once(&file, path)?;
    if !meta.file_type().is_file() {
        return Err(ReadFailure::NonRegular);
    }
    Ok((file, meta))
}

/// Open `path` as a checked regular file and read its bytes, refusing files
/// larger than `max_bytes` when specified.
pub(crate) fn read_checked_regular_file_bytes(
    path: &Path,
    max_bytes: Option<usize>,
) -> Result<Vec<u8>, ReadFailure> {
    let (file, meta) = open_checked_regular_file(path)?;
    if max_bytes.is_some_and(|limit| meta.len() > limit as u64) {
        return Err(ReadFailure::Oversized);
    }
    let mut bytes = Vec::new();
    match max_bytes {
        Some(limit) => {
            file.take((limit as u64).saturating_add(1))
                .read_to_end(&mut bytes)?;
            if bytes.len() > limit {
                return Err(ReadFailure::Oversized);
            }
        }
        None => {
            let mut reader = file;
            reader.read_to_end(&mut bytes)?;
        }
    }
    Ok(bytes)
}

/// Read a mutable sidecar file in a single open, enforcing `max_bytes` BEFORE
/// reading file contents and bounding the read in case the file grows mid-read.
///
/// - Unix: returns [`MutableRead::Oversized`] when `> max_bytes`, or
///   [`MutableRead::Uncached`] otherwise (1 open, zero validation hashing).
/// - Windows: returns [`MutableRead::Oversized`] when `> max_bytes`,
///   [`MutableRead::Verified`] with an exact SHA-256 token when stable, or
///   [`MutableRead::Uncached`] on concurrent drift.
#[allow(dead_code)]
pub(crate) fn read_mutable_bytes(path: &Path, max_bytes: usize) -> Result<MutableRead, ReadFailure> {
    let (mut file, meta_before) = open_checked_regular_file(path)?;
    if meta_before.len() > max_bytes as u64 {
        return Ok(MutableRead::Oversized(Vec::new()));
    }

    let mut bytes = Vec::new();
    file.by_ref()
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Ok(MutableRead::Oversized(Vec::new()));
    }

    #[cfg(unix)]
    {
        Ok(MutableRead::Uncached(bytes))
    }

    #[cfg(not(unix))]
    {
        let meta_after = fd_fstat_retry_once(&file, path)?;
        let before_key = (meta_before.len(), meta_before.modified().ok());
        let after_key = (meta_after.len(), meta_after.modified().ok());
        if before_key != after_key || bytes.len() as u64 != meta_after.len() {
            return Ok(MutableRead::Uncached(bytes));
        }
        let token = exact_token_from_bytes(&bytes, meta_after.len(), meta_after.modified().ok());
        Ok(MutableRead::Verified { bytes, token })
    }
}

/// Build an append-only token from already-read bytes without reopening,
/// matching [`strong_file_token_append_only`] bit-for-bit. Returns `None` if
/// `bytes.len() as u64 != size`.
#[cfg(not(unix))]
pub(crate) fn append_only_token_from_bytes(
    bytes: &[u8],
    size: u64,
    mtime: Option<SystemTime>,
) -> Option<StrongFileToken> {
    if bytes.len() as u64 != size {
        return None;
    }
    let (digest, full_hash) = if size <= APPEND_ONLY_FULL_HASH_LIMIT {
        (Sha256::digest(bytes).into(), true)
    } else {
        let mut hasher = Sha256::new();
        hasher.update(size.to_le_bytes());
        hasher.update(&bytes[..APPEND_ONLY_EDGE_BYTES]);
        hasher.update(&bytes[bytes.len() - APPEND_ONLY_EDGE_BYTES..]);
        (hasher.finalize().into(), false)
    };
    Some(StrongFileToken::AppendOnly {
        size,
        mtime,
        digest,
        full_hash,
    })
}

/// Build an exact-content token from already-read bytes without reopening.
#[cfg(not(unix))]
#[allow(dead_code)]
pub(crate) fn exact_token_from_bytes(
    bytes: &[u8],
    size: u64,
    mtime: Option<SystemTime>,
) -> StrongFileToken {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    StrongFileToken::ExactContent {
        size,
        mtime,
        digest,
    }
}

/// Compute a [`StrongFileToken`] for an append-only file.
///
/// Always returns [`DependencyState::Unverifiable`] with 0 opens on Unix.
#[allow(dead_code)]
pub(crate) fn strong_file_token_append_only(path: &Path) -> DependencyState<StrongFileToken> {
    #[cfg(unix)]
    {
        let _ = path;
        DependencyState::Unverifiable
    }
    #[cfg(not(unix))]
    {
        let meta_before = match hook_path_metadata(path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return DependencyState::Absent,
            Err(_) => return DependencyState::Unverifiable,
        };
        if !meta_before.file_type().is_file() {
            return DependencyState::Unverifiable;
        }
        let (mut file, fd_before) = match open_checked_regular_file_tagged_fp(path) {
            Ok(pair) => pair,
            Err(ReadFailure::Io(ErrorKind::NotFound, _)) => return DependencyState::Absent,
            Err(_) => return DependencyState::Unverifiable,
        };
        let size = fd_before.len();
        let mtime = fd_before.modified().ok();
        let (digest, full_hash) = if size <= APPEND_ONLY_FULL_HASH_LIMIT {
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 8192];
            loop {
                match file.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => hasher.update(&buf[..n]),
                    Err(_) => return DependencyState::Unverifiable,
                }
            }
            (hasher.finalize().into(), true)
        } else {
            let mut head = [0u8; APPEND_ONLY_EDGE_BYTES];
            let mut tail = [0u8; APPEND_ONLY_EDGE_BYTES];
            if file.read_exact(&mut head).is_err() {
                return DependencyState::Unverifiable;
            }
            if file
                .seek(SeekFrom::Start(size - APPEND_ONLY_EDGE_BYTES as u64))
                .is_err()
            {
                return DependencyState::Unverifiable;
            }
            if file.read_exact(&mut tail).is_err() {
                return DependencyState::Unverifiable;
            }
            let mut hasher = Sha256::new();
            hasher.update(size.to_le_bytes());
            hasher.update(head);
            hasher.update(tail);
            (hasher.finalize().into(), false)
        };
        let Ok(fd_after) = fd_fstat_retry_once(&file, path) else {
            return DependencyState::Unverifiable;
        };
        if (fd_after.len(), fd_after.modified().ok()) != (size, mtime) {
            return DependencyState::Unverifiable;
        }
        DependencyState::Verified(StrongFileToken::AppendOnly {
            size,
            mtime,
            digest,
            full_hash,
        })
    }
}

/// Compute an exact full-content [`StrongFileToken`] for a mutable sidecar or
/// mutable patch target. Always returns [`DependencyState::Unverifiable`] with
/// 0 opens on Unix.
#[allow(dead_code)]
pub(crate) fn strong_file_token_exact(path: &Path) -> DependencyState<StrongFileToken> {
    #[cfg(unix)]
    {
        let _ = path;
        DependencyState::Unverifiable
    }
    #[cfg(not(unix))]
    {
        let meta_before = match hook_path_metadata(path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return DependencyState::Absent,
            Err(_) => return DependencyState::Unverifiable,
        };
        if !meta_before.file_type().is_file() {
            return DependencyState::Unverifiable;
        }
        let (mut file, fd_before) = match open_checked_regular_file_tagged_fp(path) {
            Ok(pair) => pair,
            Err(ReadFailure::Io(ErrorKind::NotFound, _)) => return DependencyState::Absent,
            Err(_) => return DependencyState::Unverifiable,
        };
        let size = fd_before.len();
        let mtime = fd_before.modified().ok();
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 8192];
        loop {
            match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => hasher.update(&buf[..n]),
                Err(_) => return DependencyState::Unverifiable,
            }
        }
        let Ok(fd_after) = fd_fstat_retry_once(&file, path) else {
            return DependencyState::Unverifiable;
        };
        if (fd_after.len(), fd_after.modified().ok()) != (size, mtime) {
            return DependencyState::Unverifiable;
        }
        DependencyState::Verified(StrongFileToken::ExactContent {
            size,
            mtime,
            digest: hasher.finalize().into(),
        })
    }
}

#[cfg(not(unix))]
fn open_checked_regular_file_tagged_fp(path: &Path) -> Result<(File, Metadata), ReadFailure> {
    #[cfg(test)]
    let after_hook = {
        let (res, hook) =
            test_hooks::before_open(path, Some(test_hooks::ReaderTag::WindowsFingerprint));
        res?;
        hook
    };
    let file = File::open(path)?;
    #[cfg(test)]
    {
        if let Some(hook) = after_hook {
            hook();
        }
    }
    let meta = fd_fstat_retry_once(&file, path)?;
    if !meta.file_type().is_file() {
        return Err(ReadFailure::NonRegular);
    }
    Ok((file, meta))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_bounded_lru_evicts_lru_and_refuses_oversized_entry() {
        let mut lru: ByteBoundedLru<String, Vec<u8>> = ByteBoundedLru::new(2, 100, 60);
        assert!(lru.insert("a".to_string(), vec![1; 40], 40));
        assert!(lru.insert("b".to_string(), vec![2; 40], 40));
        assert_eq!(lru.total_bytes(), 80);
        // Oversized entry must be refused without evicting `a` or `b`.
        assert!(!lru.insert("huge".to_string(), vec![9; 70], 70));
        assert_eq!(lru.len(), 2);
        // Touch `a` so `b` becomes LRU.
        assert_eq!(lru.get("a").map(Vec::len), Some(40));
        // Inserting `c` evicts `b` first.
        assert!(lru.insert("c".to_string(), vec![3; 40], 40));
        assert!(lru.get("b").is_none());
        assert!(lru.get("a").is_some());
        assert!(lru.get("c").is_some());
        assert_eq!(lru.total_bytes(), 80);
    }

    #[test]
    fn fd_fstat_retry_once_recovers_without_extra_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.txt");
        std::fs::write(&path, b"hello").unwrap();

        let _guard = test_hooks::install();
        test_hooks::inject_fault(
            &path,
            test_hooks::FaultOp::FdFstat,
            1,
            ErrorKind::Interrupted,
        );
        let bytes = read_checked_regular_file_bytes(&path, Some(1024)).expect("retry recovers");
        assert_eq!(bytes, b"hello");
        let counters = test_hooks::snapshot_counters();
        assert_eq!(counters.fd_fstat_calls, 2);
        assert_eq!(counters.opens_by_path.get(&path).copied().unwrap_or(0), 1);
    }

    #[cfg(not(unix))]
    #[test]
    fn exact_content_token_catches_interior_rewrite_above_8kib_with_same_size_and_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("patch-target.txt");
        let mut content = [b'a'; 16 * 1024];
        let sentinel_time =
            SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        std::fs::write(&path, content).unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(sentinel_time).unwrap();
        drop(f);

        let tok_append_1 = strong_file_token_append_only(&path);
        let tok_exact_1 = strong_file_token_exact(&path);
        assert!(tok_append_1.is_verified());
        assert!(tok_exact_1.is_verified());

        // Flip bytes strictly in the middle while preserving exact size & mtime.
        content[8 * 1024] = b'Z';
        std::fs::write(&path, content).unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(sentinel_time).unwrap();
        drop(f);

        let tok_append_2 = strong_file_token_append_only(&path);
        let tok_exact_2 = strong_file_token_exact(&path);
        assert_eq!(
            tok_append_1, tok_append_2,
            "append-only edge token only hashes 4 KiB head + 4 KiB tail above 8 KiB"
        );
        assert_ne!(
            tok_exact_1, tok_exact_2,
            "exact-content token must catch interior-only rewrite above 8 KiB"
        );

        let read = read_mutable_bytes(&path, 64 * 1024).unwrap();
        assert_eq!(read.verified_token(), tok_exact_2.verified());
    }

    #[cfg(not(unix))]
    #[test]
    fn append_only_token_from_bytes_matches_disk_helper() {
        let dir = tempfile::tempdir().unwrap();
        for len in [512usize, 8192, 16384] {
            let path = dir.path().join(format!("f-{len}.jsonl"));
            let data: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
            std::fs::write(&path, &data).unwrap();
            let meta = std::fs::metadata(&path).unwrap();
            let from_bytes = append_only_token_from_bytes(&data, meta.len(), meta.modified().ok())
                .expect("matching length");
            let from_disk = strong_file_token_append_only(&path);
            assert_eq!(from_disk, DependencyState::Verified(from_bytes));
        }
        assert!(append_only_token_from_bytes(b"abc", 4, None).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn unix_strong_tokens_and_detail_cache_are_disabled_with_zero_opens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f.jsonl");
        std::fs::write(&path, b"hello").unwrap();
        let _guard = test_hooks::install();
        assert_eq!(
            strong_file_token_append_only(&path),
            DependencyState::Unverifiable
        );
        assert_eq!(strong_file_token_exact(&path), DependencyState::Unverifiable);
        let counters = test_hooks::snapshot_counters();
        assert_eq!(counters.total_physical_opens(), 0);
        assert_eq!(counters.windows_fingerprint_opens, 0);
    }

    #[cfg(not(unix))]
    #[test]
    fn estimate_detail_bytes_includes_nested_agent_stats() {
        let make_detail = |agent_stats: Option<crate::models::AgentExecutionStats>| {
            crate::models::ConversationDetail {
                summary: crate::models::ConversationSummary {
                    id: "s1".to_string(),
                    agent_type: AgentType::ClaudeCode,
                    folder_path: None,
                    folder_name: None,
                    title: None,
                    started_at: chrono::Utc::now(),
                    ended_at: None,
                    message_count: 1,
                    model: None,
                    git_branch: None,
                    parent_id: None,
                    parent_tool_use_id: None,
                    delegation_call_id: None,
                    external_session_kind: None,
                },
                turns: vec![crate::models::MessageTurn {
                    id: "t1".to_string(),
                    role: crate::models::TurnRole::Assistant,
                    blocks: vec![crate::models::ContentBlock::ToolResult {
                        tool_use_id: Some("tu1".to_string()),
                        output_preview: None,
                        is_error: false,
                        exit_code: None,
                        agent_stats,
                        images: Vec::new(),
                    }],
                    timestamp: chrono::Utc::now(),
                    usage: None,
                    duration_ms: None,
                    model: None,
                    completed_at: None,
                    agent_message_id: None,
                    send_id: None,
                    extension_appended: Vec::new(),
                }],
                session_stats: None,
                transcript_watermark: None,
                synthetic_timestamp_turn_ids: Vec::new(),
            }
        };

        let base = estimate_detail_bytes(&make_detail(None));
        let large_text = "x".repeat(4096);
        let with_stats = estimate_detail_bytes(&make_detail(Some(
            crate::models::AgentExecutionStats {
                agent_type: Some("research".to_string()),
                recovered_result: Some(large_text.clone()),
                tool_calls: vec![crate::models::AgentToolCall {
                    tool_name: "read".to_string(),
                    input_preview: Some(large_text.clone()),
                    output_preview: Some(large_text.clone()),
                    is_error: false,
                }],
                timeline: vec![crate::models::AgentTimelineEntry {
                    entry_type: "text".to_string(),
                    text: Some(large_text),
                    child_index: None,
                }],
                ..Default::default()
            },
        )));
        assert!(with_stats >= base + 16 * 1024);
    }

    #[test]
    fn read_mutable_bytes_enforces_max_bytes_before_reading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("oversized.bin");
        std::fs::write(&path, [b'x'; 2048]).unwrap();
        let read = read_mutable_bytes(&path, 1024).expect("returns Oversized cleanly");
        assert!(matches!(read, MutableRead::Oversized(ref bytes) if bytes.is_empty()));
    }
}
