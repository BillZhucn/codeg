//! On-demand conversation content search backing `search_conversation_contents`.
//!
//! Designed to avoid new database migrations and protect SSDs:
//!   * Tier 1 queries the existing `personal_agent_history_fts` /
//!     `personal_agent_history_doc` index (`source = 'session'`) for any
//!     conversation whose cursor stamp matches its current `updated_at`.
//!   * Tier 2 performs a bounded on-demand scan over unindexed/stale
//!     candidates (newest first, capped count, bounded concurrency, wall-clock
//!     time budget) backed by a process-local 16 MB LRU text cache keyed by
//!     `(conversation_id, updated_at_millis, external_id)`. Transcript reads go
//!     through `get_folder_conversation_core`, reusing its `detail_cache` and
//!     `sqlite_ro::with_read_tx` guardrails.
//!
//! Both tiers match the same body contract: all user text blocks plus each
//! assistant turn's final answer (`personal_agent::history::last_answer`), so
//! hits stay consistent before and after background indexing.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures::stream::{self, StreamExt};
use sea_orm::{
    ColumnTrait, DbBackend, EntityTrait, FromQueryResult, QueryFilter, Statement, Value,
};
use serde::Serialize;

use crate::app_error::AppCommandError;
use crate::db::entities::conversation;
use crate::db::entities::personal_agent_history_cursor as history_cursor;
use crate::db::entities::personal_agent_history_doc as history_doc;
use crate::db::service::conversation_service;
use crate::db::service::personal_agent_history_service::SESSION;
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::models::conversation::DbConversationSummary;
use crate::models::message::{ContentBlock, MessageTurn, TurnRole};

/// Hard ceiling on query length (characters).
const MAX_QUERY_CHARS: usize = 200;
/// Default number of content-search hits returned.
const DEFAULT_LIMIT: usize = 30;
/// Hard ceiling on returned content-search hits.
const MAX_LIMIT: usize = 50;
/// Maximum number of unindexed/stale conversations scanned on disk per search.
const MAX_ON_DEMAND_CANDIDATES: usize = 120;
/// Soft wall-clock budget for Tier 2 on-demand transcript scanning.
const ON_DEMAND_TIME_BUDGET: Duration = Duration::from_secs(2);
/// Number of conversations parsed concurrently per batch during Tier 2.
const PARSE_CONCURRENCY: usize = 4;
/// Per-turn character limit stored in the in-memory text cache.
const MAX_CACHED_TURN_CHARS: usize = 8_000;
/// Per-conversation byte limit stored in the in-memory text cache.
const MAX_CACHED_CONV_BYTES: usize = 64 * 1024;
/// Total byte budget of the process-local LRU text cache (16 MB).
const SEARCH_TEXT_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Highlight open/close markers matching `personal_agent::history`.
const MARK_OPEN: char = '\u{2}';
const MARK_CLOSE: char = '\u{3}';

#[derive(Debug, Clone, Default)]
pub struct SearchConversationContentsOptions {
    pub query: String,
    pub folder_ids: Option<Vec<i32>>,
    pub agent_type: Option<AgentType>,
    pub include_children: bool,
    pub exclude_conversation_ids: Vec<i32>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConversationContentSearchHit {
    pub conversation: DbConversationSummary,
    pub excerpt: String,
    /// Normalized speaker role: `"user"` or `"assistant"`.
    pub role: String,
    pub match_count: u32,
    pub parent_title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConversationContentSearchResult {
    pub hits: Vec<ConversationContentSearchHit>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
struct CachedTurnText {
    role: &'static str,
    text: String,
}

type CacheKey = (i32, i64, Option<String>);

struct CacheEntry {
    turns: Arc<Vec<CachedTurnText>>,
    bytes: usize,
    seq: u64,
}

#[derive(Default)]
struct SearchTextCache {
    next_seq: u64,
    total_bytes: usize,
    entries: HashMap<CacheKey, CacheEntry>,
    lru: BTreeMap<u64, CacheKey>,
}

impl SearchTextCache {
    fn entry_bytes(key: &CacheKey, turns: &[CachedTurnText]) -> usize {
        let turns_bytes: usize = turns.iter().map(|t| t.text.len() + 16).sum();
        let key_bytes = key.2.as_ref().map_or(0, String::len) + 64;
        turns_bytes.saturating_add(key_bytes)
    }

    fn get(&mut self, key: &CacheKey) -> Option<Arc<Vec<CachedTurnText>>> {
        let entry = self.entries.get_mut(key)?;
        self.lru.remove(&entry.seq);
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        entry.seq = seq;
        self.lru.insert(seq, key.clone());
        Some(Arc::clone(&entry.turns))
    }

    fn insert(&mut self, key: CacheKey, turns: Arc<Vec<CachedTurnText>>) {
        let bytes = Self::entry_bytes(&key, &turns);
        if bytes > SEARCH_TEXT_CACHE_MAX_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.lru.remove(&old.seq);
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(
            key.clone(),
            CacheEntry {
                turns,
                bytes,
                seq,
            },
        );
        self.lru.insert(seq, key);
        self.evict_over_budget();
    }

    fn evict_over_budget(&mut self) {
        while self.total_bytes > SEARCH_TEXT_CACHE_MAX_BYTES {
            let Some((_, oldest_key)) = self.lru.pop_first() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
        }
    }
}

fn search_text_cache() -> &'static Mutex<SearchTextCache> {
    static CACHE: OnceLock<Mutex<SearchTextCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(SearchTextCache::default()))
}

fn cache_get(key: &CacheKey) -> Option<Arc<Vec<CachedTurnText>>> {
    search_text_cache().lock().ok()?.get(key)
}

fn cache_insert(key: CacheKey, turns: Arc<Vec<CachedTurnText>>) {
    if let Ok(mut cache) = search_text_cache().lock() {
        cache.insert(key, turns);
    }
}

fn truncate_chars_in_place(text: &mut String, max_chars: usize) {
    if let Some((byte_idx, _)) = text.char_indices().nth(max_chars) {
        text.truncate(byte_idx);
    }
}

fn extract_cached_turns(turns: &[MessageTurn]) -> Vec<CachedTurnText> {
    let mut kept = Vec::new();
    let mut total_bytes = 0usize;
    // Walk newest-first so large transcripts retain their most recent turns.
    for turn in turns.iter().rev() {
        let (role, mut text) = match turn.role {
            TurnRole::User => {
                let mut combined = String::new();
                for block in &turn.blocks {
                    if let ContentBlock::Text { text: part } = block {
                        let trimmed = part.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if !combined.is_empty() {
                            combined.push('\n');
                        }
                        combined.push_str(trimmed);
                    }
                }
                truncate_chars_in_place(&mut combined, MAX_CACHED_TURN_CHARS);
                ("user", combined)
            }
            // Match `personal_agent::history::session_docs`, which indexes
            // `last_answer(turn)` for assistant turns, so hits remain
            // consistent before and after background indexing.
            TurnRole::Assistant => {
                let mut answer = crate::personal_agent::history::last_answer(turn);
                truncate_chars_in_place(&mut answer, MAX_CACHED_TURN_CHARS);
                ("assistant", answer)
            }
            TurnRole::System => continue,
        };
        if text.is_empty() {
            continue;
        }
        let next_bytes = total_bytes.saturating_add(text.len());
        if next_bytes > MAX_CACHED_CONV_BYTES {
            if kept.is_empty() {
                let budget = MAX_CACHED_CONV_BYTES.min(text.len());
                let mut safe = budget;
                while safe > 0 && !text.is_char_boundary(safe) {
                    safe -= 1;
                }
                text.truncate(safe);
                if !text.is_empty() {
                    kept.push(CachedTurnText { role, text });
                }
            }
            break;
        }
        total_bytes = next_bytes;
        kept.push(CachedTurnText { role, text });
    }
    kept.reverse();
    kept
}

fn query_terms(raw: &str) -> Vec<String> {
    let clipped: String = raw.trim().chars().take(MAX_QUERY_CHARS).collect();
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for piece in clipped.split_whitespace() {
        let lower = piece.to_lowercase();
        if lower.is_empty() || !seen.insert(lower) {
            continue;
        }
        terms.push(piece.to_string());
    }
    terms
}

struct FoldedText {
    orig_ranges: Vec<(usize, usize)>,
    lower_chars: Vec<char>,
    lower_to_orig_char: Vec<usize>,
}

impl FoldedText {
    fn new(body: &str) -> Self {
        let mut orig_ranges = Vec::new();
        let mut lower_chars = Vec::new();
        let mut lower_to_orig_char = Vec::new();
        for (char_idx, (byte_idx, ch)) in body.char_indices().enumerate() {
            orig_ranges.push((byte_idx, byte_idx + ch.len_utf8()));
            for lc in ch.to_lowercase() {
                lower_chars.push(lc);
                lower_to_orig_char.push(char_idx);
            }
        }
        Self {
            orig_ranges,
            lower_chars,
            lower_to_orig_char,
        }
    }

