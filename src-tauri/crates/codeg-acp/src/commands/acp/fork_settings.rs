//! Per-session permission rules, durable Antigravity settings and branch switching.
//! The public commands are shared by the desktop and server.
use std::collections::HashSet;

use super::*;
use crate::acp::antigravity_permissions;
use crate::acp::types::{
    AddAntigravityPermissionRuleResult, AntigravityRuleInspection,
    AntigravityCodegPolicy, AntigravityCodegPolicyPatch, AntigravityPermissionBucket,
    AntigravityPermissionScope, AntigravitySessionRulesSnapshot, AntigravitySettings,
    AntigravityStructuredConfig,
};

#[codeg_macros::boxed_async]
pub async fn acp_get_conversation_branches_core(
    manager: &ConnectionManager,
    db: &AppDatabase,
    conversation_id: i32,
) -> Result<crate::db::service::conversation_branch_service::ConversationBranchState, AcpError> {
    manager.get_conversation_branches(db, conversation_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_get_conversation_branches(
    conversation_id: i32,
    db: State<'_, AppDatabase>,
    manager: State<'_, ConnectionManager>,
) -> Result<crate::db::service::conversation_branch_service::ConversationBranchState, AcpError> {
    acp_get_conversation_branches_core(&manager, &db, conversation_id).await
}

#[codeg_macros::boxed_async]
pub async fn acp_switch_conversation_branch_core(
    manager: &ConnectionManager,
    db: &AppDatabase,
    conversation_id: i32,
    branch_id: &str,
    connection_id: Option<&str>,
) -> Result<crate::db::service::conversation_branch_service::ConversationBranchState, AcpError> {
    manager
        .switch_conversation_branch(db, conversation_id, branch_id, connection_id)
        .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_switch_conversation_branch(
    conversation_id: i32,
    branch_id: String,
    connection_id: Option<String>,
    db: State<'_, AppDatabase>,
    manager: State<'_, ConnectionManager>,
) -> Result<crate::db::service::conversation_branch_service::ConversationBranchState, AcpError> {
    acp_switch_conversation_branch_core(
        &manager,
        &db,
        conversation_id,
        &branch_id,
        connection_id.as_deref(),
    )
    .await
}

// ---------------------------------------------------------------------------
// Antigravity settings.json helpers
// ---------------------------------------------------------------------------

static ANTIGRAVITY_SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn strip_utf8_bom(raw: &str) -> &str {
    raw.trim_start_matches('\u{feff}')
}

fn normalize_antigravity_permission_rules(rules: &[String]) -> Vec<serde_json::Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for rule in rules {
        let trimmed = rule.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(serde_json::Value::String(trimmed.to_string()));
        }
    }
    out
}

fn antigravity_bucket_key(bucket: AntigravityPermissionBucket) -> &'static str {
    match bucket {
        AntigravityPermissionBucket::Allow => "allow",
        AntigravityPermissionBucket::Ask => "ask",
        AntigravityPermissionBucket::Deny => "deny",
    }
}

