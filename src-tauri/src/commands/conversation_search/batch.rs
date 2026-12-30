//! Interactive search works from the dialog's ordered snapshot of visible
//! conversation IDs. A page never starts a background index or copies private
//! text to disk. The caller can stop between pages or resume the exact tail.
//! The assistant's index contains final answers only, so it cannot rule out
//! a match in the visible text before a tool call.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use chrono::{DateTime, Utc};
use codeg_history::parsers::{codex::SearchBatch, ByteBoundedLru};
use futures::{stream, StreamExt};
use serde::{Deserialize, Serialize};

use super::{build_excerpt, query_terms, MAX_QUERY_CHARS};
use crate::app_error::AppCommandError;
use crate::commands::conversation_ops::search_conversation_turns;
use crate::db::service::conversation_service;
use crate::models::conversation::DbConversationSummary;
use crate::models::message::{ContentBlock, MessageTurn, TurnRole};

const PAGE: usize = 12;
const CACHE_PAGE: usize = 128;
const MATCH_PAGE: usize = 20;
const MIB: usize = 1024 * 1024;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    All,
    Messages,
    User,
    Assistant,
}

#[derive(Deserialize)]
pub struct SearchPage {
    query: String,
    conversation_ids: Vec<i32>,
    scope: Scope,
    #[serde(default)]
    cache_only: bool,
    /// Present when expanding a single result to browse matching turns.
    offset: Option<usize>,
}

#[derive(Serialize)]
pub struct SearchResults {
    hits: Vec<Hit>,
    /// Only cache misses, in input order. Never claim an unread file is empty.
    pending: Vec<i32>,
    unavailable: usize,
}

#[derive(Serialize)]
struct Hit {
    conversation_id: i32,
    match_count: usize,
    matches: Vec<Match>,
}

#[derive(Serialize)]
struct Match {
    turn_id: String,
    turn_index: usize,
    at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_id: Option<String>,
    role: &'static str,
    excerpt: String,
    /// 2 = phrase, 1 = same message, 0 = terms spread over the conversation.
    quality: u8,
}

struct Text {
    id: String,
    at: DateTime<Utc>,
    match_id: Option<i64>,
    index: usize,
    role: &'static str,
    body: String,
}

type Key = (i32, DateTime<Utc>, String, String);
type Cache = ByteBoundedLru<Key, Arc<Vec<Text>>>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Cache::new(2048, 24 * MIB, 4 * MIB)))
}

fn extract(turns: Vec<MessageTurn>) -> Vec<Text> {
    turns
        .into_iter()
        .enumerate()
        .filter_map(|(index, turn)| {
            let role = match turn.role {
                TurnRole::User => "user",
                TurnRole::Assistant => "assistant",
                TurnRole::System => return None,
            };
            let mut body = String::new();
            for block in turn.blocks {
                if let ContentBlock::Text { text } = block {
                    let text = text.trim();
                    if !text.is_empty() {
                        if !body.is_empty() {
                            body.push('\n');
                        }
                        body.push_str(text);
                    }
                }
            }
            (!body.is_empty()).then_some(Text { id: turn.id, index, role, body, at: turn.timestamp, match_id: None })
        })
        .collect()
}

fn fold(text: &str) -> String {
    text.chars().flat_map(char::to_lowercase).collect()
}

struct Query {
    terms: Vec<String>,
    phrase: String,
    scope: Scope,
    offset: Option<usize>,
}

impl Query {
    fn new(request: &SearchPage) -> Self {
        Self {
            terms: query_terms(&request.query).iter().map(|t| fold(t)).collect(),
            phrase: fold(request.query.trim()),
            scope: request.scope,
            offset: request.offset,
        }
    }

