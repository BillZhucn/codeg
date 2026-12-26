use std::collections::HashSet;

use chrono::{DateTime, Utc};
use sea_orm::{ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait, QueryFilter};
use serde::{Deserialize, Serialize};

use crate::db::entities::{app_metadata, conversation};
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;
use crate::db::service::conversation_branch_service::ConversationBranchTree;

pub const CHECKPOINT_METADATA_PREFIX: &str = "conv_checkpoints.v1:";
pub const PENDING_EXTERNAL_ID: &str = "__pending__";
pub const MAX_CHECKPOINTS_PER_CONVERSATION: usize = 64;
const CHECKPOINT_STORE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpointRecord {
    pub id: String,
    pub external_id: String,
    pub user_index: usize,
    pub pre_turn_tree_oid: String,
    pub pre_turn_commit_oid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_turn_tree_oid: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCheckpointStore {
    pub version: u32,
    #[serde(default)]
    pub next_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_post_turn_tree_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_post_turn_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub entries: Vec<TurnCheckpointRecord>,
}

impl Default for ConversationCheckpointStore {
    fn default() -> Self {
        Self {
            version: CHECKPOINT_STORE_VERSION,
            next_seq: 1,
            latest_post_turn_tree_oid: None,
            latest_post_turn_at: None,
            entries: Vec::new(),
        }
    }
}

pub fn checkpoint_metadata_key(conversation_id: i32) -> String {
    format!("{CHECKPOINT_METADATA_PREFIX}{conversation_id}")
}

fn normalize_external_id(external_id: Option<&str>) -> String {
    external_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(PENDING_EXTERNAL_ID)
        .to_string()
}

pub async fn load_store_conn<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<Option<ConversationCheckpointStore>, DbError> {
    let key = checkpoint_metadata_key(conversation_id);
    let Some(raw) = app_metadata_service::get_value_conn(conn, &key).await? else {
        return Ok(None);
    };
    match serde_json::from_str::<ConversationCheckpointStore>(&raw) {
        Ok(store) => Ok(Some(store)),
        Err(e) => {
            tracing::warn!(
                target: "codeg_lib::db::service::conversation_checkpoint_service",
                conversation_id,
                error = %e,
                "failed to deserialize conversation checkpoint store; ignoring stored value"
            );
            Ok(None)
        }
    }
}

#[codeg_macros::boxed_async]
pub async fn load_store(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<ConversationCheckpointStore>, DbError> {
    load_store_conn(conn, conversation_id).await
}

pub async fn save_store_conn<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    store: &ConversationCheckpointStore,
) -> Result<(), DbError> {
    let key = checkpoint_metadata_key(conversation_id);
    let raw = serde_json::to_string(store).map_err(|e| {
        DbError::Io(std::io::Error::other(format!(
            "serialize conversation checkpoint store: {e}"
        )))
    })?;
    app_metadata_service::upsert_value(conn, &key, &raw).await
}

#[codeg_macros::boxed_async]
pub async fn delete_store(conn: &DatabaseConnection, conversation_id: i32) -> Result<(), DbError> {
    let key = checkpoint_metadata_key(conversation_id);
    app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.eq(key))
        .exec(conn)
        .await?;
    Ok(())
}

