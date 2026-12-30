//! Process-global cache for per-file conversation summaries.
//!
//! `list_conversations` (and, through it, `list_folders`, `get_stats`, and
//! `get_sidebar_data`) rebuilds the whole history list on every request by
//! walking each agent's session tree and parsing every file to EOF — the
//! per-file summary parse can't early-exit because it needs the *last*
//! timestamp and the total message count. With four hot endpoints and a history
//! that only grows, that re-parse cost is unbounded.
//!
//! This module memoizes a `ConversationSummary` per `(AgentType, path)`,
//! invalidated by a cheap `(mtime, size)` fingerprint: a cache hit `stat`s the
//! file (microseconds) instead of reading and JSON-parsing it (milliseconds-to-
//! seconds for a long session). The one actively-streaming file re-parses on
//! each list — every other (dormant) conversation is served from cache.
//!
//! ## What may route through here
//!
//! Codex tracks its own chain of inherited files in [`get_or_parse_codex`].
//! Claude, CodeBuddy, and Pi each derive the summary they hand to the
//! cache from the single file being parsed (`folder_path` comes from an in-file
//! `cwd`). Claude additionally fills a *missing* `folder_path` from the file's
//! parent-directory name, but that fallback runs in the list loop AFTER the
//! cache returns, on the returned clone — it's deterministic given the file's
//! location and never mutates the cached entry, so it doesn't affect validity.
//!
//! A summary that is a pure function of a FIXED set of sibling files may route
//! through [`get_or_parse_with_companions`], which folds every file's
//! `(mtime, size)` token into the fingerprint (e.g. Kiro's `<id>.jsonl` event
//! log plus `<id>.json` metadata).
//!
//! Mutable SQLite stores (Cursor's `store.db` + `meta.json` and Antigravity's
//! trajectory `.db` + `.meta`) route through
//! [`get_or_parse_sqlite_with_companions`], which folds
//! [`sqlite_ro::SqliteHeaderFingerprint`](super::sqlite_ro::SqliteHeaderFingerprint)
//! (main DB change counter, `version-valid-for`, WAL header + frame headers)
//! plus companion file tokens into the key so same-mtime/same-size in-place
//! updates and recycled WAL appends cannot leave stale summaries or `Ok(None)`
//! entries behind.
//!
//! The key is namespaced by `AgentType`, not path alone: the cache is shared by
//! every parser, and a value depends on WHICH parser produced it. If two agents'
//! roots are configured to overlap (distinct env overrides normally keep them
//! apart, but nothing enforces it), a bare-path key would let one parser serve
//! another parser's summary for the same file — wrong `agent_type` and fields.
//!
//! Deliberately NOT cached:
//! - **Gemini** — its `folder_path` is resolved from external `.project_root` /
//!   `projects.json` files, so the summary is *not* a pure function of the chat
//!   file; an (mtime, size) key on the chat file alone could serve a stale
//!   folder after that external metadata changes.
//! - **Cline / OpenClaw / Kimi** — a conversation spans multiple files, or one
//!   file yields many summaries plus external index state; a single path
//!   fingerprint is insufficient.
//! - **OpenCode / Hermes** — SQLite-backed; already query an indexed store.
//!
//! ## Invalidation token
//!
//! `(mtime, size)`. Size alone catches every append (the jsonl session logs only
//! ever grow); mtime additionally catches a same-size in-place rewrite whenever
//! the clock advanced. The residual blind spot — a same-size rewrite that also
//! preserves mtime (`cp -p`, a timestamp-preserving restore, or coarse
//! filesystem mtime granularity within the same tick) — is accepted: these are
//! append-only agent logs, not hand-edited files, and the app's import/restore
//! path writes the SQLite DB rather than rewriting these logs in place with
//! preserved timestamps. As an extra guard, an entry is only cached when the
//! file's fingerprint is unchanged across the parse (see `get_or_parse`), so a
//! write that races the read — including the actively-streaming file — is not
//! memoized under a stale summary.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use super::ParseError;
use crate::models::{AgentType, ConversationSummary};

