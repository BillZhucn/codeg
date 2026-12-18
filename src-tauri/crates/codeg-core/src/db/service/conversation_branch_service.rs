use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Utc};
use sea_orm::{ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait, QueryFilter};
use serde::{Deserialize, Serialize};

use crate::db::entities::app_metadata;
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;

pub const BRANCH_METADATA_PREFIX: &str = "conv_branches.v1:";
const BRANCH_TREE_VERSION: u32 = 1;
const ROOT_BRANCH_ID: &str = "b-root";
const PREVIEW_MAX_CHARS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBranchNode {
    pub id: String,
    pub external_id: String,
    pub parent_branch_id: Option<String>,
    pub fork_user_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_preview: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub origin_previews: BTreeMap<usize, String>,
    pub created_at: DateTime<Utc>,
    pub last_active_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBranchTree {
    pub version: u32,
    pub agent_type: String,
    pub active_branch_id: String,
    pub nodes: Vec<ConversationBranchNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchVersionOption {
    pub branch_id: String,
    pub external_id: String,
    pub label_preview: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchSwitcherInfo {
    pub fork_user_index: usize,
    pub turn_id: Option<String>,
    pub agent_message_id: Option<String>,
    pub current_index: usize,
    pub total: usize,
    pub versions: Vec<BranchVersionOption>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBranchState {
    pub active_branch_id: Option<String>,
    pub active_external_id: Option<String>,
    pub switchers: Vec<BranchSwitcherInfo>,
}

pub fn branch_metadata_key(conversation_id: i32) -> String {
    format!("{BRANCH_METADATA_PREFIX}{conversation_id}")
}

/// Collapse whitespace runs and cap preview length at `PREVIEW_MAX_CHARS` chars.
pub fn make_preview(text: &str) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let mut chars = collapsed.chars();
    let head: String = chars.by_ref().take(PREVIEW_MAX_CHARS).collect();
    if chars.next().is_some() {
        let mut trimmed: String = head
            .chars()
            .take(PREVIEW_MAX_CHARS.saturating_sub(1))
            .collect();
        trimmed.push('…');
        Some(trimmed)
    } else {
        Some(head)
    }
}

fn find_node_index_by_id(nodes: &[ConversationBranchNode], id: &str) -> Option<usize> {
    nodes.iter().position(|n| n.id == id)
}

/// Record a new branch created by editing the user message at `fork_user_index`.
#[allow(clippy::too_many_arguments)]
pub fn record_edit_branch(
    tree: Option<ConversationBranchTree>,
    agent_type: &str,
    current_external_id: &str,
    new_external_id: &str,
    fork_user_index: usize,
    original_preview: Option<String>,
    edited_preview: Option<String>,
    now: DateTime<Utc>,
) -> ConversationBranchTree {
    let new_branch_id = format!("b-{}", uuid::Uuid::new_v4());

    let mut tree = match tree {
        Some(existing)
            if existing
                .nodes
                .iter()
                .any(|n| n.external_id == current_external_id) =>
        {
            existing
        }
        _ => {
            let mut origin_previews = BTreeMap::new();
            if let Some(orig) = original_preview {
                origin_previews.insert(fork_user_index, orig);
            }
            let root = ConversationBranchNode {
                id: ROOT_BRANCH_ID.to_string(),
                external_id: current_external_id.to_string(),
                parent_branch_id: None,
                fork_user_index: None,
                label_preview: None,
                origin_previews,
                created_at: now,
                last_active_at: now,
            };
            let child = ConversationBranchNode {
                id: new_branch_id.clone(),
                external_id: new_external_id.to_string(),
                parent_branch_id: Some(ROOT_BRANCH_ID.to_string()),
                fork_user_index: Some(fork_user_index),
                label_preview: edited_preview,
                origin_previews: BTreeMap::new(),
                created_at: now,
                last_active_at: now,
            };
            return ConversationBranchTree {
                version: BRANCH_TREE_VERSION,
                agent_type: agent_type.to_string(),
                active_branch_id: new_branch_id,
                nodes: vec![root, child],
            };
        }
    };

    if tree.agent_type.is_empty() {
        tree.agent_type = agent_type.to_string();
    }

    // Locate the current node matching `current_external_id`, preferring `active_branch_id`.
    let active_idx = find_node_index_by_id(&tree.nodes, &tree.active_branch_id)
        .filter(|&i| tree.nodes[i].external_id == current_external_id)
        .or_else(|| {
            tree.nodes
                .iter()
                .position(|n| n.external_id == current_external_id)
        })
        .expect("checked above that current_external_id exists");

    // Walk up past any ancestor that diverged at >= `fork_user_index` so multiple edits of the
    // same message become siblings on the same parent track rather than chaining deeper.
    let mut attach_idx = active_idx;
    let mut visited = HashSet::new();
    while visited.insert(attach_idx) {
        let Some(u) = tree.nodes[attach_idx].fork_user_index else {
            break;
        };
        if u < fork_user_index {
            break;
        }
        let Some(parent_id) = tree.nodes[attach_idx].parent_branch_id.as_deref() else {
            break;
        };
        let Some(parent_idx) = find_node_index_by_id(&tree.nodes, parent_id) else {
            break;
        };
        attach_idx = parent_idx;
    }

    let attach_parent_id = tree.nodes[attach_idx].id.clone();
    if let Some(orig) = original_preview {
        tree.nodes[attach_idx]
            .origin_previews
            .entry(fork_user_index)
            .or_insert(orig);
    }

    tree.nodes.push(ConversationBranchNode {
        id: new_branch_id.clone(),
        external_id: new_external_id.to_string(),
        parent_branch_id: Some(attach_parent_id),
        fork_user_index: Some(fork_user_index),
        label_preview: edited_preview,
        origin_previews: BTreeMap::new(),
        created_at: now,
        last_active_at: now,
    });
    tree.active_branch_id = new_branch_id;
    tree
}

/// Synchronize `active_branch_id` to whichever node holds `external_id`.
/// Returns `true` if `external_id` is in the tree.
pub fn reconcile_active_for_external_id(
    tree: &mut ConversationBranchTree,
    external_id: &str,
) -> bool {
    if tree
        .nodes
        .iter()
        .any(|n| n.id == tree.active_branch_id && n.external_id == external_id)
    {
        return true;
    }
    if let Some(node) = tree.nodes.iter().find(|n| n.external_id == external_id) {
        tree.active_branch_id = node.id.clone();
        true
    } else {
        false
    }
}

/// Mark `target_branch_id` as the active branch and return its `external_id`.
pub fn activate_branch(
    tree: &mut ConversationBranchTree,
    target_branch_id: &str,
    now: DateTime<Utc>,
) -> Option<String> {
    let idx = find_node_index_by_id(&tree.nodes, target_branch_id)?;
    tree.nodes[idx].last_active_at = now;
    tree.active_branch_id = tree.nodes[idx].id.clone();
    Some(tree.nodes[idx].external_id.clone())
}

/// Compute all branch switchers visible along the currently active root-to-leaf path.
pub fn compute_switchers(tree: &ConversationBranchTree) -> Vec<BranchSwitcherInfo> {
    let Some(active_idx) = find_node_index_by_id(&tree.nodes, &tree.active_branch_id) else {
        return Vec::new();
    };

    let mut id_to_idx: HashMap<&str, usize> = HashMap::with_capacity(tree.nodes.len());
    let mut children_by_parent: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, node) in tree.nodes.iter().enumerate() {
        id_to_idx.insert(node.id.as_str(), idx);
        if let Some(pid) = node.parent_branch_id.as_deref() {
            children_by_parent.entry(pid).or_default().push(idx);
        }
    }

    // Build root -> active path, cycle-guarded.
    let mut rev_path = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = Some(active_idx);
    while let Some(idx) = cursor {
        if !seen.insert(idx) {
            break;
        }
        rev_path.push(idx);
        cursor = tree.nodes[idx]
            .parent_branch_id
            .as_deref()
            .and_then(|pid| id_to_idx.get(pid).copied());
    }
    rev_path.reverse();
    let path = rev_path;

    let best_leaf_in_subtree = |root_idx: usize, min_child_fork_gt: Option<usize>| -> usize {
        let mut candidates = vec![root_idx];
        let mut stack = Vec::new();
        let mut visited = HashSet::new();
        visited.insert(root_idx);

        if let Some(direct) = children_by_parent.get(tree.nodes[root_idx].id.as_str()) {
            for &c_idx in direct {
                let allowed = match min_child_fork_gt {
                    Some(u) => tree.nodes[c_idx]
                        .fork_user_index
                        .is_some_and(|cu| cu > u),
                    None => true,
                };
                if allowed && visited.insert(c_idx) {
                    candidates.push(c_idx);
                    stack.push(c_idx);
                }
            }
        }

        while let Some(curr) = stack.pop() {
            if let Some(children) = children_by_parent.get(tree.nodes[curr].id.as_str()) {
                for &c_idx in children {
                    if visited.insert(c_idx) {
                        candidates.push(c_idx);
                        stack.push(c_idx);
                    }
                }
            }
        }

        // Prefer the active branch itself if it belongs to this candidate subtree so that
        // `versions[current_index].branch_id == tree.active_branch_id` always holds.
        if candidates.contains(&active_idx) {
            return active_idx;
        }

        *candidates
            .iter()
            .max_by_key(|&&idx| {
                (
                    tree.nodes[idx].last_active_at,
                    tree.nodes[idx].created_at,
                    idx,
                )
            })
            .expect("candidates always contains root_idx")
    };

    let mut switchers = Vec::new();
    for (pos, &p_idx) in path.iter().enumerate() {
        let p_node = &tree.nodes[p_idx];
        let next_idx = path.get(pos + 1).copied();
        let next_limit = next_idx.and_then(|idx| tree.nodes[idx].fork_user_index);

        let Some(direct_children) = children_by_parent.get(p_node.id.as_str()) else {
            continue;
        };

        let mut fork_indices: Vec<usize> = direct_children
            .iter()
            .filter_map(|&c_idx| tree.nodes[c_idx].fork_user_index)
            .filter(|&u| next_limit.is_none_or(|lim| u <= lim))
            .collect();
        fork_indices.sort_unstable();
        fork_indices.dedup();

        for u in fork_indices {
            let mut matching_children: Vec<usize> = direct_children
                .iter()
                .copied()
                .filter(|&c_idx| tree.nodes[c_idx].fork_user_index == Some(u))
                .collect();
            matching_children.sort_by(|&a, &b| {
                tree.nodes[a]
                    .created_at
                    .cmp(&tree.nodes[b].created_at)
                    .then_with(|| tree.nodes[a].id.cmp(&tree.nodes[b].id))
            });

            if matching_children.is_empty() {
                continue;
            }

            let origin_target_idx = best_leaf_in_subtree(p_idx, Some(u));
            let origin_node = &tree.nodes[origin_target_idx];
            let mut versions = Vec::with_capacity(1 + matching_children.len());
            versions.push(BranchVersionOption {
                branch_id: origin_node.id.clone(),
                external_id: origin_node.external_id.clone(),
                label_preview: p_node.origin_previews.get(&u).cloned(),
                created_at: origin_node.created_at,
            });

            let mut current_index = 0usize;
            for (child_pos, &c_idx) in matching_children.iter().enumerate() {
                if next_idx == Some(c_idx) {
                    current_index = 1 + child_pos;
                }
                let target_idx = best_leaf_in_subtree(c_idx, None);
                let target_node = &tree.nodes[target_idx];
                versions.push(BranchVersionOption {
                    branch_id: target_node.id.clone(),
                    external_id: target_node.external_id.clone(),
                    label_preview: tree.nodes[c_idx].label_preview.clone(),
                    created_at: tree.nodes[c_idx].created_at,
                });
            }

            if versions.len() > 1 {
                switchers.push(BranchSwitcherInfo {
                    fork_user_index: u,
                    turn_id: None,
                    agent_message_id: None,
                    current_index,
                    total: versions.len(),
                    versions,
                });
            }
        }
    }

    switchers.sort_by_key(|s| s.fork_user_index);
    switchers
}

pub async fn load_tree<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<Option<ConversationBranchTree>, DbError> {
    let key = branch_metadata_key(conversation_id);
    let Some(raw) = app_metadata_service::get_value_conn(conn, &key).await? else {
        return Ok(None);
    };
    match serde_json::from_str::<ConversationBranchTree>(&raw) {
        Ok(tree) => Ok(Some(tree)),
        Err(e) => {
            tracing::warn!(
                target: "codeg_lib::db::service::conversation_branch_service",
                conversation_id,
                error = %e,
                "failed to deserialize conversation branch tree; ignoring stored value"
            );
            Ok(None)
        }
    }
}

pub async fn save_tree<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    tree: &ConversationBranchTree,
) -> Result<(), DbError> {
    let key = branch_metadata_key(conversation_id);
    let raw = serde_json::to_string(tree)
        .map_err(|e| DbError::Io(std::io::Error::other(format!("serialize branch tree: {e}"))))?;
    app_metadata_service::upsert_value(conn, &key, &raw).await
}

/// Move a conversation's branch tree metadata to another conversation row (for explicit fork).
pub async fn move_tree<C: ConnectionTrait>(
    conn: &C,
    from_conversation_id: i32,
    to_conversation_id: i32,
) -> Result<(), DbError> {
    if from_conversation_id == to_conversation_id {
        return Ok(());
    }
    let from_key = branch_metadata_key(from_conversation_id);
    let Some(raw) = app_metadata_service::get_value_conn(conn, &from_key).await? else {
        return Ok(());
    };
    let to_key = branch_metadata_key(to_conversation_id);
    app_metadata_service::upsert_value(conn, &to_key, &raw).await?;
    app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.eq(from_key))
        .exec(conn)
        .await?;
    Ok(())
}