    fn find_all(&self, needle_lower: &[char]) -> Vec<(usize, usize)> {
        if needle_lower.is_empty() || needle_lower.len() > self.lower_chars.len() {
            return Vec::new();
        }
        let mut matches = Vec::new();
        let mut i = 0usize;
        let max_start = self.lower_chars.len() - needle_lower.len();
        while i <= max_start {
            if self.lower_chars[i..i + needle_lower.len()] == *needle_lower {
                let start_char = self.lower_to_orig_char[i];
                let end_char = self.lower_to_orig_char[i + needle_lower.len() - 1];
                let start_byte = self.orig_ranges[start_char].0;
                let end_byte = self.orig_ranges[end_char].1;
                matches.push((start_byte, end_byte));
                i += needle_lower.len();
            } else {
                i += 1;
            }
        }
        matches
    }

    fn contains(&self, needle_lower: &[char]) -> bool {
        if needle_lower.is_empty() || needle_lower.len() > self.lower_chars.len() {
            return false;
        }
        let max_start = self.lower_chars.len() - needle_lower.len();
        (0..=max_start).any(|i| self.lower_chars[i..i + needle_lower.len()] == *needle_lower)
    }
}

fn fold_term(term: &str) -> Vec<char> {
    term.chars().flat_map(char::to_lowercase).collect()
}

/// Build a Unicode-safe highlighted excerpt around the first matching term.
/// Byte slices always originate from `body.char_indices()`, never from a
/// lowercased copy, so characters whose lowercase form changes length (e.g.
/// Turkish `İ`) never panic.
fn build_excerpt(body: &str, terms: &[String]) -> String {
    const BEFORE: usize = 30;
    const AFTER: usize = 60;

    if body.is_empty() {
        return String::new();
    }
    let folded = FoldedText::new(body);
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for term in terms {
        ranges.extend(folded.find_all(&fold_term(term)));
    }
    ranges.sort_by_key(|&(start, end)| (start, std::cmp::Reverse(end)));

    // Merge overlapping / adjacent match byte ranges cleanly.
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }

    let first_start = merged.first().map(|&(s, _)| s).unwrap_or(0);
    let head_chars: Vec<(usize, char)> = body[..first_start].char_indices().collect();
    let (win_start, cut_head) = if head_chars.len() > BEFORE {
        (head_chars[head_chars.len() - BEFORE].0, true)
    } else {
        (0, false)
    };
    let tail = &body[win_start..];
    let (win_end, cut_tail) = match tail.char_indices().nth(BEFORE + AFTER) {
        Some((rel, _)) => (win_start + rel, true),
        None => (body.len(), false),
    };

    let mut out = String::new();
    let mut cursor = win_start;
    for (start, end) in merged {
        if end <= win_start {
            continue;
        }
        if start >= win_end {
            break;
        }
        let s = start.max(win_start);
        let e = end.min(win_end);
        if s > cursor {
            push_collapsed_ws(&mut out, &body[cursor..s]);
        }
        if e > s {
            out.push(MARK_OPEN);
            push_collapsed_ws(&mut out, &body[s..e]);
            out.push(MARK_CLOSE);
        }
        cursor = e;
    }
    if cursor < win_end {
        push_collapsed_ws(&mut out, &body[cursor..win_end]);
    }

    let trimmed = out.trim();
    format!(
        "{}{trimmed}{}",
        if cut_head { "…" } else { "" },
        if cut_tail { "…" } else { "" }
    )
}