/// Allocate the next deterministic checkpoint ref slug (`cp-<seq>`) without
/// persisting yet; [`upsert_pre_turn_checkpoint`] advances `next_seq` past it.
#[codeg_macros::boxed_async]
pub async fn peek_next_checkpoint_id(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<String, DbError> {
    let seq = load_store_conn(conn, conversation_id)
        .await?
        .map(|s| s.next_seq.max(1))
        .unwrap_or(1);
    Ok(format!("cp-{seq}"))
}

/// Record or replace the pre-turn checkpoint for `(external_id, user_index)`.
///
/// Returns any checkpoint `id`s whose Git refs should be deleted (replaced
/// entry with a different `id`, or oldest entries evicted beyond
/// [`MAX_CHECKPOINTS_PER_CONVERSATION`]).
#[allow(clippy::too_many_arguments)]
#[codeg_macros::boxed_async]
pub async fn upsert_pre_turn_checkpoint(
    conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: Option<&str>,
    user_index: usize,
    checkpoint_id: &str,
    pre_turn_tree_oid: &str,
    pre_turn_commit_oid: &str,
) -> Result<Vec<String>, DbError> {
    let mut store = load_store_conn(conn, conversation_id)
        .await?
        .unwrap_or_default();
    store.version = CHECKPOINT_STORE_VERSION;

    let parsed_seq = checkpoint_id
        .strip_prefix("cp-")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(store.next_seq);
    store.next_seq = store.next_seq.max(parsed_seq.saturating_add(1));

    let ext = normalize_external_id(external_id);
    let now = Utc::now();
    let mut evicted_ids = Vec::new();

    store.entries.retain(|entry| {
        let same_slot = entry.user_index == user_index
            && (entry.external_id == ext
                || (ext != PENDING_EXTERNAL_ID && entry.external_id == PENDING_EXTERNAL_ID));
        if same_slot {
            if entry.id != checkpoint_id {
                evicted_ids.push(entry.id.clone());
            }
            false
        } else {
            true
        }
    });

    store.entries.push(TurnCheckpointRecord {
        id: checkpoint_id.to_string(),
        external_id: ext,
        user_index,
        pre_turn_tree_oid: pre_turn_tree_oid.to_string(),
        pre_turn_commit_oid: pre_turn_commit_oid.to_string(),
        post_turn_tree_oid: None,
        created_at: now,
        updated_at: now,
    });

    if store.entries.len() > MAX_CHECKPOINTS_PER_CONVERSATION {
        let overflow = store.entries.len() - MAX_CHECKPOINTS_PER_CONVERSATION;
        for removed in store.entries.drain(0..overflow) {
            if removed.id != checkpoint_id {
                evicted_ids.push(removed.id);
            }
        }
    }

    save_store_conn(conn, conversation_id, &store).await?;
    Ok(evicted_ids)
}

/// Bind any [`PENDING_EXTERNAL_ID`] entries recorded before `SessionStarted`
/// onto `external_id`. Returns any duplicate checkpoint `id`s evicted during
/// deduplication.
#[codeg_macros::boxed_async]
pub async fn bind_pending_external_id(
    conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: &str,
) -> Result<Vec<String>, DbError> {
    let ext = external_id.trim();
    if ext.is_empty() || ext == PENDING_EXTERNAL_ID {
        return Ok(Vec::new());
    }
    let Some(mut store) = load_store_conn(conn, conversation_id).await? else {
        return Ok(Vec::new());
    };
    if !store
        .entries
        .iter()
        .any(|e| e.external_id == PENDING_EXTERNAL_ID)
    {
        return Ok(Vec::new());
    }

    let existing_indices: HashSet<usize> = store
        .entries
        .iter()
        .filter(|e| e.external_id == ext)
        .map(|e| e.user_index)
        .collect();

    let mut evicted = Vec::new();
    let now = Utc::now();
    let mut next_entries = Vec::with_capacity(store.entries.len());
    for mut entry in store.entries {
        if entry.external_id == PENDING_EXTERNAL_ID {
            if existing_indices.contains(&entry.user_index) {
                evicted.push(entry.id);
                continue;
            }
            entry.external_id = ext.to_string();
            entry.updated_at = now;
        }
        next_entries.push(entry);
    }
    store.entries = next_entries;
    save_store_conn(conn, conversation_id, &store).await?;
    Ok(evicted)
}

/// Record the worktree tree OID observed upon turn completion (`TurnComplete`).
#[codeg_macros::boxed_async]
pub async fn record_post_turn_tree(
    conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: Option<&str>,
    post_turn_tree_oid: &str,
) -> Result<Vec<String>, DbError> {
    let mut evicted = Vec::new();
    if let Some(ext) = external_id.map(str::trim).filter(|s| !s.is_empty()) {
        evicted = bind_pending_external_id(conn, conversation_id, ext).await?;
    }

    let mut store = load_store_conn(conn, conversation_id)
        .await?
        .unwrap_or_default();
    let now = Utc::now();
    let ext = normalize_external_id(external_id);

    if let Some(latest_for_session) = store
        .entries
        .iter_mut()
        .filter(|e| e.external_id == ext)
        .max_by_key(|e| (e.user_index, e.created_at))
    {
        latest_for_session.post_turn_tree_oid = Some(post_turn_tree_oid.to_string());
        latest_for_session.updated_at = now;
    }
    store.latest_post_turn_tree_oid = Some(post_turn_tree_oid.to_string());
    store.latest_post_turn_at = Some(now);
    save_store_conn(conn, conversation_id, &store).await?;
    Ok(evicted)
}

/// Resolve the pre-turn checkpoint for `user_index` when the conversation is
/// currently on `current_external_id`, walking `< 1 / 2 >` branch ancestry in
/// `branch_tree` for turns inherited from an ancestor branch before a fork.
pub fn resolve_pre_turn_checkpoint<'a>(
    store: &'a ConversationCheckpointStore,
    branch_tree: Option<&ConversationBranchTree>,
    current_external_id: Option<&str>,
    user_index: usize,
) -> Option<&'a TurnCheckpointRecord> {
    let find_for_ext = |ext: &str| -> Option<&'a TurnCheckpointRecord> {
        store
            .entries
            .iter()
            .rfind(|e| e.external_id == ext && e.user_index == user_index)
    };

    if let Some(ext) = current_external_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(direct) = find_for_ext(ext) {
            return Some(direct);
        }

        if let Some(tree) = branch_tree {
            let start_node = tree
                .nodes
                .iter()
                .find(|n| n.id == tree.active_branch_id && n.external_id == ext)
                .or_else(|| tree.nodes.iter().find(|n| n.external_id == ext));

            if let Some(mut node) = start_node {
                let mut visited = HashSet::new();
                visited.insert(node.id.as_str());
                while let Some(parent_id) = node.parent_branch_id.as_deref() {
                    // A branch created by editing message `k` inherited turns
                    // `0..k` from its parent (and if `node` itself lacks a
                    // direct checkpoint at `k`, its parent's pre-turn `k`
                    // snapshot is the baseline before `k` first ran).
                    if let Some(fork_u) = node.fork_user_index {
                        if user_index > fork_u {
                            break;
                        }
                    }
                    let Some(parent) = tree.nodes.iter().find(|n| n.id == parent_id) else {
                        break;
                    };
                    if !visited.insert(parent.id.as_str()) {
                        break;
                    }
                    if let Some(inherited) = find_for_ext(&parent.external_id) {
                        return Some(inherited);
                    }
                    node = parent;
                }
            }
        }
    }

    find_for_ext(PENDING_EXTERNAL_ID)
}