/// All `external_id`s registered in `conversation_id`'s branch tree.
pub async fn known_branch_session_ids(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Vec<String>, DbError> {
    let Some(tree) = load_tree(conn, conversation_id).await? else {
        return Ok(Vec::new());
    };
    Ok(tree.nodes.into_iter().map(|n| n.external_id).collect())
}

/// Return `(agent_type, external_id)` for every non-active branch session across all
/// conversations so local session scans / auto-sync never re-import hidden branches.
pub async fn load_all_hidden_branch_sessions(
    conn: &DatabaseConnection,
) -> Result<HashSet<(String, String)>, DbError> {
    let rows = app_metadata::Entity::find()
        .filter(app_metadata::Column::Key.starts_with(BRANCH_METADATA_PREFIX))
        .filter(app_metadata::Column::DeletedAt.is_null())
        .all(conn)
        .await?;

    let mut hidden = HashSet::new();
    for row in rows {
        let tree: ConversationBranchTree = match serde_json::from_str(&row.value) {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!(
                    target: "codeg_lib::db::service::conversation_branch_service",
                    key = %row.key,
                    error = %e,
                    "ignoring unreadable conversation branch metadata row"
                );
                continue;
            }
        };
        if tree.agent_type.is_empty() {
            continue;
        }
        let active_ext = tree
            .nodes
            .iter()
            .find(|n| n.id == tree.active_branch_id)
            .map(|n| n.external_id.as_str());
        for node in &tree.nodes {
            if node.id != tree.active_branch_id && Some(node.external_id.as_str()) != active_ext {
                hidden.insert((tree.agent_type.clone(), node.external_id.clone()));
            }
        }
    }
    Ok(hidden)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;
    use chrono::Duration;

    #[test]
    fn make_preview_collapses_whitespace_and_truncates_utf8_safely() {
        assert_eq!(make_preview("   \n\t  "), None);
        assert_eq!(
            make_preview("  hello \n  world\t! "),
            Some("hello world !".to_string())
        );

        let long_cjk = "你好".repeat(60);
        let preview = make_preview(&long_cjk).expect("preview");
        assert_eq!(preview.chars().count(), PREVIEW_MAX_CHARS);
        assert!(preview.ends_with('…'));
    }

    #[test]
    fn single_edit_and_sibling_edit_at_same_index() {
        let t0 = Utc::now();
        let t1 = t0 + Duration::seconds(10);
        let t2 = t0 + Duration::seconds(20);

        let tree = record_edit_branch(
            None,
            "claude_code",
            "S1",
            "S2",
            1,
            Some("original msg 1".into()),
            Some("edited msg 1 v2".into()),
            t1,
        );
        assert_eq!(tree.nodes.len(), 2);
        let s2_id = tree.active_branch_id.clone();

        let switchers = compute_switchers(&tree);
        assert_eq!(switchers.len(), 1);
        assert_eq!(switchers[0].fork_user_index, 1);
        assert_eq!(switchers[0].current_index, 1);
        assert_eq!(switchers[0].total, 2);
        assert_eq!(
            switchers[0].versions[0].label_preview.as_deref(),
            Some("original msg 1")
        );
        assert_eq!(
            switchers[0].versions[1].label_preview.as_deref(),
            Some("edited msg 1 v2")
        );
        assert_eq!(switchers[0].versions[0].external_id, "S1");
        assert_eq!(switchers[0].versions[1].external_id, "S2");

        // Edit the same user index 1 again from S2 -> creates S3 as a sibling under root.
        let tree = record_edit_branch(
            Some(tree),
            "claude_code",
            "S2",
            "S3",
            1,
            Some("edited msg 1 v2".into()),
            Some("edited msg 1 v3".into()),
            t2,
        );
        assert_eq!(tree.nodes.len(), 3);
        let s3_id = tree.active_branch_id.clone();
        assert_ne!(s2_id, s3_id);

        let switchers = compute_switchers(&tree);
        assert_eq!(switchers.len(), 1);
        assert_eq!(switchers[0].total, 3);
        assert_eq!(switchers[0].current_index, 2);
        assert_eq!(
            switchers[0]
                .versions
                .iter()
                .map(|v| v.external_id.as_str())
                .collect::<Vec<_>>(),
            vec!["S1", "S2", "S3"]
        );
        // Original preview at index 1 stays "original msg 1".
        assert_eq!(
            switchers[0].versions[0].label_preview.as_deref(),
            Some("original msg 1")
        );
    }

    #[test]
    fn nested_branches_hide_downstream_switchers_and_restore_latest_leaf() {
        let t0 = Utc::now();
        let t1 = t0 + Duration::seconds(10);
        let t2 = t0 + Duration::seconds(20);
        let t3 = t0 + Duration::seconds(30);
        let t4 = t0 + Duration::seconds(40);
        let t5 = t0 + Duration::seconds(50);

        // Edit u=1 on S1 -> S2.
        let tree = record_edit_branch(
            None,
            "antigravity",
            "S1",
            "S2",
            1,
            Some("u1-orig".into()),
            Some("u1-v2".into()),
            t1,
        );
        // Edit u=3 on S2 -> S4 (nested under S2).
        let mut tree = record_edit_branch(
            Some(tree),
            "antigravity",
            "S2",
            "S4",
            3,
            Some("u3-orig".into()),
            Some("u3-v2".into()),
            t2,
        );
        let s4_id = tree.active_branch_id.clone();

        // While on S4, both u=1 (2/2) and u=3 (2/2) switchers are visible.
        let switchers = compute_switchers(&tree);
        assert_eq!(switchers.len(), 2);
        assert_eq!(switchers[0].fork_user_index, 1);
        assert_eq!(switchers[0].current_index, 1);
        assert_eq!(switchers[0].versions[1].branch_id, s4_id);
        assert_eq!(switchers[1].fork_user_index, 3);
        assert_eq!(switchers[1].current_index, 1);

        // Switch u=1 back to S1 (index 0).
        let s1_id = switchers[0].versions[0].branch_id.clone();
        assert_eq!(activate_branch(&mut tree, &s1_id, t3).as_deref(), Some("S1"));

        // On S1, only u=1 switcher (1/2) is visible — u=3 is on S2/S4, not S1!
        let switchers_on_s1 = compute_switchers(&tree);
        assert_eq!(switchers_on_s1.len(), 1);
        assert_eq!(switchers_on_s1[0].fork_user_index, 1);
        assert_eq!(switchers_on_s1[0].current_index, 0);
        // Switching forward from S1 should land back on S4 (last active leaf under S2).
        assert_eq!(switchers_on_s1[0].versions[1].external_id, "S4");

        // Now edit u=0 on S1 -> S5.
        let mut tree = record_edit_branch(
            Some(tree),
            "antigravity",
            "S1",
            "S5",
            0,
            Some("u0-orig".into()),
            Some("u0-v2".into()),
            t4,
        );
        let switchers_on_s5 = compute_switchers(&tree);
        assert_eq!(switchers_on_s5.len(), 1);
        assert_eq!(switchers_on_s5[0].fork_user_index, 0);
        assert_eq!(switchers_on_s5[0].current_index, 1);
        // Switching back from S5 to v0 at u=0 returns to S1 (whose t3 > S4's t2).
        let back_id = switchers_on_s5[0].versions[0].branch_id.clone();
        assert_eq!(
            activate_branch(&mut tree, &back_id, t5).as_deref(),
            Some("S1")
        );
        assert_eq!(compute_switchers(&tree).len(), 2);
    }

    #[tokio::test]
    async fn db_persistence_hidden_sessions_and_move_tree() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/branch-svc-test").await;
        let c1 = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let c2 = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        let now = Utc::now();
        let tree = record_edit_branch(
            None,
            "claude_code",
            "S1",
            "S2",
            0,
            Some("first".into()),
            Some("first edited".into()),
            now,
        );
        save_tree(&db.conn, c1, &tree).await.expect("save");

        let known = known_branch_session_ids(&db.conn, c1)
            .await
            .expect("known ids");
        assert_eq!(known.len(), 2);
        assert!(known.contains(&"S1".to_string()));
        assert!(known.contains(&"S2".to_string()));

        let hidden = load_all_hidden_branch_sessions(&db.conn)
            .await
            .expect("hidden");
        assert!(hidden.contains(&("claude_code".to_string(), "S1".to_string())));
        assert!(!hidden.contains(&("claude_code".to_string(), "S2".to_string())));

        move_tree(&db.conn, c1, c2).await.expect("move");
        assert!(load_tree(&db.conn, c1).await.expect("c1").is_none());
        assert_eq!(
            load_tree(&db.conn, c2).await.expect("c2"),
            Some(tree)
        );
    }
}