    fn matches(&self, conversation_id: i32, title: &str, turns: &[Text]) -> Option<Hit> {
        let title = if self.scope == Scope::All { fold(title) } else { String::new() };
        let mut covered: Vec<bool> = self.terms.iter().map(|t| title.contains(t)).collect();
        let mut candidates = Vec::new();
        for turn in turns.iter().rev() {
            if (self.scope == Scope::User && turn.role != "user")
                || (self.scope == Scope::Assistant && turn.role != "assistant")
            {
                continue;
            }
            let body = fold(&turn.body);
            let mut found = 0;
            let mut first = usize::MAX;
            for (i, term) in self.terms.iter().enumerate() {
                if let Some(at) = body.find(term) {
                    found += 1;
                    covered[i] = true;
                    first = first.min(at);
                }
            }
            if found == 0 {
                continue;
            }
            let quality = if found < self.terms.len() {
                0
            } else if let Some(at) = body.find(&self.phrase) {
                first = at;
                2
            } else {
                1
            };
            candidates.push((quality, found, turn, first));
        }
        if candidates.is_empty() || !covered.iter().all(|&present| present) {
            return None;
        }
        // Stable tie break: newest first. If a single message covers all terms,
        // partial matches elsewhere are noise, not additional matching messages.
        candidates.sort_by_key(|&(quality, found, _, _)| Reverse((quality, found)));
        if candidates[0].0 > 0 {
            candidates.retain(|c| c.0 > 0);
        }
        let match_count = candidates.len();
        let matches = candidates
            .into_iter()
            .skip(self.offset.unwrap_or(0))
            .take(if self.offset.is_some() { MATCH_PAGE } else { 1 })
            .map(|(quality, _, turn, first)| Match {
                at: turn.at,
                match_id: turn.match_id,
                item_id: turn.match_id.filter(|_| !turn.id.starts_with("old:")).map(|_| turn.id.clone()),
                turn_id: turn.id.clone(),
                turn_index: turn.index,
                role: turn.role,
                excerpt: excerpt(&turn.body, first, &self.terms),
                quality,
            })
            .collect();
        Some(Hit { conversation_id, match_count, matches })
    }
}

/// Bound the highlight map even for multi-megabyte turns. The match offset
/// refers to folded UTF-8, which need not have the original byte length.
fn excerpt(body: &str, folded_start: usize, terms: &[String]) -> String {
    let mut pos = 0;
    let start = body.char_indices().find_map(|(i, ch)| {
        pos += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
        (pos > folded_start).then_some(i)
    }).unwrap_or(0);
    let left = body[..start].char_indices().rev().nth(29).map_or(0, |(i, _)| i);
    let right = body[start..].char_indices().nth(MAX_QUERY_CHARS + 90)
        .map_or(body.len(), |(i, _)| start + i);
    let mut snippet = build_excerpt(&body[left..right], terms);
    if left > 0 && !snippet.starts_with('…') {
        snippet.insert(0, '…');
    }
    snippet
}

enum Outcome {
    Done(Option<Hit>),
    Pending,
    Unavailable,
}

async fn search_one(
    conn: &sea_orm::DatabaseConnection,
    summary: DbConversationSummary,
    batch: SearchBatch,
    query: &Query,
    cache_only: bool,
) -> Outcome {
    let id = summary.id;
    let Some(external_id) = summary.external_id.as_ref().filter(|s| !s.trim().is_empty()) else {
        return Outcome::Unavailable;
    };
    let source = summary.agent_instance.as_ref()
        .map_or_else(|| summary.agent_type.as_wire().into_owned(), ToString::to_string);
    let key = (id, summary.updated_at, source, external_id.clone());
    let cached = cache().lock().ok().and_then(|mut c| c.get_cloned(&key));
    let title = summary.title.clone().unwrap_or_default();
    let texts = match cached {
        Some(texts) => texts,
        None if cache_only => return Outcome::Pending,
        None => {
            let Ok(turns) = search_conversation_turns(conn, summary, batch).await else {
                return Outcome::Unavailable;
            };
            let texts = Arc::new(extract(turns));
            // A temporarily empty transcript can still be arriving.
            if texts.is_empty() {
                return Outcome::Unavailable;
            }
            {
                let bytes = 256 + key.2.len() + key.3.len()
                    + texts.capacity() * std::mem::size_of::<Text>()
                    + texts.iter().map(|t| t.id.capacity() + t.body.capacity()).sum::<usize>();
                if let Ok(mut c) = cache().lock() {
                    c.insert(key, texts.clone(), bytes);
                }
            }
            texts
        }
    };
    Outcome::Done(query.matches(id, &title, &texts))
}