fn push_collapsed_ws(out: &mut String, segment: &str) {
    let mut pending_space = false;
    for ch in segment.chars() {
        if ch.is_whitespace() {
            pending_space = true;
        } else {
            if pending_space && !out.is_empty() && !out.ends_with(' ') && !out.ends_with(MARK_OPEN)
            {
                out.push(' ');
            }
            out.push(ch);
            pending_space = false;
        }
    }
    if pending_space && !out.is_empty() && !out.ends_with(' ') && !out.ends_with(MARK_OPEN) {
        out.push(' ');
    }
}

struct TurnMatch {
    excerpt: String,
    role: &'static str,
    match_count: u32,
}

fn match_turns_for_query(turns: &[CachedTurnText], terms: &[String]) -> Option<TurnMatch> {
    let folded_terms: Vec<Vec<char>> = terms.iter().map(|t| fold_term(t)).collect();
    if folded_terms.is_empty() {
        return None;
    }
    let mut match_count = 0u32;
    let mut newest_match: Option<&CachedTurnText> = None;
    for turn in turns.iter().rev() {
        let folded = FoldedText::new(&turn.text);
        if folded_terms.iter().all(|term| folded.contains(term)) {
            match_count = match_count.saturating_add(1);
            if newest_match.is_none() {
                newest_match = Some(turn);
            }
        }
    }
    let best = newest_match?;
    Some(TurnMatch {
        excerpt: build_excerpt(&best.text, terms),
        role: best.role,
        match_count,
    })
}

fn normalize_fts_role(role: &str) -> &'static str {
    match role {
        "owner" | "prompt" => "user",
        _ => "assistant",
    }
}

fn escape_like_term(term: &str) -> String {
    let mut out = String::with_capacity(term.len() + 2);
    out.push('%');
    for ch in term.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

#[derive(Debug, FromQueryResult)]
struct TermHistoryMatch {
    doc_id: i32,
    ref_id: i32,
    part: String,
    at: DateTime<Utc>,
}

#[derive(Debug, FromQueryResult)]
struct TermHistoryMatchWithBody {
    doc_id: i32,
    ref_id: i32,
    part: String,
    at: DateTime<Utc>,
    body: String,
}

struct GroupedHistoryMatch {
    doc_id: i32,
    ref_id: i32,
    match_count: u32,
}

/// Strip the `#k` chunk suffix appended by `personal_agent::history::split`
/// so multi-term queries match across pieces belonging to the same turn.
fn base_turn_part(part: &str) -> &str {
    if let Some((prefix, suffix)) = part.rsplit_once('#') {
        if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            return prefix;
        }
    }
    part
}

fn push_tier1_common_filters(
    where_clause: &mut String,
    values: &mut Vec<Value>,
    folder_ids: Option<&[i32]>,
    agent_type: Option<AgentType>,
    include_children: bool,
    restrict_ref_ids: Option<&[i32]>,
) {
    where_clause.push_str(
        " AND d.source = 'session' \
          AND d.role != 'title' \
          AND c.deleted_at IS NULL \
          AND c.kind NOT IN ('personal', 'loop')",
    );
    if !include_children {
        where_clause.push_str(" AND c.parent_id IS NULL");
    }
    if let Some(at) = agent_type {
        where_clause.push_str(" AND c.agent_type = ?");
        values.push(at.as_wire().into_owned().into());
    }
    if let Some(ids) = folder_ids.filter(|ids| !ids.is_empty()) {
        where_clause.push_str(" AND c.folder_id IN (");
        for (idx, id) in ids.iter().enumerate() {
            if idx > 0 {
                where_clause.push_str(", ");
            }
            where_clause.push('?');
            values.push((*id).into());
        }
        where_clause.push(')');
    }
    if let Some(ids) = restrict_ref_ids.filter(|ids| !ids.is_empty()) {
        where_clause.push_str(" AND c.id IN (");
        for (idx, id) in ids.iter().enumerate() {
            if idx > 0 {
                where_clause.push_str(", ");
            }
            where_clause.push('?');
            values.push((*id).into());
        }
        where_clause.push(')');
    }
}

async fn query_tier1_short_unicode_matches(
    conn: &sea_orm::DatabaseConnection,
    term: &str,
    fresh_indexed_ids: &HashSet<i32>,
    folder_ids: Option<&[i32]>,
    agent_type: Option<AgentType>,
    include_children: bool,
    restrict_ref_ids: Option<&[i32]>,
) -> Vec<TermHistoryMatch> {
    const PAGE_SIZE: i64 = 500;
    let needle = fold_term(term);
    if needle.is_empty() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut last_doc_id = 0i32;
    loop {
        let mut values: Vec<Value> = vec![last_doc_id.into()];
        let mut where_clause = "WHERE d.id > ?".to_string();
        push_tier1_common_filters(
            &mut where_clause,
            &mut values,
            folder_ids,
            agent_type,
            include_children,
            restrict_ref_ids,
        );
        values.push(PAGE_SIZE.into());
        let sql = format!(
            "SELECT d.id AS doc_id, d.ref_id, d.part, d.at, d.body \
             FROM personal_agent_history_doc d \
             JOIN conversation c ON c.id = d.ref_id \
             {where_clause} \
             ORDER BY d.id ASC \
             LIMIT ?"
        );
        let page = TermHistoryMatchWithBody::find_by_statement(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            sql,
            values,
        ))
        .all(conn)
        .await
        .unwrap_or_default();
        let fetched = page.len() as i64;
        if fetched == 0 {
            break;
        }
        for row in page {
            last_doc_id = row.doc_id;
            if !fresh_indexed_ids.contains(&row.ref_id) {
                continue;
            }
            if FoldedText::new(&row.body).contains(&needle) {
                out.push(TermHistoryMatch {
                    doc_id: row.doc_id,
                    ref_id: row.ref_id,
                    part: row.part,
                    at: row.at,
                });
            }
        }
        if fetched < PAGE_SIZE {
            break;
        }
    }
    out
}