/// Whether another non-deleted root conversation in `folder_id` is currently
/// marked `InProgress` in SQLite.
#[codeg_macros::boxed_async]
pub async fn has_other_in_progress_root_conversation(
    conn: &DatabaseConnection,
    folder_id: i32,
    conversation_id: i32,
) -> Result<bool, DbError> {
    let other = conversation::Entity::find()
        .filter(conversation::Column::FolderId.eq(folder_id))
        .filter(conversation::Column::Id.ne(conversation_id))
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::Status.eq(conversation::ConversationStatus::InProgress))
        .one(conn)
        .await?;
    Ok(other.is_some())
}

/// Whether another non-deleted root conversation in `folder_id` has updated
/// more recently than `since` (used to surface an external-changes safety warning).
#[codeg_macros::boxed_async]
pub async fn has_other_root_conversation_updated_since(
    conn: &DatabaseConnection,
    folder_id: i32,
    conversation_id: i32,
    since: DateTime<Utc>,
) -> Result<bool, DbError> {
    let other = conversation::Entity::find()
        .filter(conversation::Column::FolderId.eq(folder_id))
        .filter(conversation::Column::Id.ne(conversation_id))
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::UpdatedAt.gt(since))
        .one(conn)
        .await?;
    Ok(other.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::conversation_branch_service::record_edit_branch;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;
    use chrono::Duration;

    #[tokio::test]
    async fn upsert_bind_pending_and_cap_eviction_roundtrip() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/wt").await;
        let conv = seed_conversation(&db, folder.id, AgentType::Codex).await;

        let id0 = peek_next_checkpoint_id(&db.conn, conv.id)
            .await
            .expect("peek 1");
        assert_eq!(id0, "cp-1");
        let evicted = upsert_pre_turn_checkpoint(
            &db.conn, conv.id, None, 0, &id0, "tree-0", "commit-0",
        )
        .await
        .expect("upsert pending");
        assert!(evicted.is_empty());

        let dup_evicted =
            bind_pending_external_id(&db.conn, conv.id, "sess-root")
                .await
                .expect("bind pending");
        assert!(dup_evicted.is_empty());

        let store = load_store(&db.conn, conv.id)
            .await
            .expect("load")
            .expect("present");
        assert_eq!(store.entries.len(), 1);
        assert_eq!(store.entries[0].external_id, "sess-root");
        assert_eq!(store.entries[0].pre_turn_tree_oid, "tree-0");

        // Cap enforcement beyond MAX_CHECKPOINTS_PER_CONVERSATION.
        let mut all_evicted = Vec::new();
        for u in 1..=(MAX_CHECKPOINTS_PER_CONVERSATION + 3) {
            let cid = peek_next_checkpoint_id(&db.conn, conv.id)
                .await
                .expect("peek");
            let ev = upsert_pre_turn_checkpoint(
                &db.conn,
                conv.id,
                Some("sess-root"),
                u,
                &cid,
                &format!("tree-{u}"),
                &format!("commit-{u}"),
            )
            .await
            .expect("upsert");
            all_evicted.extend(ev);
        }
        assert_eq!(all_evicted, vec!["cp-1", "cp-2", "cp-3", "cp-4"]);
        let capped = load_store(&db.conn, conv.id)
            .await
            .expect("load capped")
            .expect("present");
        assert_eq!(capped.entries.len(), MAX_CHECKPOINTS_PER_CONVERSATION);
    }

    #[test]
    fn resolve_pre_turn_checkpoint_walks_branch_ancestry_for_inherited_turns() {
        let t0 = Utc::now();
        let tree = record_edit_branch(
            None,
            "codex",
            "sess-1",
            "sess-2",
            2,
            Some("orig 2".into()),
            Some("edit 2".into()),
            t0 + Duration::seconds(10),
        );
        let tree = record_edit_branch(
            Some(tree),
            "codex",
            "sess-2",
            "sess-3",
            3,
            Some("orig 3".into()),
            Some("edit 3".into()),
            t0 + Duration::seconds(20),
        );

        let store = ConversationCheckpointStore {
            version: 1,
            next_seq: 5,
            latest_post_turn_tree_oid: Some("post-3".into()),
            latest_post_turn_at: Some(t0),
            entries: vec![
                TurnCheckpointRecord {
                    id: "cp-1".into(),
                    external_id: "sess-1".into(),
                    user_index: 0,
                    pre_turn_tree_oid: "tree-s1-u0".into(),
                    pre_turn_commit_oid: "c1".into(),
                    post_turn_tree_oid: None,
                    created_at: t0,
                    updated_at: t0,
                },
                TurnCheckpointRecord {
                    id: "cp-2".into(),
                    external_id: "sess-1".into(),
                    user_index: 1,
                    pre_turn_tree_oid: "tree-s1-u1".into(),
                    pre_turn_commit_oid: "c2".into(),
                    post_turn_tree_oid: None,
                    created_at: t0,
                    updated_at: t0,
                },
                TurnCheckpointRecord {
                    id: "cp-3".into(),
                    external_id: "sess-1".into(),
                    user_index: 2,
                    pre_turn_tree_oid: "tree-s1-u2".into(),
                    pre_turn_commit_oid: "c3".into(),
                    post_turn_tree_oid: None,
                    created_at: t0,
                    updated_at: t0,
                },
                TurnCheckpointRecord {
                    id: "cp-4".into(),
                    external_id: "sess-2".into(),
                    user_index: 2,
                    pre_turn_tree_oid: "tree-s2-u2".into(),
                    pre_turn_commit_oid: "c4".into(),
                    post_turn_tree_oid: None,
                    created_at: t0,
                    updated_at: t0,
                },
            ],
        };

        // Active on sess-3 (forked from sess-2 at user_index 3, which forked from sess-1 at 2):
        // - user_index 1 was inherited from sess-1 -> finds tree-s1-u1
        // - user_index 2 ran on sess-2 -> finds tree-s2-u2 (not sess-1's)
        // - user_index 4 never ran anywhere -> None
        let u1 = resolve_pre_turn_checkpoint(&store, Some(&tree), Some("sess-3"), 1)
            .expect("inherited u1");
        assert_eq!(u1.pre_turn_tree_oid, "tree-s1-u1");

        let u2 = resolve_pre_turn_checkpoint(&store, Some(&tree), Some("sess-3"), 2)
            .expect("inherited u2 from sess-2");
        assert_eq!(u2.pre_turn_tree_oid, "tree-s2-u2");

        assert!(
            resolve_pre_turn_checkpoint(&store, Some(&tree), Some("sess-3"), 4).is_none()
        );
    }
}