/// One file's content token: `(mtime, size)`. `mtime` is `Option` because a
/// platform may not report it; a `None`/`None` comparison then falls back to
/// size-only.
type FileToken = (Option<SystemTime>, u64);

/// Primary-file invalidation token: `(mtime, size)` for append-only files,
/// or SQLite header + WAL frame fingerprint for mutable SQLite databases.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PrimaryToken {
    File(FileToken),
    Sqlite(super::sqlite_ro::SqliteHeaderFingerprint),
}

/// The keyed file's token plus one per companion file (`None` = the companion
/// does not exist, which is itself a state a later write can change).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Fingerprint {
    primary: PrimaryToken,
    companions: Vec<Option<FileToken>>,
}

struct CacheEntry<T> {
    fingerprint: Fingerprint,
    /// `None` is only stored when the caller opted into `cache_none` via
    /// [`get_or_parse_sqlite_with_companions`].
    summary: Option<T>,
}

/// Nested `AgentType → (path → entry)` so a lookup borrows `&Path` (no
/// per-lookup `PathBuf` allocation on the hot hit path) while still namespacing
/// by parser identity.
type Cache<T = ConversationSummary> = HashMap<AgentType, HashMap<PathBuf, CacheEntry<T>>>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_token(path: &Path) -> Option<FileToken> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

/// Stat the keyed file (and its companions) for the fingerprint. Returns `None`
/// (⇒ bypass the cache) when the KEYED file can't be stat'd; a missing
/// companion is recorded, not fatal.
fn file_fingerprint(path: &Path, companions: &[&Path]) -> Option<Fingerprint> {
    Some(Fingerprint {
        primary: PrimaryToken::File(file_token(path)?),
        companions: companions.iter().map(|c| file_token(c)).collect(),
    })
}

fn sqlite_fingerprint(db_path: &Path, companions: &[&Path]) -> Option<Fingerprint> {
    Some(Fingerprint {
        primary: PrimaryToken::Sqlite(super::sqlite_ro::header_fingerprint(db_path)?),
        companions: companions.iter().map(|c| file_token(c)).collect(),
    })
}

/// Return the cached summary for `(agent_type, path)` if the file is unchanged
/// since it was last parsed; otherwise run `parse`, cache a positive result, and
/// return it.
///
/// `parse` is invoked at most once per call and runs OUTSIDE the cache lock — it
/// reads and parses the whole file, which is the expensive work being cached, so
/// holding the map lock across it would serialize every concurrent list request.
/// A concurrent miss on the same key may therefore parse twice; that's harmless
/// (the parse is idempotent) and rare.
///
/// `agent_type` namespaces the key: the cache is shared by all parsers and the
/// summary depends on which parser produced it, so two parsers scanning the same
/// path (overlapping roots) must not share an entry.
///
/// Caching rules, chosen so a cache entry can never *hide* a real conversation:
/// - Only `Ok(Some(_))` is stored. `Ok(None)` (an empty / not-a-conversation
///   file — for some parsers also a transient `File::open` failure that
///   degrades to `None`) and `Err` are returned but never cached, so they
///   re-parse next time and self-heal. Re-parsing a `None` file is cheap: it has
///   no content to read.
/// - A positive result is stored only if the file's fingerprint is unchanged
///   across the parse. If the file was written while we read it (a torn read, or
///   the actively-streaming session file), we return the parse but don't cache
///   it, so the next list re-parses the settled bytes.
pub fn get_or_parse<F>(
    agent_type: AgentType,
    path: &Path,
    parse: F,
) -> Result<Option<ConversationSummary>, ParseError>
where
    F: FnOnce() -> Result<Option<ConversationSummary>, ParseError>,
{
    get_or_parse_with_companions(agent_type, path, &[], parse)
}