/// Project the structured permission controls out of an Antigravity
/// `settings.json` document. Malformed JSON yields defaults so the panel
/// remains usable while refusing to overwrite an unparseable file on save.
pub fn parse_antigravity_settings(raw: &str) -> AntigravitySettings {
    let stripped = strip_utf8_bom(raw);
    let Ok(v) = serde_json::from_str::<serde_json::Value>(stripped) else {
        return AntigravitySettings::default();
    };
    let string_list = |pointer: &str| -> Vec<String> {
        v.pointer(pointer)
            .and_then(|val| val.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|i| i.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    AntigravitySettings {
        permissions_allow: string_list("/permissions/allow"),
        permissions_ask: string_list("/permissions/ask"),
        permissions_deny: string_list("/permissions/deny"),
        tool_permission: v
            .get("toolPermission")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        allow_non_workspace_access: v
            .get("allowNonWorkspaceAccess")
            .and_then(serde_json::Value::as_bool),
    }
}

/// Merge the Antigravity panel's structured controls into the existing
/// `settings.json` text while preserving all unmanaged CLI settings verbatim.
pub fn apply_antigravity_structured_config(
    base: &str,
    patch: &AntigravityStructuredConfig,
) -> Result<String, AcpError> {
    let stripped = strip_utf8_bom(base);
    let mut root: serde_json::Value = if stripped.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(stripped)
            .map_err(|e| AcpError::protocol(format!("invalid antigravity settings.json: {e}")))?
    };
    let Some(obj) = root.as_object_mut() else {
        return Err(AcpError::protocol(
            "invalid antigravity settings.json: root must be a JSON object",
        ));
    };

    let has_rule_patch = patch.permissions_allow.is_some()
        || patch.permissions_ask.is_some()
        || patch.permissions_deny.is_some();
    if has_rule_patch {
        if obj
            .get("permissions")
            .is_some_and(|existing| !existing.is_object() && !existing.is_null())
        {
            return Err(AcpError::protocol(
                "invalid antigravity settings.json: permissions must be a JSON object",
            ));
        }
        let permissions = obj
            .entry("permissions")
            .or_insert_with(|| serde_json::json!({}));
        if permissions.is_null() {
            *permissions = serde_json::json!({});
        }
        let perm_obj = permissions.as_object_mut().ok_or_else(|| {
            AcpError::protocol("invalid antigravity settings.json: permissions must be a JSON object")
        })?;
        let mut set_rules = |key: &str, rules: &Option<Vec<String>>| {
            if let Some(rules) = rules {
                let cleaned = normalize_antigravity_permission_rules(rules);
                perm_obj.insert(key.to_string(), serde_json::Value::Array(cleaned));
            }
        };
        set_rules("allow", &patch.permissions_allow);
        set_rules("ask", &patch.permissions_ask);
        set_rules("deny", &patch.permissions_deny);
    }

    if let Some(tool_permission) = &patch.tool_permission {
        let trimmed = tool_permission.trim();
        if trimmed.is_empty() {
            obj.remove("toolPermission");
        } else {
            obj.insert(
                "toolPermission".to_string(),
                serde_json::Value::String(trimmed.to_string()),
            );
        }
    }

    if let Some(allow_non_workspace) = patch.allow_non_workspace_access {
        obj.insert(
            "allowNonWorkspaceAccess".to_string(),
            serde_json::Value::Bool(allow_non_workspace),
        );
    }

    serde_json::to_string_pretty(&root)
        .map_err(|e| AcpError::protocol(format!("serialize antigravity settings failed: {e}")))
}

/// Append a single permission rule into `permissions.<bucket>` if not already
/// present. Returns `(updated_json, true)` when inserted or `(base_or_pretty, false)`
/// when the rule already exists.
pub fn apply_antigravity_add_rule(
    base: &str,
    bucket: AntigravityPermissionBucket,
    rule: &str,
) -> Result<(String, bool), AcpError> {
    let trimmed = rule.trim();
    if trimmed.is_empty() {
        return Err(AcpError::protocol("permission rule must not be empty"));
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(AcpError::protocol(
            "permission rule must be a single line",
        ));
    }

    let stripped = strip_utf8_bom(base);
    let mut root: serde_json::Value = if stripped.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(stripped)
            .map_err(|e| AcpError::protocol(format!("invalid antigravity settings.json: {e}")))?
    };
    let Some(obj) = root.as_object_mut() else {
        return Err(AcpError::protocol(
            "invalid antigravity settings.json: root must be a JSON object",
        ));
    };

    if obj
        .get("permissions")
        .is_some_and(|existing| !existing.is_object() && !existing.is_null())
    {
        return Err(AcpError::protocol(
            "invalid antigravity settings.json: permissions must be a JSON object",
        ));
    }
    let permissions = obj
        .entry("permissions")
        .or_insert_with(|| serde_json::json!({}));
    if permissions.is_null() {
        *permissions = serde_json::json!({});
    }
    let perm_obj = permissions.as_object_mut().ok_or_else(|| {
        AcpError::protocol("invalid antigravity settings.json: permissions must be a JSON object")
    })?;

    let key = antigravity_bucket_key(bucket);
    if perm_obj
        .get(key)
        .is_some_and(|existing_list| !existing_list.is_array() && !existing_list.is_null())
    {
        return Err(AcpError::protocol(format!(
            "invalid antigravity settings.json: permissions.{key} must be an array"
        )));
    }
    let list_val = perm_obj
        .entry(key)
        .or_insert_with(|| serde_json::json!([]));
    if list_val.is_null() {
        *list_val = serde_json::json!([]);
    }
    let list = list_val.as_array_mut().ok_or_else(|| {
        AcpError::protocol(format!(
            "invalid antigravity settings.json: permissions.{key} must be an array"
        ))
    })?;

    let already_present = list
        .iter()
        .filter_map(serde_json::Value::as_str)
        .any(|existing| existing.trim() == trimmed);
    if already_present {
        return Ok((stripped.to_string(), false));
    }

    list.push(serde_json::Value::String(trimmed.to_string()));
    let serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| AcpError::protocol(format!("serialize antigravity settings failed: {e}")))?;
    Ok((serialized, true))
}

