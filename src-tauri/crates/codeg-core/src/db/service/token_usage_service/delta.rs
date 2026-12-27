//! Reconcile one conversation's already parsed facts. The parser may regroup
//! turns, repeat ids or move spend between turns after a child finishes.

use std::collections::HashMap;

use sea_orm::{ColumnTrait, DatabaseTransaction, EntityTrait, QueryFilter, Set};

use super::{UsageFact, INSERT_CHUNK};
use crate::db::entities::token_usage_turn as turn;
use crate::db::error::DbError;

/// The caller writes the stamp first, acquiring SQLite's writer lock before
/// this read. Both operations commit together, including on an empty reparse.
pub(super) async fn replace(
    txn: &DatabaseTransaction,
    conversation_id: i32,
    facts: &[UsageFact],
) -> Result<(), DbError> {
    let scope = turn::Column::ConversationId.eq(conversation_id);
    if facts.is_empty() {
        turn::Entity::delete_many().filter(scope).exec(txn).await?;
        return Ok(());
    }

    let stored = turn::Entity::find().filter(scope).all(txn).await?;
    let (obsolete, missing) = difference(stored, facts);
    for ids in obsolete.chunks(INSERT_CHUNK) {
        turn::Entity::delete_many()
            .filter(turn::Column::Id.is_in(ids.iter().copied()))
            .exec(txn)
            .await?;
    }

    for chunk in missing.chunks(INSERT_CHUNK) {
        let models: Vec<_> = chunk
            .iter()
            .map(|f| turn::ActiveModel {
                id: sea_orm::ActiveValue::NotSet,
                conversation_id: Set(conversation_id),
                turn_key: Set(f.turn_key.clone()),
                occurred_at: Set(f.occurred_at),
                model: Set(f.model.clone()),
                input_tokens: Set(f.input_tokens),
                output_tokens: Set(f.output_tokens),
                cache_creation_tokens: Set(f.cache_creation_tokens),
                cache_read_tokens: Set(f.cache_read_tokens),
                total_tokens: Set(f.total_tokens()),
                duration_ms: Set(f.duration_ms),
            })
            .collect();
        turn::Entity::insert_many(models).exec(txn).await?;
    }
    Ok(())
}

/// Match complete rows one for one. The turn key alone is not unique, and
/// two calls can even have identical timestamps, models and counters.
fn difference(stored: Vec<turn::Model>, facts: &[UsageFact]) -> (Vec<i32>, Vec<&UsageFact>) {
    if stored.is_empty() {
        return (Vec::new(), facts.iter().collect());
    }

    let mut needed = HashMap::with_capacity(facts.len());
    for fact in facts {
        *needed.entry(fact).or_default() += 1;
    }

    let mut obsolete = Vec::new();
    for row in stored {
        let fact = UsageFact {
            turn_key: row.turn_key,
            occurred_at: row.occurred_at,
            model: row.model,
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            cache_creation_tokens: row.cache_creation_tokens,
            cache_read_tokens: row.cache_read_tokens,
            duration_ms: row.duration_ms,
        };
        if row.total_tokens != fact.total_tokens() || !take_one(&mut needed, &fact) {
            obsolete.push(row.id);
        }
    }

    // Keep parser order for new rows instead of inserting in hash order.
    let missing = facts.iter().filter(|f| take_one(&mut needed, f)).collect();
    (obsolete, missing)
}

fn take_one(needed: &mut HashMap<&UsageFact, usize>, fact: &UsageFact) -> bool {
    match needed.get_mut(fact) {
        Some(n) if *n > 0 => {
            *n -= 1;
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::entities::token_usage_sync;
    use crate::db::service::token_usage_service::replace_conversation_facts;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;
    use chrono::{DateTime, Utc};
    use sea_orm::{ConnectionTrait, DatabaseConnection, DbBackend, QueryOrder, Statement};

    fn fact(input_tokens: i64) -> UsageFact {
        UsageFact {
            turn_key: "shared".into(),
            occurred_at: DateTime::UNIX_EPOCH,
            model: None,
            input_tokens,
            output_tokens: 2,
            cache_creation_tokens: 3,
            cache_read_tokens: 4,
            duration_ms: 5,
        }
    }

    async fn rows(conn: &DatabaseConnection) -> Vec<turn::Model> {
        turn::Entity::find()
            .order_by_asc(turn::Column::Id)
            .all(conn)
            .await
            .expect("read facts")
    }

    #[tokio::test]
    async fn reordering_preserves_ids_and_only_surplus_copies_are_replaced() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-delta").await;
        let id = seed_conversation(&db, folder, AgentType::Codex).await;
        let now = Utc::now();
        let mut facts = vec![fact(1); INSERT_CHUNK + 2];
        facts.push(fact(2));
        replace_conversation_facts(&db.conn, id, now, &facts)
            .await
            .expect("seed");
        let original = rows(&db.conn).await;

        facts.reverse();
        replace_conversation_facts(&db.conn, id, now, &facts)
            .await
            .expect("reorder");
        assert_eq!(rows(&db.conn).await, original);

        facts.push(fact(1));
        replace_conversation_facts(&db.conn, id, now, &facts)
            .await
            .expect("append one exact duplicate");
        let appended = rows(&db.conn).await;
        assert_eq!(appended.len(), original.len() + 1);
        assert!(appended.starts_with(&original));

        // Same turn key, timestamp and token counts, but a duration correction.
        let mut corrected = fact(1);
        corrected.duration_ms += 1;
        let next = [fact(2), fact(1), corrected.clone(), corrected];
        replace_conversation_facts(&db.conn, id, now, &next)
            .await
            .expect("replace across delete batches");
        let after = rows(&db.conn).await;
        assert_eq!(after.len(), 4);
        assert!(after.contains(original.last().expect("second fact")));
        assert_eq!(after.iter().filter(|r| appended.contains(r)).count(), 2);
        assert_eq!(after.iter().filter(|r| r.duration_ms == 6).count(), 2);
    }

    #[tokio::test]
    async fn a_failed_insert_rolls_back_both_deletions_and_stamp() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-delta-rollback").await;
        let id = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(&db.conn, id, Utc::now(), &[fact(1)])
            .await
            .expect("seed");
        let before = rows(&db.conn).await;
        let stamp = token_usage_sync::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("read initial stamp")
            .expect("seed must write a stamp");
        db.conn
            .execute_raw(Statement::from_string(
                DbBackend::Sqlite,
                "CREATE TRIGGER fail_delta BEFORE INSERT ON token_usage_turn \
                 BEGIN SELECT RAISE(ABORT, 'simulated failure'); END".to_owned(),
            ))
            .await
            .expect("install failure trigger");

        assert!(
            replace_conversation_facts(&db.conn, id, Utc::now(), &[fact(8)])
                .await
                .is_err()
        );
        assert_eq!(rows(&db.conn).await, before);
        assert_eq!(
            token_usage_sync::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .expect("read stamp after rollback"),
            Some(stamp)
        );
    }
}
