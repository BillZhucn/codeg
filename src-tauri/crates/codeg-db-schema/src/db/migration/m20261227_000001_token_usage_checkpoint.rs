//! Keep optional parser state separate from frequently scanned sync stamps.
use sea_orm::{ConnectionTrait, TransactionTrait};
use super::m20261125_000001_personal_agent::add_column;
use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        txn.execute_unprepared(
                "CREATE TABLE IF NOT EXISTS token_usage_checkpoint (
                    conversation_id INTEGER PRIMARY KEY NOT NULL,
                    revision INTEGER NOT NULL,
                    data BLOB
                )",
            )
            .await?;
        add_column(&txn, "token_usage_sync", "generation", "integer NOT NULL DEFAULT 0").await?;
        txn.commit().await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared("DROP TABLE IF EXISTS token_usage_checkpoint")
            .await?;
        manager
            .get_connection()
            .execute_unprepared("ALTER TABLE token_usage_sync DROP COLUMN generation")
            .await?;
        Ok(())
    }
}