/// Serialize the approval card's append with the settings panel's patch.
/// Read failures and malformed JSON must never be treated as an empty policy.
pub(super) fn patch_antigravity_settings(
    path: &Path,
    raw: Option<&str>,
    structured: Option<&AntigravityStructuredConfig>,
) -> Result<(), AcpError> {
    let _guard = ANTIGRAVITY_SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let (Some(raw), None) = (raw, structured) {
        return persist_antigravity_settings(path, raw);
    }
    let mut settings = serde_json::Value::Object(json_to_change(path)?);
    if let Some(raw) = raw {
        let patch = serde_json::from_str(raw)
            .map_err(|error| AcpError::protocol(format!("invalid config_json: {error}")))?;
        merge_json_values(&mut settings, &patch);
    }
    if let Some(patch) = structured {
        let merged = apply_antigravity_structured_config(&settings.to_string(), patch)?;
        if serde_json::from_str::<serde_json::Value>(&merged).ok().as_ref() != Some(&settings)
            || raw.is_some()
        {
            write_antigravity_settings(path, &merged)?;
        }
    }
    Ok(())
}

fn write_antigravity_settings(path: &Path, text: &str) -> Result<(), AcpError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| AcpError::protocol(format!("create Antigravity directory: {error}")))?;
    }
    crate::acp::opencode_config::write_atomic(path, &format!("{}\n",text.trim_end()))
        .map_err(|error| AcpError::protocol(format!("write Antigravity settings: {error}")))
}

fn append_antigravity_rule(path: &Path, bucket: AntigravityPermissionBucket, rule: &str) -> Result<bool, AcpError> {
    let _guard = ANTIGRAVITY_SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let settings = serde_json::Value::Object(json_to_change(path)?);
    let (merged, added) = apply_antigravity_add_rule(&settings.to_string(), bucket, rule)?;
    if added {
        write_antigravity_settings(path, &merged)?;
    }
    Ok(added)
}

/// Hydrate the shared [`antigravity_permissions::AntigravityPermissionRuntime`]
/// from SQLite (`app_metadata`) before any connection starts.
#[codeg_macros::boxed_async]
pub async fn hydrate_antigravity_permission_runtime(
    db: &AppDatabase,
    manager: &ConnectionManager,
) {
    antigravity_permissions::hydrate_runtime_from_db(
        &db.conn,
        &manager.antigravity_permissions(),
        true,
    )
    .await;
}

/// Append one rule into Antigravity's session memory, project DB policy, or
/// global `settings.json`. Session and project rules apply immediately in
/// running sessions; global `settings.json` rules apply on new/restarted
/// Antigravity processes.
#[allow(clippy::too_many_arguments)]
#[codeg_macros::boxed_async]
pub async fn acp_antigravity_add_permission_rule_core(
    bucket: AntigravityPermissionBucket,
    rule: String,
    scope: Option<AntigravityPermissionScope>,
    connection_id: Option<String>,
    workspace: Option<String>,
    db: &AppDatabase,
    manager: &ConnectionManager,
    data_dir: &Path,
    emitter: &EventEmitter,
) -> Result<AddAntigravityPermissionRuleResult, AcpError> {
    let scope = scope.unwrap_or(AntigravityPermissionScope::Global);
    let trimmed = rule.trim().to_string();
    if trimmed.is_empty() {
        return Err(AcpError::protocol("permission rule must not be empty"));
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(AcpError::protocol(
            "permission rule must be a single line",
        ));
    }

    match scope {
        AntigravityPermissionScope::Session => {
            let conn_id = connection_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AcpError::protocol("connection_id is required for session-scoped rules")
                })?;
            let added = manager
                .antigravity_permissions()
                .add_session_rule(conn_id, bucket, &trimmed);
            Ok(AddAntigravityPermissionRuleResult {
                added,
                rule: trimmed,
                bucket,
                scope,
                settings_path: String::new(),
                affected_sessions: 0,
            })
        }
        AntigravityPermissionScope::Project => {
            let ws = workspace
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AcpError::protocol("workspace is required for project-scoped rules")
                })?;
            let (added, display_ws) = {
                let _policy_guard = manager.antigravity_permissions().lock_policy_io().await;
                let current = antigravity_permissions::load_policy_from_db(&db.conn).await?;
                let (next_policy, added, display_ws) =
                    antigravity_permissions::append_workspace_rule(&current, ws, bucket, &trimmed)?;
                if added {
                    let saved =
                        antigravity_permissions::save_policy_to_db(&db.conn, &next_policy).await?;
                    manager.antigravity_permissions().apply_policy(saved);
                }
                (added, display_ws)
            };
            if added {
                emit_acp_agents_updated(emitter, "config_updated", Some(AgentType::Antigravity));
            }
            Ok(AddAntigravityPermissionRuleResult {
                added,
                rule: trimmed,
                bucket,
                scope,
                settings_path: display_ws,
                affected_sessions: 0,
            })
        }
        AntigravityPermissionScope::Global => {
            let overlay = agent_env_overlay_from_db(db, AgentType::Antigravity).await?;
            let path = native_path_for_write(
                AgentType::Antigravity,
                agent_local_config_path(AgentType::Antigravity, &overlay),
            )?;
            let added = append_antigravity_rule(&path, bucket, &trimmed)?;
            let affected_sessions = if added {
                emit_acp_agents_updated(emitter, "config_updated", Some(AgentType::Antigravity));
                settings::own_settings_saved(AgentType::Antigravity, db, manager, data_dir, emitter).await
            } else {
                0
            };
            Ok(AddAntigravityPermissionRuleResult {
                added,
                rule: trimmed,
                bucket,
                scope,
                settings_path: path.display().to_string(),
                affected_sessions,
            })
        }
    }
}

