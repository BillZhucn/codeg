//! Large usage checkpoints store a manifest in the existing
//! row and independent compressed blocks here. No old blob is rewritten.
use sea_orm::{ConnectionTrait, TransactionTrait};
use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        txn.execute_unprepared(
            "CREATE TABLE IF NOT EXISTS token_usage_checkpoint_block (
                conversation_id INTEGER NOT NULL
                    REFERENCES token_usage_checkpoint(conversation_id) ON DELETE CASCADE,
                block_key TEXT NOT NULL,
                data BLOB NOT NULL,
                PRIMARY KEY (conversation_id, block_key)
            )",
        )
        .await?;
        // Status checks need only the small watch records. Do not walk the
        // full table of compressed data looking for them.
        txn.execute_unprepared(
            "CREATE INDEX IF NOT EXISTS idx_token_usage_checkpoint_watch
             ON token_usage_checkpoint_block (conversation_id) WHERE block_key = 'watch'",
        )
        .await?;
        // The versioned 40-byte manifest marks whether a watch is required.
        // A missing block must remain discoverable without scanning old blobs.
        txn.execute_unprepared(
            "CREATE INDEX IF NOT EXISTS idx_token_usage_checkpoint_expected_watch
             ON token_usage_checkpoint (conversation_id)
             WHERE length(data) = 40 AND substr(data, 1, 8) = x'6367756201000001'",
        )
        .await?;
        // Restores and callers with foreign keys disabled must still remove
        // the blocks when a checkpoint is invalidated or pruned.
        txn.execute_unprepared(
            "CREATE TRIGGER IF NOT EXISTS token_usage_checkpoint_cleanup
             AFTER DELETE ON token_usage_checkpoint
             BEGIN
                DELETE FROM token_usage_checkpoint_block WHERE conversation_id = OLD.conversation_id;
             END",
        )
        .await?;
        txn.commit().await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        txn.execute_unprepared("DROP INDEX IF EXISTS idx_token_usage_checkpoint_expected_watch")
            .await?;
        txn.execute_unprepared("DROP TRIGGER IF EXISTS token_usage_checkpoint_cleanup")
            .await?;
        txn.execute_unprepared(
            "UPDATE token_usage_checkpoint SET data = NULL
             WHERE conversation_id IN (SELECT conversation_id FROM token_usage_checkpoint_block)
                OR (length(data) = 40 AND substr(data, 1, 8) = x'6367756201000001')",
        )
        .await?;
        txn.execute_unprepared("DROP TABLE token_usage_checkpoint_block")
            .await?;
        txn.commit().await
    }
}
