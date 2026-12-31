//! One manifest plus separately updatable blocks for large checkpoints.
//! Small and pre-upgrade checkpoints still occupy just their original row.
use sea_orm::{
    ConnectionTrait, DatabaseConnection, DatabaseTransaction, DbBackend, EntityTrait,
    FromQueryResult, Statement, Value,
};

use super::{checkpoint, DbError, INSERT_CHUNK};
use crate::parsers::usage_blocks;

#[derive(FromQueryResult)]
struct Part {
    block_key: Option<String>,
    data: Option<Vec<u8>>,
}

/// Read one SQLite snapshot in one statement. UNION ALL avoids duplicating
/// the manifest per block. NULL denotes the parent, not an ordering rule.
pub async fn load_checkpoint(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<Vec<u8>>, DbError> {
    let rows = Part::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "SELECT NULL AS block_key, data FROM token_usage_checkpoint WHERE conversation_id = ?
         UNION ALL
         SELECT block_key, data FROM token_usage_checkpoint_block WHERE conversation_id = ?",
        [conversation_id.into(), conversation_id.into()],
    ))
    .all(conn)
    .await?;
    let mut header = None;
    let mut blocks = Vec::new();
    for row in rows {
        if let Some(key) = row.block_key {
            blocks.push((key, row.data.unwrap_or_default()));
        } else {
            header = row.data;
        }
    }
    if blocks.is_empty() && !header.as_deref().is_some_and(usage_blocks::is_manifest) {
        return Ok(header);
    }

    // Salvage independently verifiable ownership even if the manifest or a
    // sibling is corrupt. A required but absent watch must be distinguishable
    // from a parent which never had workers. The codec encodes an empty watch
    // as an unverifiable marker, just as it does for a full rebuild.
    let header = header.unwrap_or_default();
    let watch = blocks
        .iter()
        .find(|(key, _)| key == "watch")
        .map(|(_, data)| data.clone())
        .or_else(|| usage_blocks::is_watch_manifest(&header).then(Vec::new));
    Ok(usage_blocks::join(&header, blocks)
        .or_else(|| watch.and_then(usage_blocks::watch_only)))
}

#[derive(FromQueryResult)]
struct Watch {
    conversation_id: i32,
    external_id: String,
    data: Vec<u8>,
}

/// Keep both predicates aligned with the partial indexes in the migration.
/// The second branch returns an empty marker for an absent required watch,
/// so a damaged checkpoint cannot disappear from the next staleness check.
pub async fn watched_children(
    conn: &DatabaseConnection,
) -> Result<Vec<(i32, String, Vec<u8>)>, DbError> {
    let rows = Watch::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "WITH watches AS (
             SELECT conversation_id, data FROM token_usage_checkpoint_block
             WHERE block_key = 'watch'
             UNION ALL
             SELECT h.conversation_id, x'' AS data FROM token_usage_checkpoint h
             WHERE length(h.data) = 40 AND substr(h.data, 1, 8) = x'6367756201000001'
               AND NOT EXISTS (
                   SELECT 1 FROM token_usage_checkpoint_block b
                   WHERE b.conversation_id = h.conversation_id AND b.block_key = 'watch'
               )
         )
         SELECT w.conversation_id, coalesce(c.external_id, '') AS external_id, w.data
         FROM watches w JOIN conversation c ON c.id = w.conversation_id
         WHERE c.deleted_at IS NULL AND (
           ((c.agent_type = 'codex' OR (? AND c.agent_type = 'antigravity'))
             AND c.external_id IS NOT NULL)
           OR substr(w.data, 1, 8) = x'6367756201000000')",
        [Value::from(cfg!(not(unix)))],
    ))
    .all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| (r.conversation_id, r.external_id, r.data))
        .collect())
}

#[derive(FromQueryResult)]
struct ImportWatch {
    revision: i32,
    data: Vec<u8>,
}

