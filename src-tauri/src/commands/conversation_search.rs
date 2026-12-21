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

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures::stream::{self, StreamExt};
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
use serde::Serialize;

use crate::app_error::AppCommandError;
use crate::db::entities::conversation;
use crate::db::entities::personal_agent_history_cursor as history_cursor;
use crate::db::service::personal_agent_history_service::{self, Filter, Found, SESSION};
use crate::db::service::conversation_service;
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
/// Maximum FTS/scan rows requested from Tier 1 before grouping by conversation.
const FTS_CANDIDATE_LIMIT: u64 = 300;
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
    order: VecDeque<(CacheKey, u64)>,
}

impl SearchTextCache {
    fn get(&mut self, key: &CacheKey) -> Option<Arc<Vec<CachedTurnText>>> {
        let entry = self.entries.get_mut(key)?;
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        entry.seq = seq;
        self.order.push_back((key.clone(), seq));
        Some(Arc::clone(&entry.turns))
    }

    fn insert(&mut self, key: CacheKey, turns: Arc<Vec<CachedTurnText>>) {
        let bytes: usize = turns.iter().map(|t| t.text.len() + 16).sum();
        if bytes > SEARCH_TEXT_CACHE_MAX_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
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
        self.order.push_back((key, seq));
        self.evict_over_budget();
    }

    fn evict_over_budget(&mut self) {
        while self.total_bytes > SEARCH_TEXT_CACHE_MAX_BYTES {
            let Some((oldest_key, oldest_seq)) = self.order.pop_front() else {
                break;
            };
            let is_live_seq = self
                .entries
                .get(&oldest_key)
                .is_some_and(|entry| entry.seq == oldest_seq);
            if !is_live_seq {
                continue;
            }
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
        }
        // Periodically compact stale sequence entries if the queue grows large.
        if self.order.len() > self.entries.len().saturating_mul(4).saturating_add(64) {
            self.order.retain(|(k, seq)| {
                self.entries.get(k).is_some_and(|entry| entry.seq == *seq)
            });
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
        let role = match turn.role {
            TurnRole::User => "user",
            TurnRole::Assistant => "assistant",
            TurnRole::System => continue,
        };
        let mut text = String::new();
        for block in &turn.blocks {
            if let ContentBlock::Text { text: part } = block {
                let trimmed = part.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(trimmed);
                if text.chars().count() >= MAX_CACHED_TURN_CHARS {
                    truncate_chars_in_place(&mut text, MAX_CACHED_TURN_CHARS);
                    break;
                }
            }
        }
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

fn normalize_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

struct PendingHit {
    conversation: DbConversationSummary,
    excerpt: String,
    role: &'static str,
    match_count: u32,
}

struct FtsGroupBest {
    at: DateTime<Utc>,
    rank: f64,
    found: Found,
    match_count: u32,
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
        let mut long = Vec::new();
        let mut short = Vec::new();
        for term in &terms {
            if term.chars().count() >= 3 {
                long.push(term.clone());
            } else {
                short.push(term.clone());
            }
        }
        let filter = Filter {
            sources: vec![SESSION],
            since: None,
            folders: options.folder_ids.clone().filter(|ids| !ids.is_empty()),
        };
        let found_rows = if !long.is_empty() {
            personal_agent_history_service::search_index(
                conn,
                &long,
                &short,
                &filter,
                FTS_CANDIDATE_LIMIT,
            )
            .await
        } else {
            personal_agent_history_service::search_scan(conn, &short, &filter, FTS_CANDIDATE_LIMIT)
                .await
        }
        .unwrap_or_default();

        let mut grouped: HashMap<i32, FtsGroupBest> = HashMap::new();
        for found in found_rows {
            if found.role == "title" {
                continue;
            }
            if !fresh_indexed_ids.contains(&found.ref_id) || excluded.contains(&found.ref_id) {
                continue;
            }
            if !summary_by_id.contains_key(&found.ref_id) {
                continue;
            }
            match grouped.get_mut(&found.ref_id) {
                Some(best) => {
                    best.match_count = best.match_count.saturating_add(1);
                    let better = found.at > best.at
                        || (found.at == best.at && found.rank < best.rank);
                    if better {
                        best.at = found.at;
                        best.rank = found.rank;
                        best.found = found;
                    }
                }
                None => {
                    grouped.insert(
                        found.ref_id,
                        FtsGroupBest {
                            at: found.at,
                            rank: found.rank,
                            found,
                            match_count: 1,
                        },
                    );
                }
            }
        }

        for (conv_id, best) in grouped {
            let Some(summary) = summary_by_id.get(&conv_id).cloned() else {
                continue;
            };
            let excerpt = match best.found.excerpt.as_deref() {
                Some(e) if !e.trim().is_empty() => normalize_whitespace(e),
                _ => build_excerpt(&best.found.body, &terms),
            };
            tier1_hits.insert(
                conv_id,
                PendingHit {
                    conversation: summary,
                    excerpt,
                    role: normalize_fts_role(&best.found.role),
                    match_count: best.match_count,
                },
            );
        }
    }

    // Tier 2: bounded on-demand scan over unindexed/stale candidates, stopping
    // early once `limit` total hits are gathered or the time budget elapses.
    let mut tier2_hits: Vec<PendingHit> = Vec::new();
    let mut truncated = false;
    let remaining: Vec<DbConversationSummary> = candidates
        .into_iter()
        .filter(|c| !fresh_indexed_ids.contains(&c.id) && !tier1_hits.contains_key(&c.id))
        .collect();

    if tier1_hits.len() < limit && !remaining.is_empty() {
        let candidate_cap_hit = remaining.len() > MAX_ON_DEMAND_CANDIDATES;
        let scan_slice: Vec<DbConversationSummary> = remaining
            .into_iter()
            .take(MAX_ON_DEMAND_CANDIDATES)
            .collect();
        let deadline = Instant::now() + ON_DEMAND_TIME_BUDGET;
        let mut deadline_hit = false;
        let mut scanned = 0usize;
        let total_to_scan = scan_slice.len();

        for chunk in scan_slice.chunks(PARSE_CONCURRENCY) {
            if tier1_hits.len() + tier2_hits.len() >= limit {
                break;
            }
            if Instant::now() >= deadline {
                deadline_hit = true;
                break;
            }
            let terms_ref = &terms;
            let batch_results: Vec<Option<PendingHit>> = stream::iter(chunk.iter().cloned())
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

            scanned += chunk.len();
            for item in batch_results.into_iter().flatten() {
                tier2_hits.push(item);
            }
        }

        let total_hits = tier1_hits.len() + tier2_hits.len();
        if total_hits < limit && (candidate_cap_hit || (deadline_hit && scanned < total_to_scan)) {
            truncated = true;
        }
    }

    let mut combined: Vec<PendingHit> = tier1_hits.into_values().collect();
    combined.extend(tier2_hits);
    combined.sort_by(|a, b| {
        b.conversation
            .updated_at
            .cmp(&a.conversation.updated_at)
            .then_with(|| b.match_count.cmp(&a.match_count))
            .then_with(|| b.conversation.id.cmp(&a.conversation.id))
    });
    combined.truncate(limit);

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
}