#[cfg(feature = "tauri-runtime")]
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_add_permission_rule(
    bucket: AntigravityPermissionBucket,
    rule: String,
    scope: Option<AntigravityPermissionScope>,
    connection_id: Option<String>,
    workspace: Option<String>,
    manager: State<'_, ConnectionManager>,
    db: State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<AddAntigravityPermissionRuleResult, AcpError> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let emitter = EventEmitter::from_app(&app);
    acp_antigravity_add_permission_rule_core(
        bucket,
        rule,
        scope,
        connection_id,
        workspace,
        &db,
        &manager,
        &app_data_dir,
        &emitter,
    )
    .await
}

#[codeg_macros::boxed_async]
pub async fn acp_antigravity_get_policy_core(
    db: &AppDatabase,
    manager: &ConnectionManager,
) -> Result<AntigravityCodegPolicy, AcpError> {
    let _policy_guard = manager.antigravity_permissions().lock_policy_io().await;
    let policy = antigravity_permissions::load_policy_from_db(&db.conn).await?;
    manager
        .antigravity_permissions()
        .apply_policy(policy.clone());
    Ok(policy)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_get_policy(
    manager: State<'_, ConnectionManager>,
    db: State<'_, AppDatabase>,
) -> Result<AntigravityCodegPolicy, AcpError> {
    acp_antigravity_get_policy_core(&db, &manager).await
}

#[codeg_macros::boxed_async]
pub async fn acp_antigravity_update_policy_core(
    patch: AntigravityCodegPolicyPatch,
    db: &AppDatabase,
    manager: &ConnectionManager,
    emitter: &EventEmitter,
) -> Result<AntigravityCodegPolicy, AcpError> {
    let saved = {
        let _policy_guard = manager.antigravity_permissions().lock_policy_io().await;
        // Only an explicit `replace` skips reading the stored policy (the
        // reset that recovers from unreadable JSON). Any other update reads
        // first, so a failed read aborts instead of saving a partial policy.
        let next = if patch.replace {
            match (patch.high_risk_guard, patch.workspaces) {
                (Some(high_risk_guard), Some(workspaces)) => AntigravityCodegPolicy {
                    high_risk_guard,
                    workspaces,
                },
                _ => {
                    return Err(AcpError::protocol(
                        "replacing the antigravity policy needs both high_risk_guard and workspaces",
                    ))
                }
            }
        } else {
            let mut current = antigravity_permissions::load_policy_from_db(&db.conn).await?;
            if let Some(guard) = patch.high_risk_guard {
                current.high_risk_guard = guard;
            }
            if let Some(workspaces) = patch.workspaces {
                current.workspaces = workspaces;
            }
            current
        };
        let saved = antigravity_permissions::save_policy_to_db(&db.conn, &next).await?;
        manager
            .antigravity_permissions()
            .apply_policy(saved.clone());
        saved
    };
    emit_acp_agents_updated(emitter, "config_updated", Some(AgentType::Antigravity));
    Ok(saved)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_update_policy(
    patch: AntigravityCodegPolicyPatch,
    manager: State<'_, ConnectionManager>,
    db: State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<AntigravityCodegPolicy, AcpError> {
    let emitter = EventEmitter::from_app(&app);
    acp_antigravity_update_policy_core(patch, &db, &manager, &emitter).await
}

#[codeg_macros::boxed_async]
pub async fn acp_antigravity_get_session_rules_core(
    connection_id: String,
    manager: &ConnectionManager,
) -> Result<AntigravitySessionRulesSnapshot, AcpError> {
    let trimmed = connection_id.trim().to_string();
    if trimmed.is_empty() {
        return Err(AcpError::protocol("connection_id must not be empty"));
    }
    let rules = manager.antigravity_permissions().get_session_rules(&trimmed);
    Ok(AntigravitySessionRulesSnapshot {
        connection_id: trimmed,
        rules,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_get_session_rules(
    connection_id: String,
    manager: State<'_, ConnectionManager>,
) -> Result<AntigravitySessionRulesSnapshot, AcpError> {
    acp_antigravity_get_session_rules_core(connection_id, &manager).await
}

#[codeg_macros::boxed_async]
pub async fn acp_antigravity_clear_session_rules_core(
    connection_id: String,
    manager: &ConnectionManager,
) -> Result<(), AcpError> {
    let trimmed = connection_id.trim();
    if trimmed.is_empty() {
        return Err(AcpError::protocol("connection_id must not be empty"));
    }
    manager
        .antigravity_permissions()
        .clear_session_rules(trimmed);
    Ok(())
}

#[codeg_macros::boxed_async]
pub async fn acp_antigravity_inspect_permission_rules_core(
    tool_call: serde_json::Value,
    cwd: Option<String>,
    bucket: AntigravityPermissionBucket,
    draft_rule: Option<String>,
    manager: &ConnectionManager,
) -> Result<AntigravityRuleInspection, AcpError> {
    let high_risk_guard = manager.antigravity_permissions().high_risk_guard_enabled();
    Ok(antigravity_permissions::inspect_permission_rules(
        &tool_call,
        cwd.as_deref(),
        bucket,
        draft_rule.as_deref(),
        high_risk_guard,
    ))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_inspect_permission_rules(
    tool_call: serde_json::Value,
    cwd: Option<String>,
    bucket: AntigravityPermissionBucket,
    draft_rule: Option<String>,
    manager: State<'_, ConnectionManager>,
) -> Result<AntigravityRuleInspection, AcpError> {
    acp_antigravity_inspect_permission_rules_core(tool_call, cwd, bucket, draft_rule, &manager)
        .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_antigravity_clear_session_rules(
    connection_id: String,
    manager: State<'_, ConnectionManager>,
) -> Result<(), AcpError> {
    acp_antigravity_clear_session_rules_core(connection_id, &manager).await
}


#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_antigravity_settings_handles_bom_and_defaults() {
        let raw = "\u{feff}{\"modelProvider\":\"gemini\",\"toolPermission\":\"proceed-in-sandbox\",\"allowNonWorkspaceAccess\":true,\"permissions\":{\"allow\":[\" command(git status) \",\"\"],\"ask\":[\"command(git push)\"],\"deny\":[\"command(rm -rf)\"]}}";
        let parsed = parse_antigravity_settings(raw);
        assert_eq!(parsed.permissions_allow, vec!["command(git status)"]);
        assert_eq!(parsed.permissions_ask, vec!["command(git push)"]);
        assert_eq!(parsed.permissions_deny, vec!["command(rm -rf)"]);
        assert_eq!(
            parsed.tool_permission.as_deref(),
            Some("proceed-in-sandbox")
        );
        assert_eq!(parsed.allow_non_workspace_access, Some(true));

        let invalid = parse_antigravity_settings("{not valid json");
        assert_eq!(invalid, AntigravitySettings::default());
    }

    #[test]
    fn antigravity_structured_config_merges_preserving_unknown_keys() {
        let base = "\u{feff}{\n  \"modelProvider\": \"gemini\",\n  \"orchestrator\": { \"planner\": \"high\" },\n  \"colorScheme\": \"dark\",\n  \"permissions\": {\n    \"allow\": [\"command(ls)\"],\n    \"ask\": [\"command(git push)\"],\n    \"deny\": []\n  }\n}";
        let patch = AntigravityStructuredConfig {
            permissions_allow: Some(vec![
                "command(git status)".to_string(),
                "  ".to_string(),
                "command(git status)".to_string(),
                "mcp(codeg-mcp/*)".to_string(),
            ]),
            permissions_ask: None,
            permissions_deny: Some(vec!["command(rm -rf)".to_string()]),
            tool_permission: Some("".to_string()),
            allow_non_workspace_access: Some(true),
        };
        let merged = apply_antigravity_structured_config(base, &patch).expect("merge");
        let v: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
        assert_eq!(v.get("modelProvider"), Some(&serde_json::json!("gemini")));
        assert_eq!(
            v.pointer("/orchestrator/planner"),
            Some(&serde_json::json!("high"))
        );
        assert_eq!(v.get("colorScheme"), Some(&serde_json::json!("dark")));
        assert!(v.get("toolPermission").is_none());
        assert_eq!(
            v.get("allowNonWorkspaceAccess"),
            Some(&serde_json::json!(true))
        );
        assert_eq!(
            v.pointer("/permissions/allow"),
            Some(&serde_json::json!([
                "command(git status)",
                "mcp(codeg-mcp/*)"
            ]))
        );
        assert_eq!(
            v.pointer("/permissions/ask"),
            Some(&serde_json::json!(["command(git push)"]))
        );
        assert_eq!(
            v.pointer("/permissions/deny"),
            Some(&serde_json::json!(["command(rm -rf)"]))
        );
    }

    #[test]
    fn antigravity_structured_config_rejects_corrupted_file_or_non_object_permissions() {
        let patch = AntigravityStructuredConfig {
            permissions_allow: Some(vec!["command(git)".to_string()]),
            ..Default::default()
        };
        assert!(apply_antigravity_structured_config("{broken", &patch).is_err());
        assert!(apply_antigravity_structured_config("{\"permissions\": \"bad\"}", &patch).is_err());
    }

    #[test]
    fn antigravity_add_rule_appends_deduplicates_and_validates() {
        let (created, added) =
            apply_antigravity_add_rule("", AntigravityPermissionBucket::Allow, " mcp(codeg-mcp/*) ")
                .expect("create");
        assert!(added);
        let parsed = parse_antigravity_settings(&created);
        assert_eq!(parsed.permissions_allow, vec!["mcp(codeg-mcp/*)"]);

        let (_same, added_again) = apply_antigravity_add_rule(
            &created,
            AntigravityPermissionBucket::Allow,
            "mcp(codeg-mcp/*)",
        )
        .expect("dedup");
        assert!(!added_again);

        let (with_ask, added_ask) = apply_antigravity_add_rule(
            &created,
            AntigravityPermissionBucket::Ask,
            "command(git push)",
        )
        .expect("ask");
        assert!(added_ask);
        let parsed2 = parse_antigravity_settings(&with_ask);
        assert_eq!(parsed2.permissions_allow, vec!["mcp(codeg-mcp/*)"]);
        assert_eq!(parsed2.permissions_ask, vec!["command(git push)"]);

        assert!(
            apply_antigravity_add_rule(&created, AntigravityPermissionBucket::Deny, "   ").is_err()
        );
        assert!(apply_antigravity_add_rule(
            &created,
            AntigravityPermissionBucket::Deny,
            "command(a\nb)"
        )
        .is_err());
    }

    /// An unreadable stored policy must surface as an error everywhere: the
    /// running rules stay in force and nothing overwrites the stored value,
    /// except an explicit `replace` reset.
    #[tokio::test]
    async fn unreadable_antigravity_policy_is_reported_and_never_overwritten() {
        use crate::db::service::app_metadata_service;
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let emitter = EventEmitter::Noop;
        let data_dir = PathBuf::from(".");
        let runtime = manager.antigravity_permissions();

        let ws = |path: &str, deny: &str| crate::acp::types::AntigravityWorkspacePolicy {
            workspace: path.to_string(),
            allow: vec![],
            ask: vec![],
            deny: vec![deny.to_string()],
        };
        acp_antigravity_update_policy_core(
            AntigravityCodegPolicyPatch {
                workspaces: Some(vec![ws("/repo-a", "command(git push)")]),
                ..Default::default()
            },
            &db,
            &manager,
            &emitter,
        )
        .await
        .expect("seed policy");

        const CORRUPT: &str = "{\"high_risk_guard\": tru";
        app_metadata_service::upsert_value(
            &db.conn,
            antigravity_permissions::POLICY_METADATA_KEY,
            CORRUPT,
        )
        .await
        .expect("corrupt the stored policy");
        let stored = || async {
            app_metadata_service::get_value(&db.conn, antigravity_permissions::POLICY_METADATA_KEY)
                .await
                .expect("read stored")
                .expect("stored value")
        };

        // Reading reports the error and keeps the running rules.
        assert!(acp_antigravity_get_policy_core(&db, &manager).await.is_err());
        assert_eq!(runtime.snapshot_policy().workspaces.len(), 1);
        antigravity_permissions::hydrate_runtime_from_db(&db.conn, &runtime, true).await;
        assert_eq!(runtime.snapshot_policy().workspaces.len(), 1);

        // Ordinary writes, even with both fields set, refuse to save.
        assert!(acp_antigravity_update_policy_core(
            AntigravityCodegPolicyPatch {
                high_risk_guard: Some(true),
                workspaces: Some(vec![ws("/repo-b", "command(rm)")]),
                replace: false,
            },
            &db,
            &manager,
            &emitter,
        )
        .await
        .is_err());
        assert!(acp_antigravity_add_permission_rule_core(
            AntigravityPermissionBucket::Deny,
            "command(rm)".to_string(),
            Some(AntigravityPermissionScope::Project),
            None,
            Some("/repo-b".to_string()),
            &db,
            &manager,
            &data_dir,
            &emitter,
        )
        .await
        .is_err());
        assert_eq!(stored().await, CORRUPT);

        // A replace needs both fields, then recovers.
        assert!(acp_antigravity_update_policy_core(
            AntigravityCodegPolicyPatch {
                high_risk_guard: Some(true),
                workspaces: None,
                replace: true,
            },
            &db,
            &manager,
            &emitter,
        )
        .await
        .is_err());
        let reset = acp_antigravity_update_policy_core(
            AntigravityCodegPolicyPatch {
                high_risk_guard: Some(true),
                workspaces: Some(vec![]),
                replace: true,
            },
            &db,
            &manager,
            &emitter,
        )
        .await
        .expect("reset");
        assert!(reset.workspaces.is_empty());
        assert!(acp_antigravity_get_policy_core(&db, &manager).await.is_ok());
    }

    #[tokio::test]
    async fn antigravity_policy_and_scoped_rule_commands_work_end_to_end() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let emitter = EventEmitter::Noop;
        let data_dir = PathBuf::from(".");

        let initial = acp_antigravity_get_policy_core(&db, &manager)
            .await
            .expect("get initial policy");
        assert!(initial.high_risk_guard);
        assert!(initial.workspaces.is_empty());

        let updated = acp_antigravity_update_policy_core(
            AntigravityCodegPolicyPatch {
                high_risk_guard: Some(false),
                workspaces: Some(vec![crate::acp::types::AntigravityWorkspacePolicy {
                    workspace: r"C:\work\demo-repo\".to_string(),
                    allow: vec!["command(git status)".to_string()],
                    ask: vec![],
                    deny: vec![],
                }]),
                replace: false,
            },
            &db,
            &manager,
            &emitter,
        )
        .await
        .expect("update policy");
        assert!(!updated.high_risk_guard);
        assert_eq!(updated.workspaces.len(), 1);

        let proj_res = acp_antigravity_add_permission_rule_core(
            AntigravityPermissionBucket::Allow,
            "command(pnpm test)".to_string(),
            Some(AntigravityPermissionScope::Project),
            None,
            Some("c:/work/demo-repo".to_string()),
            &db,
            &manager,
            &data_dir,
            &emitter,
        )
        .await
        .expect("add project rule");
        assert!(proj_res.added);
        assert_eq!(proj_res.scope, AntigravityPermissionScope::Project);
        assert_eq!(proj_res.affected_sessions, 0);

        let sess_res = acp_antigravity_add_permission_rule_core(
            AntigravityPermissionBucket::Allow,
            "mcp(codeg-mcp/*)".to_string(),
            Some(AntigravityPermissionScope::Session),
            Some("conn-1".to_string()),
            None,
            &db,
            &manager,
            &data_dir,
            &emitter,
        )
        .await
        .expect("add session rule");
        assert!(sess_res.added);
        assert_eq!(sess_res.scope, AntigravityPermissionScope::Session);

        let snap = acp_antigravity_get_session_rules_core("conn-1".to_string(), &manager)
            .await
            .expect("get session rules");
        assert_eq!(snap.rules.allow, vec!["mcp(codeg-mcp/*)"]);

        acp_antigravity_clear_session_rules_core("conn-1".to_string(), &manager)
            .await
            .expect("clear session rules");
        let cleared = acp_antigravity_get_session_rules_core("conn-1".to_string(), &manager)
            .await
            .expect("get cleared rules");
        assert!(cleared.rules.allow.is_empty());
    }

    #[tokio::test]
    async fn antigravity_policy_concurrent_writers_preserve_all_rules_and_guard_updates() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let manager = ConnectionManager::new();
        let emitter = EventEmitter::Noop;
        let data_dir = PathBuf::from(".");
        let workspace = r"C:\work\demo-repo".to_string();

        let (r1, r2, r3, r4, ru) = tokio::join!(
            acp_antigravity_add_permission_rule_core(
                AntigravityPermissionBucket::Allow,
                "command(git status)".to_string(),
                Some(AntigravityPermissionScope::Project),
                None,
                Some(workspace.clone()),
                &db,
                &manager,
                &data_dir,
                &emitter,
            ),
            acp_antigravity_add_permission_rule_core(
                AntigravityPermissionBucket::Allow,
                "command(cargo check)".to_string(),
                Some(AntigravityPermissionScope::Project),
                None,
                Some(workspace.clone()),
                &db,
                &manager,
                &data_dir,
                &emitter,
            ),
            acp_antigravity_add_permission_rule_core(
                AntigravityPermissionBucket::Allow,
                "command(pnpm test)".to_string(),
                Some(AntigravityPermissionScope::Project),
                None,
                Some(workspace.clone()),
                &db,
                &manager,
                &data_dir,
                &emitter,
            ),
            acp_antigravity_add_permission_rule_core(
                AntigravityPermissionBucket::Allow,
                "mcp(codeg-mcp/*)".to_string(),
                Some(AntigravityPermissionScope::Project),
                None,
                Some(workspace.clone()),
                &db,
                &manager,
                &data_dir,
                &emitter,
            ),
            acp_antigravity_update_policy_core(
                AntigravityCodegPolicyPatch {
                    high_risk_guard: Some(false),
                    workspaces: None,
                    replace: false,
                },
                &db,
                &manager,
                &emitter,
            ),
        );

        assert!(r1.expect("rule 1").added);
        assert!(r2.expect("rule 2").added);
        assert!(r3.expect("rule 3").added);
        assert!(r4.expect("rule 4").added);
        assert!(!ru.expect("policy update").high_risk_guard);

        let persisted = acp_antigravity_get_policy_core(&db, &manager)
            .await
            .expect("get persisted policy");
        assert!(!persisted.high_risk_guard);
        assert_eq!(persisted.workspaces.len(), 1);
        let rules = &persisted.workspaces[0].allow;
        for expected in [
            "command(git status)",
            "command(cargo check)",
            "command(pnpm test)",
            "mcp(codeg-mcp/*)",
        ] {
            assert!(
                rules.iter().any(|rule| rule == expected),
                "missing concurrent rule {expected} in {rules:?}"
            );
        }

        let runtime_snap = manager.antigravity_permissions().snapshot_policy();
        assert!(!runtime_snap.high_risk_guard);
        assert_eq!(runtime_snap.workspaces, persisted.workspaces);
    }

    #[tokio::test]
    async fn antigravity_inspect_permission_rules_respects_runtime_guard() {
        let manager = ConnectionManager::new();
        let tool_call = serde_json::json!({
            "kind": "execute",
            "rawInput": { "CommandLine": "rm -rf /tmp/demo" }
        });
        let guarded = acp_antigravity_inspect_permission_rules_core(
            tool_call.clone(),
            Some("/repo".to_string()),
            AntigravityPermissionBucket::Allow,
            Some("command(rm)".to_string()),
            &manager,
        )
        .await
        .expect("inspect with guard enabled");
        assert!(guarded.suggestions.is_empty());
        assert_eq!(
            guarded.unavailable_reason,
            Some(crate::acp::types::AntigravityRuleUnavailableReason::HighRiskGuarded)
        );
    }

    #[test]
    fn a_combined_native_and_permission_patch_keeps_other_settings_and_clears_the_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, r#"{"toolPermission":"ask","other":1,"allowNonWorkspaceAccess":true}"#).unwrap();
        let patch: AntigravityStructuredConfig = serde_json::from_value(
            serde_json::json!({"toolPermission": "", "allowNonWorkspaceAccess": false})
        ).unwrap();
        patch_antigravity_settings(&path, Some(r#"{"useG1Credits":true}"#), Some(&patch)).unwrap();
        let actual: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(actual, serde_json::json!({"other":1,"useG1Credits":true,"allowNonWorkspaceAccess":false}));
        fs::write(&path, "{").unwrap();
        assert!(patch_antigravity_settings(&path, None, Some(&patch)).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "{");
    }
}