pub(super) async fn drop_all(
    conn: &impl ConnectionTrait,
    id: i32,
) -> Result<(), DbError> {
    checkpoint::Entity::delete_by_id(id).exec(conn).await?;
    conn.execute_raw(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "DELETE FROM token_usage_checkpoint_block WHERE conversation_id = ?",
        [id.into()],
    ))
    .await?;
    Ok(())
}

/// An explicit re-import must not resume old replay state. Retain only the
/// watch bound to the original session so an absent worker is still
/// detectable. The caller has already marked the source stale in this txn.
pub(super) async fn invalidate(txn: &DatabaseTransaction, id: i32) -> Result<(), DbError> {
    if let Some(watch) = previous_watch(txn, id).await? {
        Prepared::new(usage_blocks::watch_only(watch.data))
            .save(txn, id, watch.revision)
            .await?;
    } else {
        checkpoint::Entity::delete_by_id(id).exec(txn).await?;
    }
    Ok(())
}

pub(super) async fn open_segment(
    txn: &DatabaseTransaction,
    id: i32,
    instance: &str,
    external: Option<&str>,
    revision: i32,
) -> Result<(), DbError> {
    use usage_blocks::SegmentWatches;
    let Some(old) = previous_watch(txn, id).await? else {
        return drop_all(txn, id).await;
    };
    let mut group = SegmentWatches::from_watch(&old.data);
    if group.is_none() {
        let Some(external) = external else {
            return drop_all(txn, id).await;
        };
        let label = crate::db::service::conversation_search_service::current_label(txn, id).await?;
        let key = SegmentWatches::key(&label, instance, external);
        group.get_or_insert_with(SegmentWatches::default).set(key, Some(old.data));
    }
    let bytes = group.unwrap_or_default().checkpoint()
        .map_err(|error| DbError::Conflict(error.into()))?;
    Prepared::new(bytes).save(txn, id, revision).await
}

async fn previous_watch(txn: &DatabaseTransaction, id: i32) -> Result<Option<ImportWatch>, DbError> {
    Ok(ImportWatch::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "SELECT h.revision, coalesce(b.data, x'') AS data
         FROM token_usage_checkpoint h
         JOIN conversation c ON c.id = h.conversation_id
         LEFT JOIN token_usage_checkpoint_block b
           ON b.conversation_id = h.conversation_id AND b.block_key = 'watch'
         WHERE h.conversation_id = ?
           AND (c.agent_type = 'codex' OR (? AND c.agent_type = 'antigravity')
                OR substr(b.data, 1, 8) = x'6367756201000000')
           AND (b.block_key IS NOT NULL OR
                (length(h.data) = 40 AND substr(h.data, 1, 8) = x'6367756201000001'))",
        [Value::from(id), Value::from(cfg!(not(unix)))],
    ))
    .one(txn)
    .await?)
}

#[derive(Default)]
pub(super) struct Prepared {
    data: Option<Vec<u8>>,
    blocks: Vec<(String, Vec<u8>)>,
}

impl Prepared {
    /// Split before taking the writer lock. Keep unsupported formats intact.
    pub(super) fn new(bytes: Option<Vec<u8>>) -> Self {
        match bytes.as_deref().and_then(usage_blocks::split) {
            Some((manifest, blocks)) => Self {
                data: Some(manifest),
                blocks,
            },
            None => Self {
                data: bytes,
                blocks: Vec::new(),
            },
        }
    }

    pub(super) async fn save(
        self,
        txn: &DatabaseTransaction,
        id: i32,
        revision: i32,
    ) -> Result<(), DbError> {
        if self.data.is_none() && revision == 0 {
            // Invalidation, orphan pruning and schema rebuilds use this same
            // parent delete. SQLite removes the dependent blocks atomically.
            checkpoint::Entity::delete_by_id(id).exec(txn).await?;
            return Ok(());
        }

        txn.execute_raw(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "INSERT INTO token_usage_checkpoint (conversation_id, revision, data)
             VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET
             revision = excluded.revision, data = excluded.data
             WHERE revision != excluded.revision OR data IS NOT excluded.data",
            [id.into(), revision.into(), self.data.into()],
        ))
        .await?;