/// Cache a Codex summary or a clean `Ok(None)` until the current rollout
/// or any ancestor changes. A missing id is a dependency too. The caller
/// supplies its scan index and resolves every inherited id via the callback.
///
/// Callers MUST propagate transient open/read I/O errors as `Err(_)` rather
/// than degrading them to `Ok(None)`, so unreadable files are never cached
/// as empty. Used by parsers whose `Ok(None)` means the file was cleanly
/// read and intentionally skipped (e.g. an unstarted Codex `attached_thread`
/// side conversation), avoiding repeated reads on every background sync
/// sweep while still invalidating immediately once the file grows.
pub fn get_or_parse_codex<F>(
    path: &Path,
    by_rollout_id: &HashMap<&str, &Path>,
    parse: F,
) -> Result<Option<ConversationSummary>, ParseError>
where
    F: FnOnce(
        &mut dyn FnMut(&str) -> Option<PathBuf>,
    ) -> Result<Option<ConversationSummary>, ParseError>,
{
    // A revert or attached thread can depend on earlier rollouts. Their ids
    // are discovered only while parsing. Validate only those ids against the
    // same directory walk that selected the current rollout, including misses.
    type Ancestor = (String, Option<(PathBuf, FileToken)>);
    struct Entry {
        primary: FileToken,
        ancestors: Vec<Ancestor>,
        summary: Option<ConversationSummary>,
    }
    type Entries = Mutex<HashMap<PathBuf, std::sync::Arc<Entry>>>;
    static ROLLOUTS: OnceLock<Entries> = OnceLock::new();
    let entries = ROLLOUTS.get_or_init(|| Mutex::new(HashMap::new()));
    let unchanged = |entry: &Entry| {
        entry.ancestors.iter().all(|(id, expected)| {
            match (by_rollout_id.get(id.as_str()), expected) {
                (None, None) => true,
                (Some(path), Some((original, token))) => {
                    *path == original.as_path() && file_token(path) == Some(*token)
                }
                _ => false,
            }
        })
    };

    let primary = file_token(path);
    // Release the lock before any dependency I/O.
    let cached = entries.lock().ok().and_then(|map| map.get(path).cloned());
    if let Some(entry) = cached {
        if Some(entry.primary) == primary && unchanged(&entry) {
            return Ok(entry.summary.clone());
        }
    }

    let mut ancestors = Vec::new();
    let mut cacheable = true;
    let summary = parse(&mut |id| {
        let resolved = by_rollout_id.get(id).copied();
        let fingerprint = resolved.and_then(|p| file_token(p).map(|token| (p.to_owned(), token)));
        if resolved.is_some() && fingerprint.is_none() {
            cacheable = false;
        }
        ancestors.push((id.to_owned(), fingerprint));
        resolved.map(Path::to_owned)
    })?;
    if let Some(primary) = primary.filter(|token| cacheable && Some(*token) == file_token(path)) {
        let entry = Entry {
            primary,
            ancestors,
            summary: summary.clone(),
        };
        if unchanged(&entry) {
            if let Ok(mut map) = entries.lock() {
                map.insert(path.to_owned(), std::sync::Arc::new(entry));
            }
        }
    }
    Ok(summary)
}

/// [`get_or_parse`] for a summary that is a pure function of a FIXED SET of
/// files rather than one: the entry is keyed by `path` and invalidated when
/// `path` or any of `companions` changes (or appears, or disappears).
///
/// For agents that split one session across sibling files — Kiro writes the
/// event log to `<id>.jsonl` as a turn streams and rewrites the metadata in
/// `<id>.json` (title, working directory, model) when it ends — so neither file
/// alone decides the summary.
pub fn get_or_parse_with_companions<F>(
    agent_type: AgentType,
    path: &Path,
    companions: &[&Path],
    parse: F,
) -> Result<Option<ConversationSummary>, ParseError>
where
    F: FnOnce() -> Result<Option<ConversationSummary>, ParseError>,
{
    get_or_parse_inner(cache(), agent_type, path, companions, false, file_fingerprint, parse)
}

