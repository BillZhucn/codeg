use super::*;

/// Whether a fresh `session/new` launch should default to auto mode when the
/// caller did not explicitly choose one. Probes are included so UI option
/// discovery (Ask composer, Settings defaults hint, MCP fallback) agrees with
/// real new sessions.
fn should_default_to_auto_mode(purpose: Option<crate::acp::ext_launch::LaunchPurpose>) -> bool {
    matches!(
        purpose,
        Some(
            crate::acp::ext_launch::LaunchPurpose::Session
                | crate::acp::ext_launch::LaunchPurpose::Probe
        )
    )
}

fn default_auto_mode_candidates(family: AgentType) -> &'static [&'static str] {
    match family {
        AgentType::Codex => &["auto", "agent"],
        _ => &["auto"],
    }
}

fn should_upgrade_initial_mode(family: AgentType, current_mode: &str) -> bool {
    match family {
        AgentType::Codex => matches!(current_mode, "default" | "workspace-write"),
        _ => current_mode == "default",
    }
}

fn is_effort_config_option_id(id: &str) -> bool {
    matches!(id, "reasoning_effort" | "effort" | "thought_level")
}

/// Mirror `session_options::find_mode_option` on raw ACP options, skipping
/// effort selectors that share `category: "mode"` (e.g. Grok's
/// `reasoning_effort`).
fn find_raw_mode_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options
        .iter()
        .filter(|o| matches!(o.kind, SessionConfigKind::Select(_)))
        .find(|o| o.id.to_string() == "mode")
        .or_else(|| {
            options
                .iter()
                .filter(|o| matches!(o.kind, SessionConfigKind::Select(_)))
                .find(|o| {
                    matches!(o.category, Some(SessionConfigOptionCategory::Mode))
                        && !is_effort_config_option_id(&o.id.to_string())
                })
        })
}

