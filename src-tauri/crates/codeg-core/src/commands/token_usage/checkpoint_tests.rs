use super::*;
use crate::db::entities::{agent_setting, token_usage_turn};
use crate::db::service::{agent_setting_service, conversation_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::models::AgentType;
use sea_orm::sea_query::Expr;
use sea_orm::{ConnectionTrait, QueryOrder};
use std::io::Write;

#[tokio::test]
async fn incremental_usage_survives_reopen_rollback_and_manual_rebuild() {
    let _serial = SYNC_TESTS_SERIAL.lock().await;
    let db = fresh_in_memory_db().await;
    let conn = &db.conn;
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join("projects").join("usage-test");
    std::fs::create_dir_all(&project).unwrap();
    let path = project.join("usage-session.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    writeln!(file, "{}", serde_json::json!({
        "type": "user",
        "uuid": "u1",
        "timestamp": "2026-04-03T10:00:00Z",
        "message": {
            "content": "ping"
        }
    })).unwrap();
    writeln!(file, "{}", serde_json::json!({
        "type": "assistant",
        "uuid": "a1",
        "parentUuid": "u1",
        "timestamp": "2026-04-03T10:00:02Z",
        "message": {
            "id": "one",
            "model": "claude-sonnet-4-6",
            "content": [
                {
                    "type": "text",
                    "text": "pong"
                }
            ],
            "usage": {
                "input_tokens": 10,
                "output_tokens": 2,
                "cache_read_input_tokens": 4
            }
        }
    })).unwrap();
    agent_setting_service::ensure_defaults(
        conn,
        &[agent_setting_service::AgentDefaultInput {
            agent_type: AgentType::ClaudeCode,
            registry_id: "claude-code".into(),
            default_sort_order: 0,
        }],
    )
    .await
    .unwrap();
    let env = serde_json::json!({"CLAUDE_CONFIG_DIR": home.path()});
    agent_setting::Entity::update_many()
        .col_expr(agent_setting::Column::EnvJson, Expr::value(env.to_string()))
        .exec(conn)
        .await
        .unwrap();
    let folder = seed_folder(&db, "/tmp/tu-projection").await;
    let id = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
    conversation_service::bind_external_id(conn, id, "usage-session", &[]).await.unwrap();

    let emitter = EventEmitter::Noop;
    let sync = |mode| token_usage_sync_core(conn, &emitter, mode);
    let first = sync(TokenUsageSyncMode::Incremental).await.unwrap();
    assert_eq!((first.synced, first.tokens_written), (1, 16));
    let saved = usage_service::load_checkpoint(conn, id).await.unwrap().unwrap();
    let unchanged = sync(TokenUsageSyncMode::Incremental).await.unwrap();
    assert_eq!(unchanged.skipped, 1);
    assert_ne!(first.sync_id, unchanged.sync_id);

    // This failure occurs after the delta was applied, just before commit.
    writeln!(file, "{}", serde_json::json!({
        "type": "assistant",
        "uuid": "a2",
        "parentUuid": "a1",
        "timestamp": "2026-04-03T10:00:03Z",
        "message": {
            "id": "two",
            "model": "claude-sonnet-4-6",
            "content": [
                {
                    "type": "text",
                    "text": "done"
                }
            ],
            "usage": {
                "input_tokens": 5,
                "output_tokens": 1
            }
        }
    })).unwrap();
    drop(file);
    usage_service::mark_stale_for_reparse(conn, id).await.unwrap();
    conn.execute_unprepared(
        "CREATE TRIGGER reject_cursor BEFORE INSERT ON token_usage_checkpoint
         BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
    ).await.unwrap();
    let failed = sync(TokenUsageSyncMode::Incremental).await.unwrap();
    assert_eq!(failed.failed, 1);
    assert_eq!(usage_service::load_checkpoint(conn, id).await.unwrap(), Some(saved));
    let prior = token_usage_turn::Entity::find().all(conn).await.unwrap();
    assert_eq!(prior.iter().map(|r| r.total_tokens).sum::<i64>(), 16);
    assert!(usage_service::list_sync_candidates(conn).await.unwrap()[0].is_stale());
    conn.execute_unprepared("DROP TRIGGER reject_cursor").await.unwrap();

    let resumed = sync(TokenUsageSyncMode::Incremental).await.unwrap();
    assert_eq!((resumed.synced, resumed.tokens_written), (1, 22));
    let ordered = || token_usage_turn::Entity::find().order_by_asc(token_usage_turn::Column::Id);
    let after = ordered().all(conn).await.unwrap();
    assert!(usage_service::load_checkpoint(conn, id).await.unwrap().is_some());
    let rebuilt = sync(TokenUsageSyncMode::Full).await.unwrap();
    assert_eq!(rebuilt.tokens_written, resumed.tokens_written);
    assert_eq!(ordered().all(conn).await.unwrap(), after);
    assert!(usage_service::load_checkpoint(conn, id).await.unwrap().is_none());
}

