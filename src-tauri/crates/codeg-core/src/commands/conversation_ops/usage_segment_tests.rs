//! Accounting for a conversation with more than one backing session. These
//! fixtures use only disposable roots, including when two ids are identical.

use super::*;
use crate::db::service::token_usage_service as store;
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::parsers::codex::write_packed_usage_fixture;
use codeg_history::segments::last_item;
use sea_orm::TransactionTrait;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const PARENT: &str = "01a0e500-0000-7000-8000-000000000001";
const WORKER: &str = "01a0e501-0000-7000-8000-000000000002";

fn row(n: u32, kind: &str, payload: Value) -> String {
    let ts = format!("2026-09-21T02:00:{n:02}Z");
    format!("{}\n", json!({"type": kind, "timestamp": ts, "ordinal": n, "payload": payload}))
}

fn tokens(n: u32, input: u32) -> String {
    row(n, "event_msg", json!({"type":"token_count","info":{"total_token_usage":{
        "input_tokens": input, "output_tokens": input / 10, "cached_input_tokens": 0
    }}}))
}

fn worker(home: &Path) -> PathBuf {
    home.join("sessions").join(format!("rollout-2026-09-21T10-00-01-{WORKER}.jsonl"))
}

fn fixture(home: &Path, archived: bool, launch: bool, input: u32) {
    let dir = home.join(if archived { "archived_sessions" } else { "sessions" });
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir_all(home.join("sessions")).unwrap();
    let path = dir.join(format!("rollout-2026-09-21T10-00-00-{PARENT}.jsonl"));
    let mut lines = [
        row(0, "session_meta", json!({"id": PARENT})),
        row(1, "event_msg", json!({"type":"user_message", "message":"delegate"})),
        row(2, "event_msg", json!({"type":"agent_message", "message":"running"})),
        tokens(3, 100),
    ].concat();
    if launch {
        lines.push_str(&row(4, "event_msg", json!({"type":"item_completed","item":{
            "type":"SubAgentActivity","id":"call-1","agent_thread_id":WORKER,"kind":"started"
        }})));
        fs::write(worker(home), [
            row(0, "session_meta", json!({"id":WORKER, "parent_thread_id":PARENT})),
            tokens(5, input),
        ].concat()).unwrap();
    }
    if archived {
        write_packed_usage_fixture(&path.with_extension("jsonl.zst"), &lines);
    } else {
        fs::write(path, lines).unwrap();
    }
}

fn codex(home: &Path, current: bool) -> HistorySegment {
    HistorySegment {
        label: segment_label(current.then_some(1)),
        instance: if current { "codex@new" } else { "codex" }.parse().unwrap(),
        kind: AgentType::Codex,
        external_id: Some(PARENT.to_owned()),
        env: Some(AgentEnv::from_overrides(BTreeMap::from([(
            "CODEX_HOME".to_owned(), home.to_string_lossy().into_owned(),
        )]))),
        stretch: Stretch::default(),
        opened_at: None,
        is_current: current,
    }
}

fn read(segments: &[HistorySegment], mode: UsageRead) -> Result<SegmentsRead, AppCommandError> {
    let fallback = SessionFallback { folder_path: None, created_at: Utc::now() };
    read_segments(segments.to_vec(), &fallback, ReadPurpose::Usage(UsageBatch::default(), mode))
}

fn spent(result: &SegmentsRead) -> i64 {
    facts_from_turns(&result.turns, &result.agents, None)
        .iter()
        .map(|row| row.total_tokens())
        .sum()
}

#[test]
fn joined_workers_are_guarded_per_segment_and_account() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    fixture(a.path(), false, true, 20);
    fixture(b.path(), false, true, 70);
    let history = [codex(a.path(), false), codex(b.path(), true)];
    let read_once = read(&history, UsageRead::Projection(None)).unwrap();
    assert_eq!(spent(&read_once), 132 + 187);
    let watch = read_once.usage.checkpoint.unwrap();
    let frame = usage_blocks::watch_frame(&watch).unwrap();
    let group = SegmentWatches::from_watch(&frame).unwrap();
    let earlier = group.get(&history[0].watch_key().unwrap()).unwrap();
    let later = group.get(&history[1].watch_key().unwrap()).unwrap();
    assert_ne!(earlier, later);
    for home in [a.path(), b.path()] {
        let path = worker(home);
        let bytes = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        for mode in [UsageRead::Projection(Some(watch.clone())), UsageRead::Full(Some(watch.clone()))] {
            assert!(read(&history, mode).is_err(), "missing billed worker must leave all facts retryable");
        }
        fs::write(path, bytes).unwrap();
        assert_eq!(spent(&read(&history, UsageRead::Full(Some(watch.clone()))).unwrap()), 319);
    }

    // A rewritten parent that no longer launches the worker is a genuine
    // rollback. No monotonic-total rule should keep that old charge.
    fixture(b.path(), false, false, 0);
    fs::remove_file(worker(b.path())).unwrap();
    let corrected = read(&history, UsageRead::Full(Some(watch))).unwrap();
    assert_eq!(spent(&corrected), 132 + 110);
    let next = usage_blocks::watch_frame(&corrected.usage.checkpoint.unwrap()).unwrap();
    let next = SegmentWatches::from_watch(&next).unwrap();
    assert!(next.get(&history[1].watch_key().unwrap()).is_none());
    assert!(next.get(&history[0].watch_key().unwrap()).is_some());
}