async fn query_tier1_term_matches(
    conn: &sea_orm::DatabaseConnection,
    term: &str,
    fresh_indexed_ids: &HashSet<i32>,
    folder_ids: Option<&[i32]>,
    agent_type: Option<AgentType>,
    include_children: bool,
    restrict_ref_ids: Option<&[i32]>,
) -> Vec<TermHistoryMatch> {
    if term.chars().count() < 3 && !term.is_ascii() {
        // SQLite's default LIKE folds only ASCII case; match short non-ASCII
        // terms with `FoldedText` in paged scans for parity with Tier 2.
        return query_tier1_short_unicode_matches(
            conn,
            term,
            fresh_indexed_ids,
            folder_ids,
            agent_type,
            include_children,
            restrict_ref_ids,
        )
        .await;
    }

    let mut values: Vec<Value> = Vec::new();
    let (from_clause, mut where_clause) = if term.chars().count() >= 3 {
        let expr = format!("\"{}\"", term.replace('"', "\"\""));
        values.push(expr.into());
        (
            "FROM personal_agent_history_fts \
             JOIN personal_agent_history_doc d ON d.id = personal_agent_history_fts.rowid \
             JOIN conversation c ON c.id = d.ref_id",
            "WHERE personal_agent_history_fts MATCH ?".to_string(),
        )
    } else {
        values.push(escape_like_term(term).into());
        (
            "FROM personal_agent_history_doc d \
             JOIN conversation c ON c.id = d.ref_id",
            "WHERE d.body LIKE ? ESCAPE '\\'".to_string(),
        )
    };

    push_tier1_common_filters(
        &mut where_clause,
        &mut values,
        folder_ids,
        agent_type,
        include_children,
        restrict_ref_ids,
    );

    // No premature LIMIT so excluded conversations, other agent types, title
    // docs, or chatty conversations cannot crowd out eligible fresh-indexed
    // matches.
    let sql = format!(
        "SELECT d.id AS doc_id, d.ref_id, d.part, d.at {from_clause} {where_clause}"
    );
    TermHistoryMatch::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        sql,
        values,
    ))
    .all(conn)
    .await
    .unwrap_or_default()
}

async fn query_tier1_matches(
    conn: &sea_orm::DatabaseConnection,
    terms: &[String],
    fresh_indexed_ids: &HashSet<i32>,
    folder_ids: Option<&[i32]>,
    agent_type: Option<AgentType>,
    include_children: bool,
) -> Vec<GroupedHistoryMatch> {
    if terms.is_empty() || fresh_indexed_ids.is_empty() {
        return Vec::new();
    }

    // Order FTS-eligible terms (>= 3 chars) before ASCII short LIKE terms and
    // short non-ASCII FoldedText scans so cheap indexed terms narrow first.
    let mut ordered_terms: Vec<&str> = terms.iter().map(String::as_str).collect();
    ordered_terms.sort_by_key(|t| {
        if t.chars().count() >= 3 {
            0usize
        } else if t.is_ascii() {
            1usize
        } else {
            2usize
        }
    });

    // Map `ref_id -> (base_turn_part -> newest (at, doc_id))` across chunks of
    // the same turn so terms separated by >4,000 chars still match after
    // `personal_agent::history::split`.
    let mut matched: HashMap<i32, HashMap<String, (DateTime<Utc>, i32)>> = HashMap::new();
    for (idx, term) in ordered_terms.into_iter().enumerate() {
        let restrict_ids: Option<Vec<i32>> = if idx > 0 && matched.len() <= 500 {
            Some(matched.keys().copied().collect())
        } else {
            None
        };
        let rows = query_tier1_term_matches(
            conn,
            term,
            fresh_indexed_ids,
            folder_ids,
            agent_type,
            include_children,
            restrict_ids.as_deref(),
        )
        .await;
        if idx == 0 {
            for row in rows {
                if !fresh_indexed_ids.contains(&row.ref_id) {
                    continue;
                }
                let turn_key = base_turn_part(&row.part);
                let turns = matched.entry(row.ref_id).or_default();
                let stamp = (row.at, row.doc_id);
                if let Some(prev) = turns.get_mut(turn_key) {
                    if stamp > *prev {
                        *prev = stamp;
                    }
                } else {
                    turns.insert(turn_key.to_string(), stamp);
                }
            }
        } else {
            let mut next: HashMap<i32, HashMap<String, (DateTime<Utc>, i32)>> = HashMap::new();
            for row in rows {
                let Some(prev_turns) = matched.get(&row.ref_id) else {
                    continue;
                };
                let turn_key = base_turn_part(&row.part);
                let Some(&prev_stamp) = prev_turns.get(turn_key) else {
                    continue;
                };
                let best = prev_stamp.max((row.at, row.doc_id));
                let turns = next.entry(row.ref_id).or_default();
                if let Some(cur) = turns.get_mut(turn_key) {
                    if best > *cur {
                        *cur = best;
                    }
                } else {
                    turns.insert(turn_key.to_string(), best);
                }
            }
            matched = next;
        }
        if matched.is_empty() {
            return Vec::new();
        }
    }

    matched
        .into_iter()
        .filter_map(|(ref_id, turns)| {
            let match_count = u32::try_from(turns.len()).unwrap_or(u32::MAX);
            let (_, doc_id) = turns.into_values().max()?;
            Some(GroupedHistoryMatch {
                doc_id,
                ref_id,
                match_count,
            })
        })
        .collect()
}

struct PendingHit {
    conversation: DbConversationSummary,
    excerpt: String,
    role: &'static str,
    match_count: u32,
}

fn sort_pending_hits(hits: &mut [PendingHit]) {
    hits.sort_by(|a, b| {
        b.conversation
            .updated_at
            .cmp(&a.conversation.updated_at)
            .then_with(|| b.match_count.cmp(&a.match_count))
            .then_with(|| b.conversation.id.cmp(&a.conversation.id))
    });
}

fn nth_hit_updated_at(hits: &[PendingHit], limit: usize) -> Option<DateTime<Utc>> {
    (hits.len() >= limit).then(|| hits[limit - 1].conversation.updated_at)
}