/// The index may be the only copy left by the CLI. Its rows are never
/// re-saved in the LRU as a complete transcript: an agent's intermediate
/// messages are deliberately absent from persistent search.
async fn indexed_text(
    conn: &sea_orm::DatabaseConnection,
    rows: &HashMap<i32, String>,
    query: &Query,
    quick: bool,
) -> Result<HashMap<i32, Vec<Text>>, AppCommandError> {
    use sea_orm::{DbBackend, FromQueryResult, Statement, Value};

    let mut indexed = HashMap::<i32, Vec<Text>>::new();
    if rows.is_empty() || query.terms.is_empty() {
        return Ok(indexed);
    }
    let mut values: Vec<Value> = Vec::new();
    let mut sql = String::from("SELECT d.* FROM conversation_search_doc d WHERE ");
    // Terms can be spread over several messages. SQLite's detail=none
    // trigram index selects a superset; Rust verifies every literal below.
    let runs = query.terms.iter()
        .filter(|term| !super::has_unicode_case_expansion(term))
        .filter_map(|term| super::store::trigram_query(std::slice::from_ref(term)))
        .map(|run| format!("({run})"))
        .collect::<Vec<_>>();
    if runs.len() == query.terms.len() {
        sql.push_str("d.id IN (SELECT rowid FROM conversation_search_fts WHERE conversation_search_fts MATCH ?) AND ");
        values.push(runs.join(" OR ").into());
    } else if !query.terms.iter().any(|term| super::needs_unicode_case_fold(term) || super::has_unicode_case_expansion(term)) {
        sql.push('(');
        for (i, term) in query.terms.iter().enumerate() {
            if i > 0 {
                sql.push_str(" OR ");
            }
            sql.push_str("d.body LIKE ? ESCAPE '\\'");
            values.push(super::escape_like_term(term).into());
        }
        sql.push_str(") AND ");
    }
    let placeholders = vec!["?"; rows.len()].join(", ");
    sql.push_str(&format!("d.conversation_id IN ({placeholders}) ORDER BY d.at DESC, d.id DESC"));
    values.extend(rows.keys().copied().map(Value::from));
    if quick {
        // A deep pass will inspect every pending id, including those which
        // didn't make this preview. Don't load arbitrarily large result sets.
        sql.push_str(" LIMIT 512");
    }
    let statement = Statement::from_sql_and_values(DbBackend::Sqlite, sql, values);
    let docs = super::history_doc::Model::find_by_statement(statement)
        .all(conn).await.map_err(crate::db::error::DbError::from)?;
    for doc in docs.into_iter().rev() {
        let role = super::normalize_fts_role(&doc.role);
        let index = doc.item_id.strip_prefix("old:")
            .and_then(|part| part.split_once(':'))
            .and_then(|(index, _)| index.parse().ok())
            .unwrap_or(0);
        indexed.entry(doc.conversation_id).or_default().push(Text {
            id: doc.item_id,
            at: DateTime::from_timestamp_millis(doc.at).unwrap_or_default(),
            match_id: Some(doc.id),
            index,
            role,
            body: doc.body,
        });
    }
    Ok(indexed)
}