#[tokio::test]
async fn accounting_revision_only_invalidates_affected_rows() {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/tu-revision").await;
    let codex = seed_conversation(&db, folder, AgentType::Codex).await;
    let claude = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
    for row in usage_service::list_sync_candidates(&db.conn).await.unwrap() {
        let version = row.revision() + i32::from(row.id == claude);
        usage_service::commit_usage(&db.conn, row.id, row.updated_at, &[], version, None, row.generation)
            .await
            .unwrap();
    }
    let candidates = usage_service::list_sync_candidates(&db.conn).await.unwrap();
    assert!(candidates.iter().any(|row| row.id == codex && !row.is_stale()));
    assert!(candidates.iter().any(|row| row.id == claude && row.is_stale()));
    usage_service::invalidate_imported_source(&db.conn, claude).await.unwrap();
    let after = usage_service::list_sync_candidates(&db.conn).await.unwrap();
    let imported = after.iter().find(|c| c.id == claude).unwrap();
    assert!(imported.is_stale());
    assert!(imported.synced_revision.is_none());
    let racing = candidates.iter().find(|c| c.id == claude).unwrap();
    assert!(usage_service::commit_usage(
        &db.conn, claude, racing.updated_at, &[], racing.revision(), Some(vec![42]), racing.generation,
    ).await.is_err());
    assert!(usage_service::load_checkpoint(&db.conn, claude).await.unwrap().is_none());
}