pub(crate) async fn search_conversation_contents_core(
    conn: &sea_orm::DatabaseConnection,
    options: SearchConversationContentsOptions,
) -> Result<ConversationContentSearchResult, AppCommandError> {
    let terms = query_terms(&options.query);
    if terms.is_empty() {
        return Ok(ConversationContentSearchResult {
            hits: Vec::new(),
            truncated: false,
        });
    }
    let limit = options.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

    let all_rows = conversation_service::list_all(
        conn,
        options.folder_ids.clone(),
        options.agent_type,
        None,
        None,
        None,
        options.include_children,
    )
    .await
    .map_err(AppCommandError::from)?;

    let summary_by_id: HashMap<i32, DbConversationSummary> =
        all_rows.iter().cloned().map(|row| (row.id, row)).collect();
    let excluded: HashSet<i32> = options.exclude_conversation_ids.into_iter().collect();
    let candidates: Vec<DbConversationSummary> = all_rows
        .into_iter()
        .filter(|row| !excluded.contains(&row.id))
        .collect();
    if candidates.is_empty() {
        return Ok(ConversationContentSearchResult {
            hits: Vec::new(),
            truncated: false,
        });
    }

    // Tier 1: reuse existing `personal_agent_history_fts` / `doc` rows when
    // cursor stamps match each conversation's current `updated_at`.
    let stamped: HashMap<i32, DateTime<Utc>> = history_cursor::Entity::find()
        .filter(history_cursor::Column::Source.eq(SESSION))
        .all(conn)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter_map(|row| Some((row.ref_id, row.at?)))
        .collect();

    let fresh_indexed_ids: HashSet<i32> = candidates
        .iter()
        .filter(|c| stamped.get(&c.id) == Some(&c.updated_at))
        .map(|c| c.id)
        .collect();

    let mut tier1_hits: HashMap<i32, PendingHit> = HashMap::new();
    if !fresh_indexed_ids.is_empty() {
        let mut grouped = query_tier1_matches(
            conn,
            &terms,
            &fresh_indexed_ids,
            options.folder_ids.as_deref(),
            options.agent_type,
            options.include_children,
        )
        .await;
        grouped.retain(|row| summary_by_id.contains_key(&row.ref_id));
        grouped.sort_by(|a, b| {
            let a_ts = summary_by_id.get(&a.ref_id).map(|s| s.updated_at);
            let b_ts = summary_by_id.get(&b.ref_id).map(|s| s.updated_at);
            b_ts.cmp(&a_ts)
                .then_with(|| b.match_count.cmp(&a.match_count))
                .then_with(|| b.ref_id.cmp(&a.ref_id))
        });
        grouped.truncate(limit);

        let doc_ids: Vec<i32> = grouped.iter().map(|row| row.doc_id).collect();
        if !doc_ids.is_empty() {
            let docs_by_id: HashMap<i32, history_doc::Model> = history_doc::Entity::find()
                .filter(history_doc::Column::Id.is_in(doc_ids))
                .all(conn)
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|doc| (doc.id, doc))
                .collect();

            for row in grouped {
                let Some(summary) = summary_by_id.get(&row.ref_id).cloned() else {
                    continue;
                };
                let Some(doc) = docs_by_id.get(&row.doc_id) else {
                    continue;
                };
                tier1_hits.insert(
                    row.ref_id,
                    PendingHit {
                        conversation: summary,
                        excerpt: build_excerpt(&doc.body, &terms),
                        role: normalize_fts_role(&doc.role),
                        match_count: row.match_count.max(1),
                    },
                );
            }
        }
    }

    let mut combined: Vec<PendingHit> = tier1_hits.into_values().collect();
    sort_pending_hits(&mut combined);
    combined.truncate(limit);

    // Tier 2: bounded on-demand scan over unindexed/stale candidates that are
    // at least as new as the current `limit`-th hit (or any candidate while we
    // still have fewer than `limit` hits), so index freshness never hides newer
    // conversations behind older indexed hits.
    let mut remaining: Vec<DbConversationSummary> = candidates
        .into_iter()
        .filter(|c| !fresh_indexed_ids.contains(&c.id))
        .collect();
    remaining.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    if let Some(cutoff) = nth_hit_updated_at(&combined, limit) {
        remaining.retain(|c| c.updated_at >= cutoff);
    }

    let mut truncated = false;
    if !remaining.is_empty() {
        let first_uncapped_updated_at = remaining
            .get(MAX_ON_DEMAND_CANDIDATES)
            .map(|c| c.updated_at);
        let scan_slice: Vec<DbConversationSummary> = remaining
            .into_iter()
            .take(MAX_ON_DEMAND_CANDIDATES)
            .collect();
        let deadline = Instant::now() + ON_DEMAND_TIME_BUDGET;
        let mut stopped_by_deadline_at: Option<DateTime<Utc>> = None;

        for chunk in scan_slice.chunks(PARSE_CONCURRENCY) {
            let cutoff = nth_hit_updated_at(&combined, limit);
            if cutoff.is_some_and(|ts| chunk[0].updated_at < ts) {
                break;
            }
            if Instant::now() >= deadline {
                stopped_by_deadline_at = Some(chunk[0].updated_at);
                break;
            }
            let eligible_chunk: Vec<DbConversationSummary> = match cutoff {
                Some(ts) => chunk
                    .iter()
                    .filter(|c| c.updated_at >= ts)
                    .cloned()
                    .collect(),
                None => chunk.to_vec(),
            };
            if eligible_chunk.is_empty() {
                break;
            }
            let terms_ref = &terms;
            let batch_results: Vec<Option<PendingHit>> = stream::iter(eligible_chunk)
                .map(|summary| async move {
                    let key = (
                        summary.id,
                        summary.updated_at.timestamp_millis(),
                        summary.external_id.clone(),
                    );
                    let turns = match cache_get(&key) {
                        Some(cached) => cached,
                        None => {
                            if summary
                                .external_id
                                .as_deref()
                                .is_none_or(|id| id.trim().is_empty())
                            {
                                return None;
                            }
                            let Ok((detail, _)) =
                                crate::commands::conversation_ops::get_folder_conversation_core(
                                    conn, summary.id,
                                )
                                .await
                            else {
                                return None;
                            };
                            let extracted = Arc::new(extract_cached_turns(&detail.turns));
                            cache_insert(key, Arc::clone(&extracted));
                            extracted
                        }
                    };
                    let matched = match_turns_for_query(&turns, terms_ref)?;
                    Some(PendingHit {
                        conversation: summary,
                        excerpt: matched.excerpt,
                        role: matched.role,
                        match_count: matched.match_count,
                    })
                })
                .buffered(PARSE_CONCURRENCY)
                .collect()
                .await;

            let mut added = false;
            for item in batch_results.into_iter().flatten() {
                combined.push(item);
                added = true;
            }
            if added {
                sort_pending_hits(&mut combined);
                combined.truncate(limit);
            }
        }

        let final_cutoff = nth_hit_updated_at(&combined, limit);
        let deadline_omitted_qualifying = stopped_by_deadline_at
            .is_some_and(|next_ts| final_cutoff.is_none_or(|ts| next_ts >= ts));
        let cap_omitted_qualifying = stopped_by_deadline_at.is_none()
            && first_uncapped_updated_at
                .is_some_and(|next_ts| final_cutoff.is_none_or(|ts| next_ts >= ts));
        if deadline_omitted_qualifying || cap_omitted_qualifying {
            truncated = true;
        }
    }

    // Resolve parent titles: reuse `summary_by_id` first, then batch-fetch any
    // missing parents (e.g. filtered out by `agent_type` or `folder_ids`).
    let mut missing_parent_ids: Vec<i32> = Vec::new();
    let mut seen_missing = HashSet::new();
    for hit in &combined {
        if let Some(pid) = hit.conversation.parent_id {
            if !summary_by_id.contains_key(&pid) && seen_missing.insert(pid) {
                missing_parent_ids.push(pid);
            }
        }
    }
    let extra_parent_titles: HashMap<i32, String> = if missing_parent_ids.is_empty() {
        HashMap::new()
    } else {
        conversation::Entity::find()
            .filter(conversation::Column::Id.is_in(missing_parent_ids))
            .filter(conversation::Column::DeletedAt.is_null())
            .all(conn)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter_map(|row| {
                let title = row.title?.trim().to_string();
                (!title.is_empty()).then_some((row.id, title))
            })
            .collect()
    };

    let hits = combined
        .into_iter()
        .map(|hit| {
            let parent_title = hit.conversation.parent_id.and_then(|pid| {
                summary_by_id
                    .get(&pid)
                    .and_then(|p| p.title.as_deref())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
                    .or_else(|| extra_parent_titles.get(&pid).cloned())
            });
            ConversationContentSearchHit {
                conversation: hit.conversation,
                excerpt: hit.excerpt,
                role: hit.role.to_string(),
                match_count: hit.match_count,
                parent_title,
            }
        })
        .collect();

    Ok(ConversationContentSearchResult { hits, truncated })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn search_conversation_contents(
    db: tauri::State<'_, AppDatabase>,
    query: String,
    folder_ids: Option<Vec<i32>>,
    agent_type: Option<AgentType>,
    include_children: Option<bool>,
    exclude_conversation_ids: Option<Vec<i32>>,
    limit: Option<usize>,
) -> Result<ConversationContentSearchResult, AppCommandError> {
    search_conversation_contents_core(
        &db.conn,
        SearchConversationContentsOptions {
            query,
            folder_ids,
            agent_type,
            include_children: include_children.unwrap_or(true),
            exclude_conversation_ids: exclude_conversation_ids.unwrap_or_default(),
            limit,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::folder_service;
    use crate::db::service::personal_agent_history_service::{replace_session, NewDoc};
    use crate::db::test_helpers::fresh_in_memory_db;
    use codeg_core::acp::delegation::link::DelegationLink;

    #[test]
    fn build_excerpt_handles_ascii_cjk_and_turkish_dotted_i() {
        let ascii = build_excerpt("Prefix text about Authentication flow and Auth tokens", &["auth".into()]);
        assert!(ascii.contains("\u{2}Auth\u{3}"));

        let cjk = build_excerpt("先修复子对话搜索问题，再优化点击跳转", &["子对话".into(), "跳转".into()]);
        assert!(cjk.contains("\u{2}子对话\u{3}"));
        assert!(cjk.contains("\u{2}跳转\u{3}"));

        // Turkish `İ` lowercases to 2 chars (`i` + combining dot), changing byte
        // length — slicing original text using lowercase byte indices would panic.
        let turkish = build_excerpt("İstanbul köprüsü ve auth servisi", &["auth".into()]);
        assert!(turkish.contains("\u{2}auth\u{3}"));
        assert!(turkish.contains("İstanbul"));

        let turkish_match = build_excerpt("İstanbul köprüsü", &["i\u{307}stanbul".into()]);
        assert!(turkish_match.contains("\u{2}İstanbul\u{3}"));
    }

    #[test]
    fn match_turns_requires_all_terms_and_picks_newest() {
        let turns = vec![
            CachedTurnText {
                role: "user",
                text: "First mention of alpha and beta".into(),
            },
            CachedTurnText {
                role: "assistant",
                text: "Only alpha here".into(),
            },
            CachedTurnText {
                role: "assistant",
                text: "Latest beta with alpha details".into(),
            },
        ];
        let matched = match_turns_for_query(&turns, &["alpha".into(), "beta".into()])
            .expect("should match");
        assert_eq!(matched.role, "assistant");
        assert_eq!(matched.match_count, 2);
        assert!(matched.excerpt.contains("\u{2}beta\u{3}"));
        assert!(matched.excerpt.contains("\u{2}alpha\u{3}"));
    }

    #[tokio::test]
    async fn search_uses_fresh_fts_index_excludes_titles_and_resolves_parent_title() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-proj")
            .await
            .unwrap();
        let parent = conversation_service::create(
            conn,
            folder.id,
            AgentType::ClaudeCode,
            Some("Parent thread".into()),
            None,
        )
        .await
        .unwrap();
        let child = conversation_service::create_with_delegation(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Sub task".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tool-1".into(),
                delegation_call_id: "call-1".into(),
                assistant: None,
            }),
        )
        .await
        .unwrap();

        let empty = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "   ".into(),
                include_children: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(empty.hits.is_empty());

        replace_session(
            conn,
            child.id,
            child.updated_at,
            vec![
                NewDoc {
                    source: SESSION,
                    ref_id: child.id,
                    part: "title".into(),
                    role: "title",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Sub task".into()),
                    body: "keyword_only_in_title".into(),
                    weight: 1,
                    at: child.updated_at,
                    row_id: None,
                    conversation_id: Some(child.id),
                },
                NewDoc {
                    source: SESSION,
                    ref_id: child.id,
                    part: "0:t0".into(),
                    role: "owner",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Sub task".into()),
                    body: "Investigate needlephrase inside child message".into(),
                    weight: 1,
                    at: child.updated_at,
                    row_id: None,
                    conversation_id: Some(child.id),
                },
            ],
        )
        .await
        .unwrap();

        // Title-only FTS doc must be ignored.
        let title_only = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "keyword_only_in_title".into(),
                include_children: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(title_only.hits.is_empty());

        // Filter by Codex so the ClaudeCode parent is absent from `summary_by_id`
        // and must be resolved via the extra batched DB lookup.
        let res = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "needlephrase".into(),
                folder_ids: Some(vec![folder.id]),
                agent_type: Some(AgentType::Codex),
                include_children: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].conversation.id, child.id);
        assert_eq!(res.hits[0].role, "user");
        assert_eq!(res.hits[0].parent_title.as_deref(), Some("Parent thread"));
        assert!(res.hits[0].excerpt.contains("needlephrase"));

        // Excluded conversation id must be skipped.
        let excluded = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "needlephrase".into(),
                include_children: true,
                exclude_conversation_ids: vec![child.id],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(excluded.hits.is_empty());
    }

    #[test]
    fn search_text_cache_keeps_lru_index_bounded_across_repeated_hits() {
        let mut cache = SearchTextCache::default();
        let key: CacheKey = (1, 100, Some("ext-1".into()));
        let turns = Arc::new(vec![CachedTurnText {
            role: "user",
            text: "hello world".into(),
        }]);
        cache.insert(key.clone(), turns);
        for _ in 0..200 {
            assert!(cache.get(&key).is_some());
            assert_eq!(cache.lru.len(), cache.entries.len());
        }
        assert_eq!(cache.lru.len(), 1);
    }

    #[tokio::test]
    async fn excluded_conversation_with_many_matching_docs_does_not_hide_eligible_hits() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-crowd")
            .await
            .unwrap();
        let noisy = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Noisy thread".into()),
            None,
        )
        .await
        .unwrap();
        let target = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Target thread".into()),
            None,
        )
        .await
        .unwrap();

        let noisy_docs: Vec<NewDoc> = (0i64..320)
            .map(|idx| NewDoc {
                source: SESSION,
                ref_id: noisy.id,
                part: format!("{idx}:t{idx}"),
                role: "owner",
                bot_id: None,
                peer_bot_id: None,
                folder_id: Some(folder.id),
                agent_type: Some("codex".into()),
                title: Some("Noisy thread".into()),
                body: format!("crowdedneedle entry {idx}"),
                weight: 1,
                at: noisy.updated_at + chrono::Duration::seconds(idx),
                row_id: None,
                conversation_id: Some(noisy.id),
            })
            .collect();
        replace_session(conn, noisy.id, noisy.updated_at, noisy_docs)
            .await
            .unwrap();
        replace_session(
            conn,
            target.id,
            target.updated_at,
            vec![NewDoc {
                source: SESSION,
                ref_id: target.id,
                part: "0:t0".into(),
                role: "assistant",
                bot_id: None,
                peer_bot_id: None,
                folder_id: Some(folder.id),
                agent_type: Some("codex".into()),
                title: Some("Target thread".into()),
                body: "found crowdedneedle in target".into(),
                weight: 1,
                at: target.updated_at,
                row_id: None,
                conversation_id: Some(target.id),
            }],
        )
        .await
        .unwrap();

        let res = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "crowdedneedle".into(),
                include_children: true,
                exclude_conversation_ids: vec![noisy.id],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].conversation.id, target.id);
        assert_eq!(res.hits[0].role, "assistant");
        assert!(res.hits[0].excerpt.contains("\u{2}crowdedneedle\u{3}"));
    }

    #[test]
    fn extract_cached_turns_matches_history_last_answer_for_assistant_turns() {
        let now = Utc::now();
        let make_turn = |id: &str, role: TurnRole, blocks: Vec<ContentBlock>| MessageTurn {
            id: id.into(),
            role,
            blocks,
            timestamp: now,
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
            send_id: None,
            extension_appended: Vec::new(),
        };
        let tool_use = || ContentBlock::ToolUse {
            tool_use_id: Some("t1".into()),
            tool_name: "read".into(),
            input_preview: None,
            status: None,
            meta: None,
        };

        let turns = vec![
            make_turn(
                "u1",
                TurnRole::User,
                vec![
                    ContentBlock::Text {
                        text: "part one".into(),
                    },
                    ContentBlock::Text {
                        text: "part two".into(),
                    },
                ],
            ),
            make_turn(
                "a1",
                TurnRole::Assistant,
                vec![
                    ContentBlock::Text {
                        text: "pre-tool narration".into(),
                    },
                    tool_use(),
                    ContentBlock::Text {
                        text: "final answer".into(),
                    },
                ],
            ),
            make_turn(
                "a2",
                TurnRole::Assistant,
                vec![
                    ContentBlock::Text {
                        text: "before tool only".into(),
                    },
                    tool_use(),
                ],
            ),
        ];

        let extracted = extract_cached_turns(&turns);
        assert_eq!(extracted.len(), 3);
        assert_eq!(extracted[0].role, "user");
        assert_eq!(extracted[0].text, "part one\npart two");
        assert_eq!(extracted[1].role, "assistant");
        assert_eq!(extracted[1].text, "final answer");
        assert_eq!(extracted[2].role, "assistant");
        assert_eq!(extracted[2].text, "before tool only");
    }

    #[tokio::test]
    async fn newer_unindexed_matches_outrank_older_indexed_hits_even_at_limit() {
        use sea_orm::sea_query::Expr;

        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-recency")
            .await
            .unwrap();
        let older = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Older indexed".into()),
            Some("ext-recency-old".into()),
        )
        .await
        .unwrap();
        let mid = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Mid unindexed".into()),
            Some("ext-recency-mid".into()),
        )
        .await
        .unwrap();
        let newest = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Newest unindexed".into()),
            Some("ext-recency-new".into()),
        )
        .await
        .unwrap();

        let now = Utc::now();
        let t_old = now - chrono::Duration::hours(3);
        let t_mid = now - chrono::Duration::hours(2);
        let t_new = now - chrono::Duration::hours(1);

        for (id, ts) in [(older.id, t_old), (mid.id, t_mid), (newest.id, t_new)] {
            conversation::Entity::update_many()
                .col_expr(conversation::Column::UpdatedAt, Expr::value(ts))
                .filter(conversation::Column::Id.eq(id))
                .exec(conn)
                .await
                .unwrap();
        }

        replace_session(
            conn,
            older.id,
            t_old,
            vec![NewDoc {
                source: SESSION,
                ref_id: older.id,
                part: "0:t0".into(),
                role: "assistant",
                bot_id: None,
                peer_bot_id: None,
                folder_id: Some(folder.id),
                agent_type: Some("codex".into()),
                title: Some("Older indexed".into()),
                body: "recencyneedle old".into(),
                weight: 1,
                at: t_old,
                row_id: None,
                conversation_id: Some(older.id),
            }],
        )
        .await
        .unwrap();

        cache_insert(
            (mid.id, t_mid.timestamp_millis(), mid.external_id.clone()),
            Arc::new(vec![CachedTurnText {
                role: "assistant",
                text: "recencyneedle mid".into(),
            }]),
        );
        cache_insert(
            (
                newest.id,
                t_new.timestamp_millis(),
                newest.external_id.clone(),
            ),
            Arc::new(vec![CachedTurnText {
                role: "assistant",
                text: "recencyneedle new".into(),
            }]),
        );

        let top1 = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "recencyneedle".into(),
                folder_ids: Some(vec![folder.id]),
                include_children: true,
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!top1.truncated);
        assert_eq!(
            top1.hits.iter().map(|h| h.conversation.id).collect::<Vec<_>>(),
            vec![newest.id]
        );

        let top2 = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "recencyneedle".into(),
                folder_ids: Some(vec![folder.id]),
                include_children: true,
                limit: Some(2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!top2.truncated);
        assert_eq!(
            top2.hits.iter().map(|h| h.conversation.id).collect::<Vec<_>>(),
            vec![newest.id, mid.id]
        );
    }

    #[tokio::test]
    async fn tier1_matches_query_terms_across_chunks_of_same_turn() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-chunks")
            .await
            .unwrap();
        let same_turn = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Long single turn".into()),
            None,
        )
        .await
        .unwrap();
        let diff_turns = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("Separate turns".into()),
            None,
        )
        .await
        .unwrap();

        replace_session(
            conn,
            same_turn.id,
            same_turn.updated_at,
            vec![
                NewDoc {
                    source: SESSION,
                    ref_id: same_turn.id,
                    part: "0:t0".into(),
                    role: "assistant",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Long single turn".into()),
                    body: "alphachunk opening text".into(),
                    weight: 1,
                    at: same_turn.updated_at,
                    row_id: None,
                    conversation_id: Some(same_turn.id),
                },
                NewDoc {
                    source: SESSION,
                    ref_id: same_turn.id,
                    part: "0:t0#1".into(),
                    role: "assistant",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Long single turn".into()),
                    body: "betachunk closing text".into(),
                    weight: 1,
                    at: same_turn.updated_at + chrono::Duration::seconds(1),
                    row_id: None,
                    conversation_id: Some(same_turn.id),
                },
            ],
        )
        .await
        .unwrap();

        replace_session(
            conn,
            diff_turns.id,
            diff_turns.updated_at,
            vec![
                NewDoc {
                    source: SESSION,
                    ref_id: diff_turns.id,
                    part: "0:t0".into(),
                    role: "assistant",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Separate turns".into()),
                    body: "alphachunk in first turn".into(),
                    weight: 1,
                    at: diff_turns.updated_at,
                    row_id: None,
                    conversation_id: Some(diff_turns.id),
                },
                NewDoc {
                    source: SESSION,
                    ref_id: diff_turns.id,
                    part: "1:t1".into(),
                    role: "assistant",
                    bot_id: None,
                    peer_bot_id: None,
                    folder_id: Some(folder.id),
                    agent_type: Some("codex".into()),
                    title: Some("Separate turns".into()),
                    body: "betachunk in second turn".into(),
                    weight: 1,
                    at: diff_turns.updated_at + chrono::Duration::seconds(1),
                    row_id: None,
                    conversation_id: Some(diff_turns.id),
                },
            ],
        )
        .await
        .unwrap();

        let res = search_conversation_contents_core(
            conn,
            SearchConversationContentsOptions {
                query: "alphachunk betachunk".into(),
                folder_ids: Some(vec![folder.id]),
                include_children: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].conversation.id, same_turn.id);
        assert_eq!(res.hits[0].match_count, 1);
        assert!(res.hits[0].excerpt.contains("\u{2}betachunk\u{3}"));
    }

    #[tokio::test]
    async fn tier1_matches_short_unicode_terms_case_insensitively() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-unicode")
            .await
            .unwrap();
        let conv = conversation_service::create(
            conn,
            folder.id,
            AgentType::Codex,
            Some("German notes".into()),
            None,
        )
        .await
        .unwrap();

        replace_session(
            conn,
            conv.id,
            conv.updated_at,
            vec![NewDoc {
                source: SESSION,
                ref_id: conv.id,
                part: "0:t0".into(),
                role: "assistant",
                bot_id: None,
                peer_bot_id: None,
                folder_id: Some(folder.id),
                agent_type: Some("codex".into()),
                title: Some("German notes".into()),
                body: "Go Ölwechsel geplant für morgen".into(),
                weight: 1,
                at: conv.updated_at,
                row_id: None,
                conversation_id: Some(conv.id),
            }],
        )
        .await
        .unwrap();

        for query in ["öl", "morgen öl", "go öl"] {
            let res = search_conversation_contents_core(
                conn,
                SearchConversationContentsOptions {
                    query: query.into(),
                    folder_ids: Some(vec![folder.id]),
                    include_children: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(res.hits.len(), 1, "expected hit for query {query:?}");
            assert_eq!(res.hits[0].conversation.id, conv.id);
            assert!(
                res.hits[0].excerpt.contains("\u{2}Öl\u{3}"),
                "expected highlighted Öl in excerpt for {query:?}, got {:?}",
                res.hits[0].excerpt
            );
        }
    }
}