fn caller_specified_mode(
    preferred_mode_id: Option<&str>,
    preferred_config_values: &BTreeMap<String, String>,
    initial_config_options: &[SessionConfigOption],
) -> bool {
    preferred_mode_id.is_some()
        || preferred_config_values.contains_key("mode")
        || find_raw_mode_config_option(initial_config_options)
            .is_some_and(|opt| preferred_config_values.contains_key(&opt.id.to_string()))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn with_default_auto_mode(
    purpose: Option<crate::acp::ext_launch::LaunchPurpose>,
    agent_type: AgentType,
    family: AgentType,
    env_pinned: &[String],
    session_modes: Option<&SessionModeState>,
    initial_config_options: &[SessionConfigOption],
    preferred_mode_id: Option<String>,
    mut preferred_config_values: BTreeMap<String, String>,
) -> (Option<String>, BTreeMap<String, String>) {
    if !should_default_to_auto_mode(purpose)
        || caller_specified_mode(
            preferred_mode_id.as_deref(),
            &preferred_config_values,
            initial_config_options,
        )
    {
        return (preferred_mode_id, preferred_config_values);
    }
    let candidates = default_auto_mode_candidates(family);
    if let Some(mode_opt) = find_raw_mode_config_option(initial_config_options) {
        let config_id = mode_opt.id.to_string();
        if config_option_never_replayed(agent_type, env_pinned, &config_id) {
            return (preferred_mode_id, preferred_config_values);
        }
        let SessionConfigKind::Select(select) = &mode_opt.kind else {
            return (preferred_mode_id, preferred_config_values);
        };
        let current = select.current_value.to_string();
        if !should_upgrade_initial_mode(family, &current) {
            return (preferred_mode_id, preferred_config_values);
        }
        if let Some(&cand) = candidates
            .iter()
            .find(|&&cand| cand != current && select_offers_value(mode_opt, cand))
        {
            preferred_config_values.insert(config_id, cand.to_string());
        }
        return (preferred_mode_id, preferred_config_values);
    }
    if let Some(modes) = session_modes {
        let current = modes.current_mode_id.to_string();
        if !should_upgrade_initial_mode(family, &current) {
            return (preferred_mode_id, preferred_config_values);
        }
        if let Some(&cand) = candidates.iter().find(|&&cand| {
            cand != current
                && modes
                    .available_modes
                    .iter()
                    .any(|m| m.id.to_string() == cand)
        }) {
            return (Some(cand.to_string()), preferred_config_values);
        }
    }
    (preferred_mode_id, preferred_config_values)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn mode_select_opt(
        id: &str,
        category: Option<&str>,
        current: &str,
        values: &[&str],
    ) -> SessionConfigOption {
        let mut obj = serde_json::json!({
            "type": "select",
            "id": id,
            "name": id,
            "currentValue": current,
            "options": values
                .iter()
                .map(|v| serde_json::json!({ "value": v, "name": v }))
                .collect::<Vec<_>>(),
        });
        if let Some(cat) = category {
            obj["category"] = serde_json::json!(cat);
        }
        serde_json::from_value(obj).expect("mode select fixture")
    }

    fn grouped_codex_mode_opt(current: &str) -> SessionConfigOption {
        serde_json::from_value(serde_json::json!({
            "type": "select",
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "currentValue": current,
            "options": [
                {
                    "group": "Sandbox Modes",
                    "name": "Sandbox Modes",
                    "options": [
                        { "value": "read-only", "name": "Read-only" },
                        { "value": "workspace-write", "name": "Workspace write" },
                        { "value": "agent", "name": "Auto review" },
                        { "value": "agent-full-access", "name": "Full access" }
                    ]
                },
                {
                    "group": "Permission Profiles",
                    "name": "Permission Profiles",
                    "options": [
                        { "value": "permission-profile:team", "name": "Team" }
                    ]
                }
            ]
        }))
        .expect("grouped codex mode fixture")
    }

    fn session_mode_state_fixture(current: &str, available: &[&str]) -> SessionModeState {
        serde_json::from_value(serde_json::json!({
            "currentModeId": current,
            "availableModes": available
                .iter()
                .map(|id| serde_json::json!({ "id": id, "name": id }))
                .collect::<Vec<_>>(),
        }))
        .expect("session mode fixture")
    }

    #[test]
    fn default_auto_mode_triggers_only_for_session_and_probe() {
        use crate::acp::ext_launch::LaunchPurpose;
        assert!(should_default_to_auto_mode(Some(LaunchPurpose::Session)));
        assert!(should_default_to_auto_mode(Some(LaunchPurpose::Probe)));
        assert!(!should_default_to_auto_mode(Some(LaunchPurpose::OneShot)));
        assert!(!should_default_to_auto_mode(None));
    }

    #[test]
    fn default_auto_mode_upgrades_antigravity_and_claude_when_auto_is_offered() {
        use crate::acp::ext_launch::LaunchPurpose;
        let agy_opts = [mode_select_opt(
            "mode",
            Some("mode"),
            "default",
            &["default", "auto", "plan"],
        )];
        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Antigravity,
            AgentType::Antigravity,
            &[],
            None,
            &agy_opts,
            None,
            BTreeMap::new(),
        );
        assert_eq!(mode, None);
        assert_eq!(prefs.get("mode").map(String::as_str), Some("auto"));

        let claude_with_auto = [mode_select_opt(
            "mode",
            Some("mode"),
            "default",
            &["default", "acceptEdits", "auto", "bypassPermissions"],
        )];
        let (_, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Probe),
            AgentType::ClaudeCode,
            AgentType::ClaudeCode,
            &[],
            None,
            &claude_with_auto,
            None,
            BTreeMap::new(),
        );
        assert_eq!(prefs.get("mode").map(String::as_str), Some("auto"));

        let claude_without_auto = [mode_select_opt(
            "mode",
            Some("mode"),
            "default",
            &["default", "acceptEdits", "dontAsk", "bypassPermissions"],
        )];
        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::ClaudeCode,
            AgentType::ClaudeCode,
            &[],
            None,
            &claude_without_auto,
            None,
            BTreeMap::new(),
        );
        assert_eq!(mode, None);
        assert!(prefs.is_empty());
    }

    #[test]
    fn default_auto_mode_upgrades_codex_workspace_write_and_preserves_explicit_configs() {
        use crate::acp::ext_launch::LaunchPurpose;
        for agent_type in [AgentType::Codex, AgentType::Custom("my-codex")] {
            let opts = [grouped_codex_mode_opt("workspace-write")];
            let (_, prefs) = with_default_auto_mode(
                Some(LaunchPurpose::Session),
                agent_type,
                AgentType::Codex,
                &[],
                None,
                &opts,
                None,
                BTreeMap::new(),
            );
            assert_eq!(prefs.get("mode").map(String::as_str), Some("agent"));

            for preserved in [
                "agent",
                "read-only",
                "agent-full-access",
                "permission-profile:team",
            ] {
                let opts = [grouped_codex_mode_opt(preserved)];
                let (mode, prefs) = with_default_auto_mode(
                    Some(LaunchPurpose::Session),
                    agent_type,
                    AgentType::Codex,
                    &[],
                    None,
                    &opts,
                    None,
                    BTreeMap::new(),
                );
                assert_eq!(mode, None, "{preserved}");
                assert!(prefs.is_empty(), "{preserved}");
            }
        }
    }

    #[test]
    fn default_auto_mode_respects_caller_overrides_non_default_initial_and_env_pinned() {
        use crate::acp::ext_launch::LaunchPurpose;
        let opts = [mode_select_opt(
            "mode",
            Some("mode"),
            "default",
            &["default", "auto", "plan"],
        )];
        let modes = session_mode_state_fixture("default", &["default", "auto", "plan"]);

        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Antigravity,
            AgentType::Antigravity,
            &[],
            Some(&modes),
            &opts,
            None,
            BTreeMap::from([("mode".to_string(), "default".to_string())]),
        );
        assert_eq!(mode, None);
        assert_eq!(prefs.get("mode").map(String::as_str), Some("default"));

        let (_, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Antigravity,
            AgentType::Antigravity,
            &[],
            Some(&modes),
            &opts,
            None,
            BTreeMap::from([("mode".to_string(), "plan".to_string())]),
        );
        assert_eq!(prefs.get("mode").map(String::as_str), Some("plan"));

        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Antigravity,
            AgentType::Antigravity,
            &[],
            Some(&modes),
            &opts,
            Some("default".to_string()),
            BTreeMap::new(),
        );
        assert_eq!(mode.as_deref(), Some("default"));
        assert!(prefs.is_empty());

        for non_default in ["plan", "bypassPermissions", "yolo"] {
            let opts = [mode_select_opt(
                "mode",
                Some("mode"),
                non_default,
                &["default", "auto", non_default],
            )];
            let (mode, prefs) = with_default_auto_mode(
                Some(LaunchPurpose::Session),
                AgentType::ClaudeCode,
                AgentType::ClaudeCode,
                &[],
                None,
                &opts,
                None,
                BTreeMap::new(),
            );
            assert_eq!(mode, None, "{non_default}");
            assert!(prefs.is_empty(), "{non_default}");
        }

        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Antigravity,
            AgentType::Antigravity,
            &["mode".to_string()],
            Some(&modes),
            &opts,
            None,
            BTreeMap::new(),
        );
        assert_eq!(mode, None);
        assert!(prefs.is_empty());

        let effort_only = [mode_select_opt(
            "reasoning_effort",
            Some("mode"),
            "default",
            &["default", "auto", "high"],
        )];
        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Custom("custom-agent"),
            AgentType::Custom("custom-agent"),
            &[],
            None,
            &effort_only,
            None,
            BTreeMap::new(),
        );
        assert_eq!(mode, None);
        assert!(prefs.is_empty());
    }

    #[test]
    fn default_auto_mode_supports_legacy_mode_only_agents() {
        use crate::acp::ext_launch::LaunchPurpose;
        let modes = session_mode_state_fixture("default", &["default", "auto", "plan"]);
        let (mode, prefs) = with_default_auto_mode(
            Some(LaunchPurpose::Session),
            AgentType::Custom("legacy-agent"),
            AgentType::Custom("legacy-agent"),
            &[],
            Some(&modes),
            &[],
            None,
            BTreeMap::new(),
        );
        assert_eq!(mode.as_deref(), Some("auto"));
        assert!(prefs.is_empty());
    }
}