pub async fn search_conversation_page_core(
    conn: &sea_orm::DatabaseConnection,
    request: SearchPage,
) -> Result<SearchResults, AppCommandError> {
    let ids = &request.conversation_ids;
    let limit = if request.cache_only { CACHE_PAGE } else { PAGE };
    if ids.is_empty() || ids.len() > limit || (request.offset.is_some() && ids.len() != 1)
        || request.query.trim().is_empty() || request.query.chars().count() > MAX_QUERY_CHARS
    {
        return Err(AppCommandError::invalid_input("Invalid search page"));
    }
    let query = Query::new(&request);
    let mut rows: HashMap<_, _> = conversation_service::search_candidates(conn, ids)
        .await?
        .into_iter()
        .map(|s| (s.id, s))
        .collect();
    let batch = SearchBatch::default();
    let mut results = SearchResults {
        hits: Vec::new(),
        pending: Vec::new(),
        unavailable: ids.len() - rows.len(),
    };
    let ordered: Vec<_> = ids.iter().filter_map(|id| rows.remove(id)).collect();
    let mut fallback = HashMap::new();
    let mut pages = stream::iter(ordered)
        .map(|s| {
            let id = s.id;
            let title = s.title.clone().unwrap_or_default();
            let search = search_one(conn, s, batch.clone(), &query, request.cache_only);
            async move { (id, title, search.await) }
        })
        .buffered(2);
    while let Some((id, title, outcome)) = pages.next().await {
        match outcome {
            Outcome::Done(Some(hit)) => results.hits.push(hit),
            Outcome::Done(None) => {}
            Outcome::Pending | Outcome::Unavailable => {
                // The quick index covers final replies. A hit or miss cannot
                // rule out additional pre-tool text in a full read.
                if matches!(outcome, Outcome::Pending) {
                    results.pending.push(id);
                }
                fallback.insert(id, title);
            }
        }
    }
    let mut indexed = indexed_text(conn, &fallback, &query, request.cache_only).await?;
    for id in ids {
        if let Some(title) = fallback.remove(id) {
            if let Some(hit) = indexed.remove(id).and_then(|texts| query.matches(*id, &title, &texts)) {
                results.hits.push(hit);
            } else if !results.pending.contains(id) {
                results.unavailable += 1;
            }
        }
    }
    results.hits.sort_by_key(|hit| ids.iter().position(|id| id == &hit.conversation_id));
    Ok(results)
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn search_conversation_page(
    db: tauri::State<'_, crate::db::AppDatabase>,
    request: SearchPage,
) -> Result<SearchResults, AppCommandError> {
    search_conversation_page_core(&db.conn, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::folder_service;
    use crate::db::test_helpers::fresh_in_memory_db;
    use crate::models::agent::AgentType;

    fn request(query: &str, scope: Scope) -> SearchPage {
        SearchPage {
            query: query.into(),
            scope,
            conversation_ids: vec![1],
            cache_only: true,
            offset: None,
        }
    }

    fn turn(index: usize, role: &'static str, body: &str) -> Text {
        Text { id: format!("turn-{index}"), role, index, body: body.into(), at: Utc::now(), match_id: None }
    }

    #[test]
    fn full_visible_text_retains_absolute_positions_and_pre_tool_text() {
        let message = |role, blocks| MessageTurn {
            id: "same".into(),
            role,
            blocks,
            timestamp: Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
            send_id: None,
            extension_appended: Vec::new(),
        };
        let texts = extract(vec![
            message(TurnRole::System, vec![ContentBlock::Text { text: "hidden".into() }]),
            message(TurnRole::Assistant, vec![
                ContentBlock::Text { text: format!("{}İstanbul 数据集", "前".repeat(80_000)) },
                ContentBlock::ToolUse {
                    tool_use_id: None,
                    tool_name: "hidden".into(),
                    input_preview: None,
                    status: None,
                    meta: None,
                },
                ContentBlock::Text { text: "done".into() },
            ]),
            message(TurnRole::User, vec![ContentBlock::Text { text: "新".repeat(80_000) }]),
        ]);
        let q = Query::new(&request("数据集", Scope::Assistant));
        let hit = q.matches(1, "", &texts).unwrap();
        assert_eq!(hit.matches[0].turn_index, 1);
        assert!(hit.matches[0].excerpt.contains("\u{2}数据集\u{3}"));
        assert!(Query::new(&request("hidden", Scope::All)).matches(1, "", &texts).is_none());
    }

    #[test]
    fn supports_spread_terms_but_prefers_phrases_and_enforces_speaker() {
        let mut texts = vec![turn(0, "user", "网格"), turn(1, "assistant", "CST")];
        let q = Query::new(&request("cst 网格", Scope::All));
        let spread = q.matches(1, "", &texts).unwrap();
        assert_eq!(spread.match_count, 2);
        assert_eq!(spread.matches[0].quality, 0);
        assert!(q.matches(1, "CST", &texts[..1]).is_some());
        for scope in [Scope::User, Scope::Assistant] {
            assert!(Query::new(&request("CST 网格", scope)).matches(1, "CST 网格", &texts).is_none());
        }
        assert!(Query::new(&request("CST 网格", Scope::Messages))
            .matches(1, "CST", &texts[..1]).is_none());
        texts.push(turn(2, "user", "CST 网格"));
        texts.push(turn(3, "assistant", "网格 and CST"));
        let exact = q.matches(1, "", &texts).unwrap();
        assert_eq!(exact.match_count, 2);
        assert_eq!(exact.matches[0].turn_index, 2);
        let mut more = request("CST 网格", Scope::Messages);
        more.offset = Some(1);
        assert_eq!(Query::new(&more).matches(1, "", &texts).unwrap().matches[0].turn_index, 3);
    }

    #[tokio::test]
    async fn a_kept_answer_is_available_when_the_log_is_gone_but_a_preview_never_ends_the_search() {
        use crate::db::service::conversation_search_service as store;

        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-kept").await.unwrap();
        let row = conversation_service::create(
            conn, folder.id, AgentType::Codex, Some("testing".into()), None
        ).await.unwrap();
        conversation_service::bind_external_id(conn, row.id, "search-kept-session", &[]).await.unwrap();
        let ticket = store::begin_read(conn, row.id).await.unwrap().unwrap();
        let said = store::Said {
            messages: vec![store::NewMessage {
                item_id: "old:4:old-id".into(),
                from_user: false,
                body: "the retained result".into(),
                at: row.updated_at,
                turn_at: row.updated_at,
            }],
            ..Default::default()
        };
        store::store(conn, &ticket, &said).await.unwrap();
        let mut page = request("retained", Scope::Assistant);
        page.conversation_ids = vec![row.id];
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert_eq!(result.pending, [row.id]);
        let found = &result.hits[0].matches[0];
        assert_eq!(found.turn_index, 4);
        let kept = store::message(conn, row.id, found.match_id.unwrap()).await.unwrap().unwrap();
        assert_eq!(kept.body, said.messages[0].body);

        let mut page = request("retained", Scope::User);
        page.conversation_ids = vec![row.id];
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert!(result.hits.is_empty());
        assert_eq!(result.pending, [row.id]);

        // A missing native source is not permission to erase a saved answer.
        let mut page = request("retained", Scope::Assistant);
        page.conversation_ids = vec![row.id];
        page.cache_only = false;
        page.offset = Some(0);
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert_eq!(result.hits[0].matches[0].match_id, found.match_id);
        assert_eq!(result.unavailable, 0);
    }

    #[tokio::test]
    async fn deep_search_can_recover_a_migrated_delegate_without_indexing_it_again() {
        use crate::db::service::conversation_search_service as store;
        use sea_orm::ConnectionTrait;

        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/delegate-history").await.unwrap();
        let parent = conversation_service::create(conn, folder.id, AgentType::Codex, None, None).await.unwrap();
        let child = conversation_service::create(conn, folder.id, AgentType::Codex, None, None).await.unwrap();
        conn.execute_unprepared(&format!(
            "UPDATE conversation SET kind = 'delegate', parent_id = {} WHERE id = {}; \
             INSERT INTO conversation_search_doc (conversation_id, item_id, role, body, at) \
             VALUES ({}, 'old:4:child', 'agent', 'retained delegate', 1)",
            parent.id, child.id, child.id
        )).await.unwrap();
        assert!(store::begin_read(conn, child.id).await.unwrap().is_none());
        let page = || {
            let mut page = request("retained", Scope::Assistant);
            page.conversation_ids = vec![child.id];
            page.cache_only = false;
            page
        };
        let result = search_conversation_page_core(conn, page()).await.unwrap();
        assert_eq!(result.hits[0].matches[0].turn_index, 4);
        folder_service::soft_delete_folder(conn, folder.id).await.unwrap();
        assert!(search_conversation_page_core(conn, page()).await.unwrap().hits.is_empty());
    }

    #[tokio::test]
    async fn cached_pages_recheck_visibility_and_never_read_on_miss() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = folder_service::add_folder(conn, "/tmp/search-page-test").await.unwrap();
        let row = conversation_service::create(
            conn, folder.id, AgentType::Codex, Some("title".into()), None
        ).await.unwrap();
        conversation_service::bind_external_id(conn, row.id, "search-page-fixture", &[])
            .await.unwrap();
        let mut page = request("needle", Scope::All);
        page.conversation_ids = vec![row.id];
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert_eq!(result.pending, [row.id]);
        let current = conversation_service::search_candidates(conn, &[row.id]).await.unwrap().pop().unwrap();
        let key = (row.id, current.updated_at, "codex".into(), "search-page-fixture".into());
        cache().lock().unwrap().insert(key, Arc::new(vec![turn(4, "user", "needle")]), 512);
        let mut page = request("needle", Scope::All);
        page.conversation_ids = vec![row.id];
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert_eq!(result.hits[0].matches[0].turn_index, 4);
        folder_service::soft_delete_folder(conn, folder.id).await.unwrap();
        let mut page = request("needle", Scope::All);
        page.conversation_ids = vec![row.id];
        let result = search_conversation_page_core(conn, page).await.unwrap();
        assert!(result.hits.is_empty());
        assert!(result.pending.is_empty());
        assert_eq!(result.unavailable, 1);
        let mut invalid = request("needle", Scope::All);
        invalid.cache_only = false;
        invalid.conversation_ids = vec![row.id; PAGE + 1];
        assert!(search_conversation_page_core(conn, invalid).await.is_err());
    }
}