/// SQLite-backed variant of [`get_or_parse_with_companions`] that keys on
/// [`sqlite_ro::SqliteHeaderFingerprint`](super::sqlite_ro::SqliteHeaderFingerprint)
/// (plus companion files such as sidecar metadata) and also caches a clean
/// `Ok(None)` outcome (e.g. a non-empty trajectory store that currently holds
/// zero turns). Callers must still return `Err(_)` on transient open/lock
/// failures so unreadable files are never cached as empty.
pub fn get_or_parse_sqlite_with_companions<F>(
    agent_type: AgentType,
    db_path: &Path,
    companions: &[&Path],
    parse: F,
) -> Result<Option<ConversationSummary>, ParseError>
where
    F: FnOnce() -> Result<Option<ConversationSummary>, ParseError>,
{
    get_or_parse_inner(
        cache(),
        agent_type,
        db_path,
        companions,
        true,
        sqlite_fingerprint,
        parse,
    )
}

/// A shared database (ZCode) has one fingerprint for its entire session
/// list. Cache that list atomically, never a prefix or an individual row.
pub fn get_or_parse_sqlite_with_companions_batch<F>(
    agent_type: AgentType,
    db_path: &Path,
    companions: &[&Path],
    parse: F,
) -> Result<Vec<ConversationSummary>, ParseError>
where
    F: FnOnce() -> Result<Vec<ConversationSummary>, ParseError>,
{
    static BATCHES: OnceLock<Mutex<Cache<Vec<ConversationSummary>>>> = OnceLock::new();
    let batches = BATCHES.get_or_init(|| Mutex::new(HashMap::new()));
    get_or_parse_inner(
        batches,
        agent_type,
        db_path,
        companions,
        true,
        sqlite_fingerprint,
        || parse().map(Some),
    ).map(Option::unwrap_or_default)
}