        let mut blocks = self.blocks;

        // Remove obsolete keys, including every block when returning to an
        // inline or empty checkpoint (even if the parent row was already NULL
        // and unchanged, so orphaned blocks are still cleaned up). The codec
        // limits the key set to 512 per parent.
        let mut sql =
            "DELETE FROM token_usage_checkpoint_block WHERE conversation_id = ?".to_owned();
        let mut params = vec![Value::from(id)];
        if !blocks.is_empty() {
            sql.push_str(" AND block_key NOT IN (");
            sql.push_str(&vec!["?"; blocks.len()].join(", "));
            sql.push(')');
            params.extend(blocks.iter().map(|(key, _)| Value::from(key.as_str())));
        }
        txn.execute_raw(Statement::from_sql_and_values(DbBackend::Sqlite, sql, params))
            .await?;

        // Check the bytes in SQLite even if the manifest stayed identical.
        // This repairs missing/corrupt blocks on the next successful parse
        // without rewriting intact siblings or loading old blobs into Rust.
        for chunk in blocks.chunks_mut(INSERT_CHUNK) {
            let tuples = vec!["(?, ?, ?)"; chunk.len()].join(", ");
            let sql = format!(
                "INSERT INTO token_usage_checkpoint_block (conversation_id, block_key, data)
                 VALUES {tuples} ON CONFLICT(conversation_id, block_key) DO UPDATE SET
                 data = excluded.data WHERE data IS NOT excluded.data"
            );
            let values = chunk.iter_mut().flat_map(|(key, data)| {
                [
                    Value::from(id),
                    std::mem::take(key).into(),
                    std::mem::take(data).into(),
                ]
            });
            txn.execute_raw(Statement::from_sql_and_values(DbBackend::Sqlite, sql, values))
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::entities::{conversation, token_usage_sync};
    use crate::db::service::{conversation_service, token_usage_service as service};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;
    use crate::parsers::usage_blocks::fixture;
    use chrono::Utc;

    async fn save(conn: &DatabaseConnection, id: i32, bytes: Vec<u8>) -> Result<(), DbError> {
        service::commit_usage(conn, id, Utc::now(), &[], 1, Some(bytes), None).await?;
        Ok(())
    }

    async fn keys(conn: &DatabaseConnection) -> Vec<String> {
        conn.query_all_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT block_key FROM token_usage_checkpoint_block ORDER BY block_key".to_owned(),
        ))
        .await
        .unwrap()
        .iter()
        .map(|r| r.try_get_by_index::<String>(0).unwrap())
        .collect()
    }

    #[tokio::test]
    async fn identical_blocks_are_never_rewritten_and_a_failed_tail_rolls_back_the_manifest() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-blocks").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;
        save(conn, id, fixture(1)).await.unwrap();
        assert_eq!(keys(conn).await, ["m000", "m001", "m002"]);
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(fixture(1)));

        // Only the last block may change. Reject any full delete/reinsert
        // and even a no-op UPDATE on a block with identical bytes.
        conn.execute_unprepared(
            "CREATE TRIGGER reject_rewrites BEFORE UPDATE ON token_usage_checkpoint_block
             WHEN OLD.block_key != 'm002' OR NEW.data IS OLD.data
             BEGIN SELECT RAISE(ABORT, 'unnecessary update'); END",
        ).await.unwrap();
        conn.execute_unprepared(
            "CREATE TRIGGER reject_replacement BEFORE DELETE ON token_usage_checkpoint_block
             BEGIN SELECT RAISE(ABORT, 'unnecessary delete'); END",
        ).await.unwrap();
        save(conn, id, fixture(1)).await.unwrap();
        save(conn, id, fixture(2)).await.unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(fixture(2)));

        let stamp = token_usage_sync::Entity::find_by_id(id).one(conn).await.unwrap();
        conn.execute_unprepared(
            "CREATE TRIGGER reject_tail BEFORE UPDATE ON token_usage_checkpoint_block
             BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
        ).await.unwrap();
        assert!(save(conn, id, fixture(3)).await.is_err());
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(fixture(2)));
        assert_eq!(token_usage_sync::Entity::find_by_id(id).one(conn).await.unwrap(), stamp);
    }

    #[tokio::test]
    async fn missing_or_corrupt_blocks_fall_back_and_are_repaired_even_with_the_same_manifest() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-block-repair").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;
        save(conn, id, vec![42]).await.unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(vec![42]));
        assert!(keys(conn).await.is_empty());

        save(conn, id, fixture(4)).await.unwrap();
        for sql in [
            "DELETE FROM token_usage_checkpoint_block WHERE block_key = 'm000'",
            "UPDATE token_usage_checkpoint_block SET data = x'00' WHERE block_key = 'm001'",
            "UPDATE token_usage_checkpoint SET data = zeroblob(40)",
        ] {
            conn.execute_unprepared(sql).await.unwrap();
            assert!(load_checkpoint(conn, id).await.unwrap().is_none());
            save(conn, id, fixture(4)).await.unwrap();
            assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(fixture(4)));
        }
        save(conn, id, vec![7]).await.unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(vec![7]));
        assert!(keys(conn).await.is_empty());
    }

    #[tokio::test]
    async fn a_corrupt_sibling_does_not_erase_the_watch_for_missing_workers() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-block-watch-fallback").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;
        save(conn, id, fixture(4)).await.unwrap();
        conn.execute_unprepared(
            "UPDATE token_usage_checkpoint_block SET block_key = 'watch', data = x'3a'
             WHERE block_key = 'm001'",
        ).await.unwrap();
        let retained = usage_blocks::watch_only(vec![0x3a]).unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(retained.clone()));
        conn.execute_unprepared("UPDATE token_usage_checkpoint SET data = NULL")
            .await
            .unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(retained.clone()));

        // The explicit-import path discards all old replay data while
        // keeping ownership evidence, even if the old manifest was lost.
        service::invalidate_imported_source(conn, id).await.unwrap();
        assert_eq!(keys(conn).await, ["watch"]);
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(retained));
        let rows = service::list_sync_candidates(conn).await.unwrap();
        assert!(rows[0].is_stale());
        assert_eq!(rows[0].synced_revision, Some(1));
    }

    #[tokio::test]
    async fn invalidation_rebuild_and_pruning_remove_blocks_even_without_foreign_keys() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        conn.execute_unprepared("PRAGMA foreign_keys = OFF").await.unwrap();
        let folder = seed_folder(&db, "/tmp/tu-block-cleanup").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;

        save(conn, id, fixture(1)).await.unwrap();
        service::invalidate_imported_source(conn, id).await.unwrap();
        assert!(keys(conn).await.is_empty());

        save(conn, id, fixture(2)).await.unwrap();
        service::begin_fact_rebuild(conn, "test_usage_schema", "2").await.unwrap();
        assert!(keys(conn).await.is_empty());

        save(conn, id, fixture(3)).await.unwrap();
        conversation::Entity::delete_by_id(id).exec(conn).await.unwrap();
        assert_eq!(service::prune_orphaned_facts(conn).await.unwrap(), 1);
        assert!(keys(conn).await.is_empty());
    }

    #[cfg(not(unix))]
    #[tokio::test]
    async fn missing_agy_parent_keeps_only_child_ownership_evidence() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-agy-lost").await;
        let id = seed_conversation(&db, folder, AgentType::Antigravity).await;
        conversation_service::bind_external_id(conn, id, "agy-parent", &[]).await.unwrap();
        let updated = conversation_service::get_by_id(conn, id).await.unwrap().updated_at;
        let watch = usage_blocks::watch_only(vec![0x27]).unwrap();
        service::commit_usage(conn, id, updated, &[], 0, Some(watch.clone()), None)
            .await.unwrap();
        let candidate = service::list_sync_candidates(conn).await.unwrap().remove(0);
        service::settle_lost_source(conn, &candidate).await.unwrap();
        assert_eq!(load_checkpoint(conn, id).await.unwrap(), Some(watch));
        assert!(!service::list_sync_candidates(conn).await.unwrap()[0].is_stale());
        service::clear_checkpoint_for_rebind(conn, id).await.unwrap();
        assert!(watched_children(conn).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn watches_only_return_live_bound_codex_parents() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-block-watch").await;
        let live = seed_conversation(&db, folder, AgentType::Codex).await;
        let unbound = seed_conversation(&db, folder, AgentType::Codex).await;
        let removed = seed_conversation(&db, folder, AgentType::Codex).await;
        let other = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        for id in [live, unbound, removed, other] {
            if id != unbound {
                conversation_service::bind_external_id(conn, id, &format!("thread-{id}"), &[])
                    .await
                    .unwrap();
            }
            save(conn, id, usage_blocks::watch_only(vec![0x27]).unwrap()).await.unwrap();
        }
        conversation_service::soft_delete(conn, removed).await.unwrap();
        assert_eq!(
            watched_children(conn).await.unwrap(),
            vec![(live, format!("thread-{live}"), vec![0x27])]
        );

        // Losing every watch block still leaves the marker in the manifest.
        // A full sync and an incremental sync must both see the damage.
        conn.execute_unprepared("DELETE FROM token_usage_checkpoint_block WHERE block_key = 'watch'")
            .await
            .unwrap();
        assert_eq!(
            watched_children(conn).await.unwrap(),
            vec![(live, format!("thread-{live}"), Vec::<u8>::new())]
        );
        assert_eq!(
            load_checkpoint(conn, live).await.unwrap(),
            usage_blocks::watch_only(vec![0])
        );
        service::invalidate_imported_source(conn, live).await.unwrap();
        assert_eq!(load_checkpoint(conn, live).await.unwrap(), usage_blocks::watch_only(vec![0]));
        let repaired = usage_blocks::watch_only(vec![0x27]).unwrap();
        save(conn, live, repaired.clone()).await.unwrap();
        assert_eq!(load_checkpoint(conn, live).await.unwrap(), Some(repaired));
        assert_eq!(
            watched_children(conn).await.unwrap(),
            vec![(live, format!("thread-{live}"), vec![0x27])]
        );
    }

    #[tokio::test]
    async fn orphaned_blocks_under_null_parent_are_cleaned_by_empty_save_and_rebind() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, "/tmp/tu-orphan-blocks").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;
        save(conn, id, usage_blocks::watch_only(vec![0x27]).unwrap())
            .await
            .unwrap();
        conn.execute_unprepared("UPDATE token_usage_checkpoint SET data = NULL")
            .await
            .unwrap();
        assert_eq!(keys(conn).await, ["watch"]);

        // Parent row already has (revision=1, data=NULL), so the parent upsert
        // affects 0 rows; saving an empty checkpoint must still remove the orphan.
        service::commit_usage(conn, id, Utc::now(), &[], 1, None, None)
            .await
            .unwrap();
        assert!(keys(conn).await.is_empty());

        save(conn, id, usage_blocks::watch_only(vec![0x27]).unwrap())
            .await
            .unwrap();
        service::clear_checkpoint_for_rebind(conn, id)
            .await
            .unwrap();
        assert!(keys(conn).await.is_empty());
        assert!(load_checkpoint(conn, id).await.unwrap().is_none());
    }
}
