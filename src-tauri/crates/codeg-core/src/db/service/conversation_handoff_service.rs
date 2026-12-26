use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, TransactionTrait};
use serde::{Deserialize, Serialize};

use crate::db::entities::conversation;
use crate::db::error::DbError;
use crate::db::service::{app_metadata_service, conversation_service};
use crate::models::AgentType;

pub const HANDOFF_METADATA_PREFIX: &str = "conv_handoffs.v1:";
const HANDOFF_META_VERSION: u32 = 1;
const SNAPSHOT_TITLE_MAX_CHARS: usize = 160;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHandoffLinkRecord {
    pub conversation_id: i32,
    pub agent_type: AgentType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_snapshot: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHandoffMeta {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incoming: Option<ConversationHandoffLinkRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outgoing: Vec<ConversationHandoffLinkRecord>,
}

impl Default for ConversationHandoffMeta {
    fn default() -> Self {
        Self {
            version: HANDOFF_META_VERSION,
            incoming: None,
            outgoing: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHandoffLinkInfo {
    pub conversation_id: i32,
    pub folder_id: Option<i32>,
    pub agent_type: AgentType,
    pub title: Option<String>,
    pub status: Option<String>,
    pub created_at: DateTime<Utc>,
    pub available: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHandoffTrail {
    pub incoming: Option<ConversationHandoffLinkInfo>,
    pub outgoing: Vec<ConversationHandoffLinkInfo>,
}

pub fn handoff_metadata_key(conversation_id: i32) -> String {
    format!("{HANDOFF_METADATA_PREFIX}{conversation_id}")
}

fn normalize_title_snapshot(title: Option<&str>) -> Option<String> {
    let trimmed = title?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= SNAPSHOT_TITLE_MAX_CHARS {
        return Some(collapsed);
    }
    let mut out: String = collapsed
        .chars()
        .take(SNAPSHOT_TITLE_MAX_CHARS.saturating_sub(1))
        .collect();
    out.push('…');
    Some(out)
}

fn parse_meta(raw: Option<String>) -> ConversationHandoffMeta {
    raw.and_then(|s| serde_json::from_str::<ConversationHandoffMeta>(&s).ok())
        .unwrap_or_default()
}

/// Atomically record a bidirectional portable handoff link between
/// `source_conversation_id` (`outgoing`) and `target_conversation_id`
/// (`incoming`) in `app_metadata` without altering `conversation.parent_id`.
#[codeg_macros::boxed_async]
pub async fn record_handoff_link(
    conn: &DatabaseConnection,
    source_conversation_id: i32,
    source_agent_type: AgentType,
    source_title: Option<String>,
    target_conversation_id: i32,
    target_agent_type: AgentType,
    target_title: Option<String>,
) -> Result<(), DbError> {
    if source_conversation_id == target_conversation_id {
        return Err(DbError::Validation(
            "Source and target conversations must differ".to_string(),
        ));
    }

    let now = Utc::now();
    let source_key = handoff_metadata_key(source_conversation_id);
    let target_key = handoff_metadata_key(target_conversation_id);

    let txn = conn.begin().await?;

    let mut source_meta = parse_meta(app_metadata_service::get_value_conn(&txn, &source_key).await?);
    source_meta.version = HANDOFF_META_VERSION;
    source_meta
        .outgoing
        .retain(|item| item.conversation_id != target_conversation_id);
    source_meta.outgoing.push(ConversationHandoffLinkRecord {
        conversation_id: target_conversation_id,
        agent_type: target_agent_type,
        title_snapshot: normalize_title_snapshot(target_title.as_deref()),
        created_at: now,
    });

    let mut target_meta = parse_meta(app_metadata_service::get_value_conn(&txn, &target_key).await?);
    target_meta.version = HANDOFF_META_VERSION;
    target_meta.incoming = Some(ConversationHandoffLinkRecord {
        conversation_id: source_conversation_id,
        agent_type: source_agent_type,
        title_snapshot: normalize_title_snapshot(source_title.as_deref()),
        created_at: now,
    });

    let source_json = serde_json::to_string(&source_meta)
        .map_err(|e| DbError::Validation(format!("serialize source handoff meta: {e}")))?;
    let target_json = serde_json::to_string(&target_meta)
        .map_err(|e| DbError::Validation(format!("serialize target handoff meta: {e}")))?;

    app_metadata_service::upsert_value(&txn, &source_key, &source_json).await?;
    app_metadata_service::upsert_value(&txn, &target_key, &target_json).await?;

    txn.commit().await?;
    Ok(())
}

fn status_wire(status: &conversation::ConversationStatus) -> String {
    match status {
        conversation::ConversationStatus::InProgress => "in_progress",
        conversation::ConversationStatus::PendingReview => "pending_review",
        conversation::ConversationStatus::Completed => "completed",
        conversation::ConversationStatus::Cancelled => "cancelled",
    }
    .to_string()
}

fn hydrate_link(
    record: ConversationHandoffLinkRecord,
    live_rows: &HashMap<i32, conversation::Model>,
) -> ConversationHandoffLinkInfo {
    if let Some(row) = live_rows.get(&record.conversation_id) {
        if row.deleted_at.is_none() {
            return ConversationHandoffLinkInfo {
                conversation_id: row.id,
                folder_id: Some(row.folder_id),
                agent_type: conversation_service::parse_agent_type(&row.agent_type),
                title: row
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or(record.title_snapshot),
                status: Some(status_wire(&row.status)),
                created_at: record.created_at,
                available: true,
            };
        }
    }

    ConversationHandoffLinkInfo {
        conversation_id: record.conversation_id,
        folder_id: None,
        agent_type: record.agent_type,
        title: record.title_snapshot,
        status: None,
        created_at: record.created_at,
        available: false,
    }
}

/// Read the bidirectional handoff trail (`incoming` source session and
/// `outgoing` continuation sessions) for `conversation_id`, hydrating live
/// titles, statuses, and availability from the `conversation` table.
#[codeg_macros::boxed_async]
pub async fn get_conversation_handoff_trail(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<ConversationHandoffTrail, DbError> {
    let key = handoff_metadata_key(conversation_id);
    let Some(raw) = app_metadata_service::get_value(conn, &key).await? else {
        return Ok(ConversationHandoffTrail::default());
    };
    let meta: ConversationHandoffMeta = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!(
                target: "codeg_lib::db::service::conversation_handoff_service",
                conversation_id,
                error = %e,
                "[handoff] ignoring malformed handoff metadata"
            );
            return Ok(ConversationHandoffTrail::default());
        }
    };

    let mut ids: HashSet<i32> = meta.outgoing.iter().map(|r| r.conversation_id).collect();
    if let Some(ref inc) = meta.incoming {
        ids.insert(inc.conversation_id);
    }

    let live_rows: HashMap<i32, conversation::Model> = if ids.is_empty() {
        HashMap::new()
    } else {
        conversation::Entity::find()
            .filter(conversation::Column::Id.is_in(ids))
            .all(conn)
            .await?
            .into_iter()
            .map(|row| (row.id, row))
            .collect()
    };

    Ok(ConversationHandoffTrail {
        incoming: meta.incoming.map(|rec| hydrate_link(rec, &live_rows)),
        outgoing: meta
            .outgoing
            .into_iter()
            .map(|rec| hydrate_link(rec, &live_rows))
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};

    #[tokio::test]
    async fn records_and_hydrates_bidirectional_handoff_trail() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/handoff-repo").await;
        let source_id = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let target_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        conversation_service::update_title(
            &db.conn,
            source_id,
            "Implement auth middleware".into(),
        )
        .await
        .unwrap();
        conversation_service::update_title(
            &db.conn,
            target_id,
            "Implement auth middleware".into(),
        )
        .await
        .unwrap();

        record_handoff_link(
            &db.conn,
            source_id,
            AgentType::ClaudeCode,
            Some("Old source snapshot".into()),
            target_id,
            AgentType::Codex,
            Some("Old target snapshot".into()),
        )
        .await
        .unwrap();

        let source_trail = get_conversation_handoff_trail(&db.conn, source_id)
            .await
            .unwrap();
        assert!(source_trail.incoming.is_none());
        assert_eq!(source_trail.outgoing.len(), 1);
        let out = &source_trail.outgoing[0];
        assert_eq!(out.conversation_id, target_id);
        assert_eq!(out.folder_id, Some(folder_id));
        assert_eq!(out.agent_type, AgentType::Codex);
        assert_eq!(out.title.as_deref(), Some("Implement auth middleware"));
        assert!(out.available);

        let target_trail = get_conversation_handoff_trail(&db.conn, target_id)
            .await
            .unwrap();
        assert!(target_trail.outgoing.is_empty());
        let inc = target_trail.incoming.expect("incoming link");
        assert_eq!(inc.conversation_id, source_id);
        assert_eq!(inc.folder_id, Some(folder_id));
        assert_eq!(inc.agent_type, AgentType::ClaudeCode);
        assert_eq!(inc.title.as_deref(), Some("Implement auth middleware"));
        assert!(inc.available);
    }

    #[tokio::test]
    async fn soft_deleted_linked_conversation_falls_back_to_snapshot_and_marks_unavailable() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/handoff-del").await;
        let source_id = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let target_id = seed_conversation(&db, folder_id, AgentType::Gemini).await;

        record_handoff_link(
            &db.conn,
            source_id,
            AgentType::ClaudeCode,
            Some("Frozen source title".into()),
            target_id,
            AgentType::Gemini,
            Some("Frozen target title".into()),
        )
        .await
        .unwrap();

        conversation_service::soft_delete(&db.conn, target_id)
            .await
            .unwrap();

        let source_trail = get_conversation_handoff_trail(&db.conn, source_id)
            .await
            .unwrap();
        assert_eq!(source_trail.outgoing.len(), 1);
        let out = &source_trail.outgoing[0];
        assert_eq!(out.conversation_id, target_id);
        assert_eq!(out.folder_id, None);
        assert_eq!(out.title.as_deref(), Some("Frozen target title"));
        assert!(!out.available);
    }
}