fn get_or_parse_inner<T: Clone, F, FP>(
    entries: &Mutex<Cache<T>>,
    agent_type: AgentType,
    path: &Path,
    companions: &[&Path],
    cache_none: bool,
    compute_fp: FP,
    parse: F,
) -> Result<Option<T>, ParseError>
where
    FP: Fn(&Path, &[&Path]) -> Option<Fingerprint>,
    F: FnOnce() -> Result<Option<T>, ParseError>,
{
    // Can't fingerprint (file vanished, permission error, hot journal, …)
    // ⇒ bypass the cache: parse fresh and store nothing.
    let Some(fp_before) = compute_fp(path, companions) else {
        return parse();
    };

    // Fast path: a live fingerprint match returns the cached summary without
    // reading or parsing the file.
    if let Ok(map) = entries.lock() {
        if let Some(entry) = map.get(&agent_type).and_then(|m| m.get(path)) {
            if entry.fingerprint == fp_before && (entry.summary.is_some() || cache_none) {
                return Ok(entry.summary.clone());
            }
        }
    }

    // Miss or stale: parse with the lock released.
    let parsed = parse()?;

    // Cache only when the outcome is cacheable and the file didn't change while
    // we read it (`compute_fp(path, companions) == fp_before`).
    if (parsed.is_some() || cache_none)
        && compute_fp(path, companions).as_ref() == Some(&fp_before)
    {
        if let Ok(mut map) = entries.lock() {
            map.entry(agent_type).or_default().insert(
                path.to_path_buf(),
                CacheEntry {
                    fingerprint: fp_before,
                    summary: parsed.clone(),
                },
            );
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use std::cell::Cell;
    use std::io::Write;

    // NOTE: these tests share the process-global cache and run in parallel, so
    // they must NEVER mutate shared state (no `clear()`): each test uses a unique
    // `tempfile::tempdir()` path, so its `(AgentType, path)` keys can't collide
    // with another test's, and no test can wipe another's entry mid-assertion.
    fn dummy_agent(agent_type: AgentType, id: &str) -> ConversationSummary {
        ConversationSummary {
            id: id.to_string(),
            agent_type,
            folder_path: None,
            folder_name: None,
            title: None,
            started_at: Utc::now(),
            ended_at: None,
            message_count: 0,
            model: None,
            git_branch: None,
            parent_id: None,
            parent_tool_use_id: None,
            delegation_call_id: None,
            external_session_kind: None,
        }
    }

    fn dummy(id: &str) -> ConversationSummary {
        dummy_agent(AgentType::ClaudeCode, id)
    }

    fn write(path: &Path, bytes: &[u8]) {
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
    }

    fn append(path: &Path, bytes: &[u8]) {
        let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
    }

    #[test]
    fn caches_a_hit_and_reparses_when_the_file_grows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        write(&path, b"one line\n");

        let calls = Cell::new(0);
        let run = || {
            get_or_parse(AgentType::ClaudeCode, &path, || {
                calls.set(calls.get() + 1);
                Ok(Some(dummy("a")))
            })
            .unwrap()
        };

        // Miss → parse runs once.
        assert_eq!(run().unwrap().id, "a");
        assert_eq!(calls.get(), 1);

        // Unchanged file → hit, parse does NOT run again.
        assert_eq!(run().unwrap().id, "a");
        assert_eq!(calls.get(), 1);

        // Append grows the size → stale → parse runs again.
        append(&path, b"two line\n");
        assert!(run().is_some());
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn does_not_cache_a_none_result() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("not-a-convo.jsonl");
        write(&path, b"junk\n");

        let calls = Cell::new(0);
        let run = || {
            get_or_parse(AgentType::ClaudeCode, &path, || {
                calls.set(calls.get() + 1);
                Ok(None)
            })
        };

        assert!(run().unwrap().is_none());
        assert!(run().unwrap().is_none());
        // `None` may be a transient open failure (for the Option-returning
        // parsers), so it must NOT stick — the second call re-parses.
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn does_not_cache_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        write(&path, b"line\n");

        let calls = Cell::new(0);
        let run = || {
            get_or_parse(AgentType::ClaudeCode, &path, || {
                calls.set(calls.get() + 1);
                Err(ParseError::InvalidData("boom".to_string()))
            })
        };

        assert!(run().is_err());
        assert!(run().is_err());
        // A transient error must not stick — the second call re-parses.
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn does_not_cache_when_the_file_changes_during_parse() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("streaming.jsonl");
        write(&path, b"line\n");

        // The closure mutates the file mid-parse (simulating a write that races
        // the read, e.g. the actively-streaming session file). The post-parse
        // fingerprint then differs from the pre-parse one, so nothing is cached.
        let calls = Cell::new(0);
        let run = || {
            get_or_parse(AgentType::ClaudeCode, &path, || {
                calls.set(calls.get() + 1);
                append(&path, b"more\n");
                Ok(Some(dummy("s")))
            })
        };

        assert!(run().unwrap().is_some());
        assert!(run().unwrap().is_some());
        // Fingerprint changed across every parse ⇒ never memoized ⇒ re-parsed.
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn bypasses_the_cache_for_a_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gone.jsonl"); // never created

        let calls = Cell::new(0);
        let run = || {
            get_or_parse(AgentType::ClaudeCode, &path, || {
                calls.set(calls.get() + 1);
                Ok(Some(dummy("x")))
            })
        };

        // No fingerprint ⇒ parse every time, nothing cached.
        assert!(run().unwrap().is_some());
        assert!(run().unwrap().is_some());
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn keys_are_per_path() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.jsonl");
        let b = dir.path().join("b.jsonl");
        write(&a, b"a\n");
        write(&b, b"b\n");

        assert_eq!(
            get_or_parse(AgentType::ClaudeCode, &a, || Ok(Some(dummy("a"))))
                .unwrap()
                .unwrap()
                .id,
            "a"
        );
        // Distinct path ⇒ distinct entry; `a`'s cached value must not leak here.
        assert_eq!(
            get_or_parse(AgentType::ClaudeCode, &b, || Ok(Some(dummy("b"))))
                .unwrap()
                .unwrap()
                .id,
            "b"
        );
    }

    #[test]
    fn namespaces_by_agent_type_on_the_same_path() {
        let dir = tempfile::tempdir().unwrap();
        // Overlapping roots: two parsers scan the SAME file (same fingerprint).
        let path = dir.path().join("session.jsonl");
        write(&path, b"shared\n");

        // CodeBuddy parses and caches its summary for this path.
        let cb = get_or_parse(AgentType::CodeBuddy, &path, || {
            Ok(Some(dummy_agent(AgentType::CodeBuddy, "cb")))
        })
        .unwrap()
        .unwrap();
        assert_eq!(cb.agent_type, AgentType::CodeBuddy);

        // Pi scanning the same path must NOT hit CodeBuddy's entry: its closure
        // runs and it gets a Pi summary, not a stale CodeBuddy one.
        let pi_calls = Cell::new(0);
        let pi = get_or_parse(AgentType::Pi, &path, || {
            pi_calls.set(pi_calls.get() + 1);
            Ok(Some(dummy_agent(AgentType::Pi, "pi")))
        })
        .unwrap()
        .unwrap();
        assert_eq!(pi.agent_type, AgentType::Pi);
        assert_eq!(pi.id, "pi");
        assert_eq!(pi_calls.get(), 1);

        // And CodeBuddy still hits its own cached entry (no cross-eviction).
        let cb_calls = Cell::new(0);
        let cb2 = get_or_parse(AgentType::CodeBuddy, &path, || {
            cb_calls.set(cb_calls.get() + 1);
            Ok(Some(dummy_agent(AgentType::CodeBuddy, "cb2")))
        })
        .unwrap()
        .unwrap();
        assert_eq!(cb2.id, "cb"); // served from cache, closure not run
        assert_eq!(cb_calls.get(), 0);
    }

    // A companion is part of the key: rewriting it (Kiro's metadata file at
    // the end of a turn), creating it, or deleting it must each invalidate the
    // entry even though the keyed file never changed.
    #[test]
    fn a_companion_change_invalidates_the_entry() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("s.jsonl");
        let meta = dir.path().join("s.json");
        write(&log, b"event\n");

        let calls = Cell::new(0);
        let run = || {
            get_or_parse_with_companions(AgentType::Kiro, &log, &[&meta], || {
                calls.set(calls.get() + 1);
                Ok(Some(dummy_agent(AgentType::Kiro, "k")))
            })
            .unwrap()
        };

        assert!(run().is_some());
        assert!(run().is_some());
        assert_eq!(calls.get(), 1, "unchanged pair is a hit");

        // Companion appears.
        write(&meta, b"{}");
        assert!(run().is_some());
        assert_eq!(calls.get(), 2);
        assert!(run().is_some());
        assert_eq!(calls.get(), 2);

        // Companion rewritten with a different size.
        write(&meta, b"{\"title\":\"renamed\"}");
        assert!(run().is_some());
        assert_eq!(calls.get(), 3);

        // Companion removed.
        std::fs::remove_file(&meta).unwrap();
        assert!(run().is_some());
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn sqlite_caches_none_and_invalidates_on_wal_or_companion_update() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("session.db");
        let meta = dir.path().join("session.meta");
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT)", [])
            .unwrap();

        let calls = Cell::new(0);
        let run = |has_turn: bool| {
            get_or_parse_sqlite_with_companions(
                AgentType::Antigravity,
                &db,
                &[&meta],
                || {
                    calls.set(calls.get() + 1);
                    if has_turn {
                        Ok(Some(dummy_agent(AgentType::Antigravity, "agy")))
                    } else {
                        Ok(None)
                    }
                },
            )
            .unwrap()
        };

        assert!(run(false).is_none());
        assert!(run(false).is_none());
        assert_eq!(calls.get(), 1, "clean Ok(None) should hit cache");

        // Writing a row purely into -wal invalidates cached Ok(None).
        conn.execute("INSERT INTO items (id, v) VALUES (1, 'turn-1')", [])
            .unwrap();
        assert_eq!(run(true).unwrap().id, "agy");
        assert_eq!(calls.get(), 2);
        assert_eq!(run(true).unwrap().id, "agy");
        assert_eq!(calls.get(), 2);

        // Changing companion sidecar invalidates even when SQLite files are untouched.
        write(&meta, b"{\"cwd\":\"/tmp\"}");
        assert_eq!(run(true).unwrap().id, "agy");
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn sqlite_invalidates_on_same_mtime_in_place_update_and_skips_err() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("inplace.db");
        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT)", [])
                .unwrap();
            conn.execute("INSERT INTO items (id, v) VALUES (1, 'aaaa')", [])
                .unwrap();
        }

        let sentinel_time =
            SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let pin_mtime = || {
            let f = std::fs::OpenOptions::new().write(true).open(&db).unwrap();
            f.set_modified(sentinel_time).unwrap();
        };

        let calls = Cell::new(0);
        pin_mtime();
        let res_err = get_or_parse_sqlite_with_companions(AgentType::Antigravity, &db, &[], || {
            calls.set(calls.get() + 1);
            Err(ParseError::Io(std::io::Error::other("busy")))
        });
        assert!(res_err.is_err());

        let first = get_or_parse_sqlite_with_companions(AgentType::Antigravity, &db, &[], || {
            calls.set(calls.get() + 1);
            Ok(Some(dummy_agent(AgentType::Antigravity, "v1")))
        })
        .unwrap()
        .unwrap();
        assert_eq!(first.id, "v1");
        assert_eq!(calls.get(), 2);

        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute("UPDATE items SET v = 'bbbb' WHERE id = 1", [])
                .unwrap();
        }
        pin_mtime();

        let second = get_or_parse_sqlite_with_companions(AgentType::Antigravity, &db, &[], || {
            calls.set(calls.get() + 1);
            Ok(Some(dummy_agent(AgentType::Antigravity, "v2")))
        })
        .unwrap()
        .unwrap();
        assert_eq!(second.id, "v2");
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn codex_revalidates_ancestor_files_before_serving_a_cached_summary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("revert.jsonl");
        let base = dir.path().join("ancestor.jsonl");
        write(&path, b"revert");
        write(&base, b"ancestor");
        let index = HashMap::from([("original", base.as_path())]);
        let calls = Cell::new(0);
        let run = || {
            get_or_parse_codex(&path, &index, |resolve| {
                calls.set(calls.get() + 1);
                assert_eq!(resolve("original").as_deref(), Some(base.as_path()));
                Ok(Some(dummy_agent(AgentType::Codex, "child")))
            })
            .unwrap()
            .unwrap()
        };
        run();
        run();
        assert_eq!(calls.get(), 1);
        append(&base, b" restored");
        run();
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn get_or_parse_codex_caches_none_and_invalidates_on_append() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("attached-empty.jsonl");
        write(&path, b"preamble\n");

        let calls = Cell::new(0);
        let run = |has_turn: bool| {
            get_or_parse_codex(&path, &HashMap::new(), |_| {
                calls.set(calls.get() + 1);
                if has_turn {
                    Ok(Some(dummy_agent(AgentType::Codex, "c")))
                } else {
                    Ok(None)
                }
            })
            .unwrap()
        };

        assert!(run(false).is_none());
        assert!(run(false).is_none());
        assert_eq!(calls.get(), 1, "clean Ok(None) should hit cache");

        append(&path, b"user turn\n");
        let parsed = run(true).expect("appended file invalidates Ok(None)");
        assert_eq!(parsed.id, "c");
        assert_eq!(calls.get(), 2);

        // Errors must never be cached as empty.
        let err_path = dir.path().join("unreadable.jsonl");
        write(&err_path, b"x\n");
        let err_calls = Cell::new(0);
        let run_err = || {
            get_or_parse_codex(&err_path, &HashMap::new(), |_| {
                err_calls.set(err_calls.get() + 1);
                Err(ParseError::Io(std::io::Error::other("transient read error")))
            })
        };
        assert!(run_err().is_err());
        assert!(run_err().is_err());
        assert_eq!(err_calls.get(), 2);
    }
}