/// A real packed source outside sessions/ must be charged on upgrade, indexed
/// without projecting the answer away and left out of ordinary chat reads.
#[tokio::test]
async fn codex_archive_revision_backfills_once_and_preserves_the_original_for_search() {
    use crate::commands::conversation_ops::get_folder_conversation_core;
    use crate::models::ContentBlock;
    use crate::parsers::codex::write_packed_usage_fixture;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Index(AtomicBool);

    #[async_trait::async_trait]
    impl ParsedConversation for Index {
        async fn parsed(&self, _: i32, _: DateTime<Utc>, detail: &DbConversationDetail) {
            assert!(detail.turns.iter().flat_map(|turn| &turn.blocks).any(
                |block| matches!(block, ContentBlock::Text { text } if text.contains("archive answer"))
            ));
            self.0.store(true, Ordering::Relaxed);
        }
    }

    let _serial = SYNC_TESTS_SERIAL.lock().await;
    let db = fresh_in_memory_db().await;
    let conn = &db.conn;
    let home = tempfile::tempdir().unwrap();
    let archived = home.path().join("archived_sessions");
    std::fs::create_dir(&archived).unwrap();
    let path = archived.join("rollout-2026-11-20T10-30-00-thread.jsonl.zst");
    let jsonl = r#"{"timestamp":"2026-11-20T10:30:00Z","type":"session_meta","payload":{"id":"thread"}}
{"timestamp":"2026-11-20T10:30:01Z","type":"turn_context","payload":{"model":"model-a"}}
{"timestamp":"2026-11-20T10:30:02Z","type":"event_msg","payload":{"type":"user_message","message":"ping"}}
{"timestamp":"2026-11-20T10:30:03Z","type":"event_msg","payload":{"type":"agent_message","message":"archive answer"}}
{"timestamp":"2026-11-20T10:30:04Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":33,"cached_input_tokens":2,"cache_write_input_tokens":3,"output_tokens":5,"total_tokens":38}}}}
"#;
    write_packed_usage_fixture(&path, jsonl);
    agent_setting_service::ensure_defaults(
        conn,
        &[agent_setting_service::AgentDefaultInput {
            agent_type: AgentType::Codex,
            registry_id: "codex".into(),
            default_sort_order: 0,
        }],
    )
    .await
    .unwrap();
    let env = serde_json::json!({"CODEX_HOME": home.path()});
    agent_setting::Entity::update_many()
        .col_expr(agent_setting::Column::EnvJson, Expr::value(env.to_string()))
        .exec(conn)
        .await
        .unwrap();
    let folder = seed_folder(&db, "/tmp/tu-archive").await;
    let id = seed_conversation(&db, folder, AgentType::Codex).await;
    conversation_service::bind_external_id(conn, id, "thread", &[]).await.unwrap();
    let updated = conversation_service::get_by_id(conn, id).await.unwrap().updated_at;
    app_metadata_service::upsert_value(conn, FACT_SCHEMA_VERSION_KEY, FACT_SCHEMA_VERSION)
        .await
        .unwrap();
    // Earlier versions could stamp an archive-only thread as current with zero facts.
    usage_service::commit_usage(conn, id, updated, &[], 0, None, None).await.unwrap();
    assert_eq!(token_usage_status_core(conn).await.unwrap().stale_conversations, 1);

    let emitter = EventEmitter::Noop;
    let sync = |mode| token_usage_sync_core(conn, &emitter, mode);
    let first = sync(TokenUsageSyncMode::Incremental).await.unwrap();
    assert_eq!((first.synced, first.tokens_written), (1, 38));
    let saved = token_usage_turn::Entity::find().all(conn).await.unwrap();
    assert_eq!(saved.len(), 1);
    let row = &saved[0];
    assert_eq!(
        (row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_creation_tokens),
        (28, 5, 2, 3)
    );
    assert!(usage_service::load_checkpoint(conn, id).await.unwrap().is_none());
    assert_eq!(sync(TokenUsageSyncMode::Incremental).await.unwrap().skipped, 1);
    assert!(get_folder_conversation_core(conn, id).await.unwrap().0.turns.is_empty());

    usage_service::mark_stale_for_reparse(conn, id).await.unwrap();
    let index = Index(AtomicBool::new(false));
    let indexed = token_usage_sync_core_with(
        conn, &emitter, TokenUsageSyncMode::Incremental, Some(&index),
    ).await.unwrap();
    assert_eq!(indexed.tokens_written, 38);
    assert!(index.0.load(Ordering::Relaxed));
    assert_eq!(sync(TokenUsageSyncMode::Full).await.unwrap().tokens_written, 38);
    assert_eq!(token_usage_turn::Entity::find().all(conn).await.unwrap(), saved);

    // An unreadable archive is retryable. Neither its facts nor its revision
    // should be replaced until a subsequent pass reads the source successfully.
    std::fs::write(&path, b"not a zstd frame").unwrap();
    usage_service::invalidate_imported_source(conn, id).await.unwrap();
    assert_eq!(sync(TokenUsageSyncMode::Incremental).await.unwrap().failed, 1);
    assert_eq!(token_usage_turn::Entity::find().all(conn).await.unwrap(), saved);
    assert!(usage_service::list_sync_candidates(conn).await.unwrap()[0].revision_changed());
    write_packed_usage_fixture(&path, jsonl);
    assert_eq!(sync(TokenUsageSyncMode::Incremental).await.unwrap().tokens_written, 38);
    assert_eq!(token_usage_turn::Entity::find().all(conn).await.unwrap(), saved);
}

#[tokio::test]
async fn codex_upgrade_settles_a_missing_source_without_rebuilding_other_agents() {
    let _serial = SYNC_TESTS_SERIAL.lock().await;
    let db = fresh_in_memory_db().await;
    let conn = &db.conn;
    let folder = seed_folder(&db, "/tmp/tu-archive-missing").await;
    let id = seed_conversation(&db, folder, AgentType::Codex).await;
    seed_conversation(&db, folder, AgentType::ClaudeCode).await;
    seed_conversation(&db, folder, AgentType::Antigravity).await;
    app_metadata_service::upsert_value(conn, FACT_SCHEMA_VERSION_KEY, FACT_SCHEMA_VERSION)
        .await
        .unwrap();
    for row in usage_service::list_sync_candidates(conn).await.unwrap() {
        let fact = UsageFact {
            turn_key: "kept".into(),
            occurred_at: row.updated_at,
            model: None,
            input_tokens: 4,
            output_tokens: 3,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
            duration_ms: 0,
        };
        usage_service::commit_usage(conn, row.id, row.updated_at, &[fact], 0, None, None)
            .await
            .unwrap();
    }
    let order = || token_usage_turn::Entity::find().order_by_asc(token_usage_turn::Column::Id);
    let saved = order().all(conn).await.unwrap();
    let result = token_usage_sync_core(conn, &EventEmitter::Noop, TokenUsageSyncMode::Incremental)
        .await
        .unwrap();
    assert_eq!((result.lost, result.skipped), (1, 2));
    assert_eq!(order().all(conn).await.unwrap(), saved);
    for row in usage_service::list_sync_candidates(conn).await.unwrap() {
        assert_eq!(row.synced_revision.is_some(), row.id == id);
        assert!(!row.is_stale());
    }
}