#[test]
fn archived_segment_and_its_cut_use_the_same_accounting_inventory() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    fixture(a.path(), true, true, 20);
    fixture(b.path(), false, false, 0);
    let mut old = codex(a.path(), false);
    let mut reader = SegmentReader::with_usage_batch(UsageBatch::default());
    let events = reader.events(old.at().unwrap()).unwrap();
    old.stretch.until = Some(last_item(&events).expect("archive items").clone());
    let history = [old, codex(b.path(), true)];
    let billed = read(&history, UsageRead::Projection(None)).unwrap();
    assert!(billed.unread.is_empty());
    assert_eq!(spent(&billed), 132 + 110);
    fs::remove_file(worker(a.path())).unwrap();
    assert!(read(&history, UsageRead::Full(billed.usage.checkpoint)).is_err());
}

#[tokio::test]
async fn opening_a_segment_transfers_only_the_previous_workers_not_the_main_cursor() {
    use crate::db::entities::token_usage_turn;
    use sea_orm::EntityTrait;

    let home = tempfile::tempdir().unwrap();
    let next = tempfile::tempdir().unwrap();
    fixture(home.path(), false, true, 70);
    fixture(next.path(), false, false, 0);
    let old = codex(home.path(), false);
    let mut initial = old.clone();
    initial.is_current = true;
    let first = read(&[initial], UsageRead::Projection(None)).unwrap();
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/usage-joined").await;
    let id = seed_conversation(&db, folder, AgentType::Codex).await;
    conversation_service::bind_external_id(&db.conn, id, PARENT, &[]).await.unwrap();
    let facts = facts_from_turns(&first.turns, &first.agents, None);
    store::commit_usage(&db.conn, id, Utc::now(), &facts, 2, first.usage.checkpoint, None)
        .await.unwrap();
    let saved = token_usage_turn::Entity::find().all(&db.conn).await.unwrap();
    let txn = db.conn.begin().await.unwrap();
    store::open_usage_segment(&txn, id, "codex", Some(PARENT), "codex").await.unwrap();
    txn.commit().await.unwrap();
    let checkpoint = store::load_checkpoint(&db.conn, id).await.unwrap().unwrap();
    assert_eq!(usage_blocks::split(&checkpoint).unwrap().1.len(), 1);
    let watches = store::watched_children(&db.conn).await.unwrap();
    let group = SegmentWatches::from_watch(&watches[0].2).unwrap();
    assert!(group.get(&old.watch_key().unwrap()).is_some());
    fs::remove_file(worker(home.path())).unwrap();
    let history = [old, codex(next.path(), true)];
    assert!(read(&history, UsageRead::Projection(Some(checkpoint))).is_err());
    assert_eq!(token_usage_turn::Entity::find().all(&db.conn).await.unwrap(), saved);
}

#[cfg(not(unix))]
#[test]
fn a_sliced_antigravity_segment_preserves_its_worker_guard() {
    use crate::parsers::antigravity as agy;
    let home = tempfile::tempdir().unwrap();
    let next = tempfile::tempdir().unwrap();
    let sessions = home.path().join(agy::CLI_SUBDIR).join(agy::SESSIONS_DIR_NAME);
    fs::create_dir_all(&sessions).unwrap();
    agy::write_test_billed_swarm_pair(&sessions, "agy-parent", "agy-child");
    fixture(next.path(), false, false, 0);
    let old = HistorySegment {
        label: segment_label(None),
        kind: AgentType::Antigravity,
        instance: AgentInstanceId::default_for(AgentType::Antigravity),
        external_id: Some("agy-parent".to_owned()),
        env: Some(AgentEnv::from_overrides(BTreeMap::from([(
            "GEMINI_HOME".to_owned(), home.path().to_string_lossy().into_owned(),
        )]))),
        stretch: Stretch { first_label: Some(segment_label(None)), ..Stretch::default() },
        opened_at: None,
        is_current: false,
    };
    let history = [old, codex(next.path(), true)];
    let first = read(&history, UsageRead::Projection(None)).unwrap();
    assert_eq!(spent(&first), 950 + 110);
    fs::remove_file(sessions.join("agy-child.db")).unwrap();
    assert!(read(&history, UsageRead::Full(first.usage.checkpoint)).is_err());
}
