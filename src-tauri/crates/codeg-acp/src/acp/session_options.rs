//! Unified strict validation and projection helpers for per-call session
//! option overrides (`model`, `effort`, `mode`, `config_options`) and the
//! read-only `get_agent_options` MCP tool.
//!
//! Pure helpers here operate on `AgentOptionsSnapshot` /
//! `SessionConfigOptionInfo` / `SessionModeStateInfo` so every rule — Kiro's
//! boolean `thinking` vs select `reasoning_effort`, Goose's pre-model scope
//! options, 3-pass value matching, pinned-option guards, and compact error
//! summaries — is unit-testable without spawning an agent process.

use std::collections::BTreeMap;

pub use codeg_protocol::acp::session_options::*;

use crate::acp::delegation::types::AgentDelegationDefaults;
use crate::acp::types::{
    AgentOptionsSnapshot, SessionConfigKindInfo, SessionConfigOptionInfo, SessionModeStateInfo,
};
use crate::models::AgentType;

/// Maximum length of the available-options summary embedded in error messages
/// so a strict-validation refusal stays compact in LLM context.
const AVAILABLE_SUMMARY_MAX_CHARS: usize = 3_500;

/// Structured error returned when pre-prompt option validation or application
/// fails. `code` is wire-stable for both MCP reports and `send_session_message`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionOptionError {
    pub code: &'static str,
    pub message: String,
}

impl SessionOptionError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_options",
            message: message.into(),
        }
    }

    pub fn pinned(message: impl Into<String>) -> Self {
        Self {
            code: "option_pinned",
            message: message.into(),
        }
    }

    pub fn exited(message: impl Into<String>) -> Self {
        Self {
            code: "agent_exited",
            message: message.into(),
        }
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self {
            code: "selectors_timeout",
            message: message.into(),
        }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            code: "selection_failed",
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SessionOptionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SessionOptionError {}

/// Remove baseline launch preferences that explicit per-call `overrides` will
/// replace strictly after `selectors_ready`.
///
/// Leaving the overridden preference in `preferred_config_values` /
/// `preferred_mode_id` would waste a startup RPC switching to the default only
/// to switch away seconds later — and could fail if the baseline value was
/// withdrawn while the caller passed a valid new one.
pub fn strip_overridden_prefs(
    mode_id: &mut Option<String>,
    config_values: &mut BTreeMap<String, String>,
    overrides: &SessionOptionOverrides,
) {
    if overrides.mode.is_some() {
        *mode_id = None;
        config_values.remove("mode");
    }
    if overrides.model.is_some() {
        config_values.remove("model");
    }
    if overrides.effort.is_some() {
        config_values.remove("thought_level");
        config_values.remove("reasoning_effort");
        config_values.remove("effort");
    }
    for key in overrides.config_options.keys() {
        config_values.remove(key);
        if key == "mode" {
            *mode_id = None;
        }
    }
}

/// The agent's model selector: exact `id == "model"` wins over
/// `category == "model"` (matches `agent-options-editor.tsx` & `connection.rs`).
pub fn find_model_option(options: &[SessionConfigOptionInfo]) -> Option<&SessionConfigOptionInfo> {
    options
        .iter()
        .find(|o| o.id == "model")
        .or_else(|| options.iter().find(|o| o.category.as_deref() == Some("model")))
}

/// The agent's reasoning-effort / thought-level selector.
///
/// Kiro emits `thinking` (a `Select` with `on`/`off`/`default`) BEFORE
/// `reasoning_effort`, both with `category == Some("thought_level")`. Prefer
/// recognized effort IDs over category matching, and prefer `Select` options
/// over `Boolean` options, so `effort: "high"` never hits the thinking toggle.
pub fn find_effort_option(
    options: &[SessionConfigOptionInfo],
) -> Option<&SessionConfigOptionInfo> {
    let is_select = |o: &&SessionConfigOptionInfo| matches!(o.kind, SessionConfigKindInfo::Select(_));
    let is_effort_id = |id: &str| matches!(id, "thought_level" | "reasoning_effort" | "effort");

    options
        .iter()
        .filter(is_select)
        .find(|o| is_effort_id(&o.id))
        .or_else(|| {
            options
                .iter()
                .filter(is_select)
                .find(|o| o.category.as_deref() == Some("thought_level"))
        })
        .or_else(|| {
            options
                .iter()
                .find(|o| o.category.as_deref() == Some("thought_level"))
        })
}

/// The agent's session-mode config option (`Select` with `id == "mode"` or
/// `category == "mode"`). Grok publishes `reasoning_effort` under
/// `category == "mode"`, so skip effort-id options when matching by category.
pub fn find_mode_option(options: &[SessionConfigOptionInfo]) -> Option<&SessionConfigOptionInfo> {
    options
        .iter()
        .filter(|o| matches!(o.kind, SessionConfigKindInfo::Select(_)))
        .find(|o| o.id == "mode")
        .or_else(|| {
            options
                .iter()
                .filter(|o| matches!(o.kind, SessionConfigKindInfo::Select(_)))
                .find(|o| {
                    o.category.as_deref() == Some("mode")
                        && !matches!(o.id.as_str(), "reasoning_effort" | "effort" | "thought_level")
                })
        })
}

/// Return flattened deduplicated `(value, name)` pairs for a config option.
pub fn option_choices(option: &SessionConfigOptionInfo) -> Vec<(String, String)> {
    match &option.kind {
        SessionConfigKindInfo::Select(select) => {
            let mut out: Vec<(String, String)> = Vec::new();
            for opt in select
                .options
                .iter()
                .chain(select.groups.iter().flat_map(|g| g.options.iter()))
            {
                if !out.iter().any(|(v, _)| v == &opt.value) {
                    out.push((opt.value.clone(), opt.name.clone()));
                }
            }
            out
        }
        SessionConfigKindInfo::Boolean(_) => {
            vec![
                ("true".to_string(), "On".to_string()),
                ("false".to_string(), "Off".to_string()),
            ]
        }
    }
}

/// Current wire value string for a config option.
pub fn current_option_value(option: &SessionConfigOptionInfo) -> String {
    match &option.kind {
        SessionConfigKindInfo::Select(select) => select.current_value.clone(),
        SessionConfigKindInfo::Boolean(toggle) => toggle.current_value.to_string(),
    }
}

/// IDs of options listed ahead of the model selector that scope its offered
/// values (e.g. Goose's `provider`).
pub fn model_scope_option_ids(options: &[SessionConfigOptionInfo]) -> Vec<String> {
    let Some(model_at) = options
        .iter()
        .position(|o| o.id == "model" || o.category.as_deref() == Some("model"))
    else {
        return Vec::new();
    };
    options[..model_at]
        .iter()
        .filter(|o| crate::acp::connection::option_info_scopes_model_list(o))
        .map(|o| o.id.clone())
        .collect()
}

fn format_choices(choices: &[(String, String)]) -> String {
    choices
        .iter()
        .map(|(v, name)| {
            if name.is_empty() || name.eq_ignore_ascii_case(v) {
                v.clone()
            } else {
                format!("{v} ({name})")
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn match_choices(choices: &[(String, String)], wanted: &str, label: &str) -> Result<String, String> {
    let trimmed = wanted.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} value cannot be empty"));
    }
    // Pass 1: exact value match.
    if let Some((value, _)) = choices.iter().find(|(v, _)| v == trimmed) {
        return Ok(value.clone());
    }
    // Pass 2: unique case-insensitive value match.
    let ci_values: Vec<&(String, String)> = choices
        .iter()
        .filter(|(v, _)| v.eq_ignore_ascii_case(trimmed))
        .collect();
    if ci_values.len() == 1 {
        return Ok(ci_values[0].0.clone());
    }
    if ci_values.len() > 1 {
        return Err(format!(
            "{label} {trimmed:?} is ambiguous; matches: {}",
            ci_values
                .iter()
                .map(|(v, _)| v.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    // Pass 3: unique case-insensitive display-name match.
    let ci_names: Vec<&(String, String)> = choices
        .iter()
        .filter(|(_, n)| !n.is_empty() && n.eq_ignore_ascii_case(trimmed))
        .collect();
    if ci_names.len() == 1 {
        return Ok(ci_names[0].0.clone());
    }
    if ci_names.len() > 1 {
        return Err(format!(
            "{label} {trimmed:?} matches multiple options: {}",
            ci_names
                .iter()
                .map(|(v, n)| format!("{v} ({n})"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    Err(format!(
        "{label} {trimmed:?} is not supported; available: {}",
        format_choices(choices)
    ))
}

/// Match a caller-supplied value against a config option using 3-pass matching
/// (exact value → unique case-insensitive value → unique case-insensitive name).
pub fn resolve_option_value(option: &SessionConfigOptionInfo, wanted: &str) -> Result<String, String> {
    match &option.kind {
        SessionConfigKindInfo::Boolean(_) => {
            if wanted.eq_ignore_ascii_case("true") {
                Ok("true".to_string())
            } else if wanted.eq_ignore_ascii_case("false") {
                Ok("false".to_string())
            } else {
                Err(format!(
                    "option '{}' ({}) expects true or false, got {wanted:?}",
                    option.id, option.name
                ))
            }
        }
        SessionConfigKindInfo::Select(_) => {
            let choices = option_choices(option);
            if choices.is_empty() {
                return Err(format!(
                    "option '{}' ({}) currently advertises no selectable values",
                    option.id, option.name
                ));
            }
            match_choices(&choices, wanted, &format!("option '{}'", option.id))
        }
    }
}

/// Match a caller-supplied mode against `SessionModeStateInfo` using 3-pass
/// matching.
pub fn resolve_mode_value(modes: &SessionModeStateInfo, wanted: &str) -> Result<String, String> {
    if modes.available_modes.is_empty() {
        return Err("this agent currently advertises no modes".to_string());
    }
    let choices: Vec<(String, String)> = modes
        .available_modes
        .iter()
        .map(|m| (m.id.clone(), m.name.clone()))
        .collect();
    match_choices(&choices, wanted, "mode")
}

/// Convert a single option into its canonical `AgentOptionDescriptor`.
fn option_descriptor(option: &SessionConfigOptionInfo) -> AgentOptionDescriptor {
    let kind = match &option.kind {
        SessionConfigKindInfo::Select(_) => "select",
        SessionConfigKindInfo::Boolean(_) => "boolean",
    };
    AgentOptionDescriptor {
        id: option.id.clone(),
        name: option.name.clone(),
        kind: kind.to_string(),
        category: option.category.clone(),
        current: current_option_value(option),
        options: option_choices(option)
            .into_iter()
            .map(|(value, name)| AgentOptionChoice { value, name })
            .collect(),
    }
}

fn mode_state_descriptor(modes: &SessionModeStateInfo) -> AgentOptionDescriptor {
    AgentOptionDescriptor {
        id: "mode".to_string(),
        name: "Mode".to_string(),
        kind: "mode".to_string(),
        category: Some("mode".to_string()),
        current: modes.current_mode_id.clone(),
        options: modes
            .available_modes
            .iter()
            .map(|m| AgentOptionChoice {
                value: m.id.clone(),
                name: m.name.clone(),
            })
            .collect(),
    }
}

/// Filter out options pinned by the launch environment (same rule as
/// `connection.rs::visible_config_options`).
pub fn visible_option_infos(
    pinned: &[String],
    options: &[SessionConfigOptionInfo],
) -> Vec<SessionConfigOptionInfo> {
    if pinned.is_empty() {
        return options.to_vec();
    }
    options
        .iter()
        .filter(|o| !pinned.iter().any(|p| p == &o.id))
        .cloned()
        .collect()
}

/// Project an `AgentOptionsSnapshot` into the structured `AgentOptionsOutcome`
/// returned by `get_agent_options`.
pub fn project_agent_options_outcome(
    agent_type: AgentType,
    snapshot: &AgentOptionsSnapshot,
    defaults: Option<AgentDelegationDefaults>,
    source: AgentOptionsSource,
    cached: bool,
    note: Option<String>,
) -> AgentOptionsOutcome {
    let model_opt = find_model_option(&snapshot.config_options);
    let effort_opt = find_effort_option(&snapshot.config_options);
    let mode_opt = find_mode_option(&snapshot.config_options);

    let model_id = model_opt.map(|o| o.id.as_str());
    let effort_id = effort_opt.map(|o| o.id.as_str());
    let mode_id = mode_opt.map(|o| o.id.as_str());

    let mode = mode_opt
        .map(option_descriptor)
        .or_else(|| {
            snapshot
                .modes
                .as_ref()
                .filter(|m| !m.available_modes.is_empty())
                .map(mode_state_descriptor)
        });

    let other_options = snapshot
        .config_options
        .iter()
        .filter(|o| {
            Some(o.id.as_str()) != model_id
                && Some(o.id.as_str()) != effort_id
                && Some(o.id.as_str()) != mode_id
        })
        .filter(|o| match &o.kind {
            SessionConfigKindInfo::Boolean(_) => true,
            SessionConfigKindInfo::Select(_) => !option_choices(o).is_empty(),
        })
        .map(option_descriptor)
        .collect();

    AgentOptionsOutcome {
        ok: true,
        agent_type: agent_type.as_wire().to_string(),
        source: Some(source),
        cached,
        model: model_opt.map(option_descriptor),
        effort: effort_opt.map(option_descriptor),
        mode,
        other_options,
        defaults: defaults.filter(|d| !d.is_empty()),
        note,
        error_code: None,
    }
}

/// Format a concise summary of what an agent currently advertises, embedded in
/// strict-validation errors so the parent LLM can self-correct and retry.
pub fn format_available_options_summary(
    agent_type: AgentType,
    modes: Option<&SessionModeStateInfo>,
    options: &[SessionConfigOptionInfo],
) -> String {
    let mut lines = vec![format!("Available options for {}:", agent_type.as_wire())];
    let model_opt = find_model_option(options);
    let effort_opt = find_effort_option(options);
    let mode_opt = find_mode_option(options);

    let push_desc = |lines: &mut Vec<String>, label: &str, desc: AgentOptionDescriptor| {
        let vals = desc
            .options
            .iter()
            .map(|c| {
                if c.name.is_empty() || c.name.eq_ignore_ascii_case(&c.value) {
                    c.value.clone()
                } else {
                    format!("{} ({})", c.value, c.name)
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!(
            "  {label} [id={}, current={}]: {vals}",
            desc.id, desc.current
        ));
    };

    if let Some(o) = model_opt {
        push_desc(&mut lines, "model", option_descriptor(o));
    } else {
        lines.push("  model: (none)".to_string());
    }
    if let Some(o) = effort_opt {
        push_desc(&mut lines, "effort", option_descriptor(o));
    } else {
        lines.push("  effort: (none)".to_string());
    }
    if let Some(o) = mode_opt {
        push_desc(&mut lines, "mode", option_descriptor(o));
    } else if let Some(m) = modes.filter(|m| !m.available_modes.is_empty()) {
        push_desc(&mut lines, "mode", mode_state_descriptor(m));
    } else {
        lines.push("  mode: (none)".to_string());
    }
    for o in options {
        if model_opt.is_some_and(|m| m.id == o.id)
            || effort_opt.is_some_and(|e| e.id == o.id)
            || mode_opt.is_some_and(|m| m.id == o.id)
        {
            continue;
        }
        let desc = option_descriptor(o);
        if desc.options.is_empty() {
            continue;
        }
        push_desc(&mut lines, &format!("config_options.{}", o.id), desc);
    }

    let joined = lines.join("\n");
    if joined.chars().count() <= AVAILABLE_SUMMARY_MAX_CHARS {
        return joined;
    }
    let mut out: String = joined.chars().take(AVAILABLE_SUMMARY_MAX_CHARS).collect();
    out.push_str("\n  ... (truncated; call get_agent_options for full list)");
    out
}

/// Capture settled `AppliedSessionOptions` from the connection's live state.
pub fn snapshot_applied_options(
    modes: Option<&SessionModeStateInfo>,
    options: &[SessionConfigOptionInfo],
    unconfirmed: Vec<String>,
) -> AppliedSessionOptions {
    let model = find_model_option(options).map(current_option_value);
    let effort = find_effort_option(options).map(current_option_value);
    let mode = modes
        .map(|m| m.current_mode_id.clone())
        .or_else(|| find_mode_option(options).map(current_option_value));
    let config_values: BTreeMap<String, String> = options
        .iter()
        .map(|o| (o.id.clone(), current_option_value(o)))
        .collect();
    AppliedSessionOptions {
        model,
        effort,
        mode,
        config_values,
        unconfirmed,
    }
}

/// Verify that a `SetMode` / `SetConfigOption` answer matched `requested`.
/// Returns `Ok(true)` when the agent accepted without confirming (`Accepted`),
/// `Ok(false)` when it confirmed the exact requested value, or `Err(...)` on
/// rewrite / refusal / non-execution.
pub fn expect_landed(
    label: &str,
    requested: &str,
    outcome: &crate::acp::connection::SetterOutcome,
    available_summary: &str,
) -> Result<bool, SessionOptionError> {
    use crate::acp::connection::SetterOutcome;
    match outcome {
        SetterOutcome::Confirmed { current } if current == requested => Ok(false),
        SetterOutcome::Confirmed { current } => Err(SessionOptionError::invalid(format!(
            "{label}: requested {requested:?}, but the agent settled on {current:?}.\n{available_summary}"
        ))),
        SetterOutcome::Accepted => Ok(true),
        // A per-call override cannot wait for a later turn like a UI pick.
        // Reject this send so the caller can restore any earlier changes.
        SetterOutcome::NotExecuted | SetterOutcome::TurnRuns => Err(SessionOptionError::failed(format!(
            "{label}: nothing was sent to the agent, so {requested:?} is not in effect.\n{available_summary}"
        ))),
        SetterOutcome::Refused { message } => Err(SessionOptionError::invalid(format!(
            "{label}: refused ({message}).\n{available_summary}"
        ))),
    }
}

/// Extract the effective model override from top-level `overrides.model` or a
/// model-selector entry inside `overrides.config_options` (`model_opt.id` or
/// literal `"model"`). Rejects conflicting values when both specify the model
/// under different values, and returns `(matched_config_key, value)` so the
/// caller marks that `config_options` entry handled during the model phase.
pub fn extract_model_override(
    options: &[SessionConfigOptionInfo],
    overrides: &SessionOptionOverrides,
) -> Result<Option<(Option<String>, String)>, String> {
    let model_opt_id = find_model_option(options).map(|o| o.id.as_str());
    let cfg_entry = model_opt_id
        .and_then(|id| overrides.config_options.get(id).map(|v| (id.to_string(), v.as_str())))
        .or_else(|| {
            overrides
                .config_options
                .get("model")
                .map(|v| ("model".to_string(), v.as_str()))
        });
    match (overrides.model.as_deref(), cfg_entry) {
        (Some(top), Some((cfg_key, cfg_val))) => {
            if !top.eq_ignore_ascii_case(cfg_val) {
                Err(format!(
                    "conflicting model overrides: `model`={top:?} vs `config_options.{cfg_key}`={cfg_val:?}"
                ))
            } else {
                Ok(Some((Some(cfg_key), top.to_string())))
            }
        }
        (Some(top), None) => Ok(Some((None, top.to_string()))),
        (None, Some((cfg_key, cfg_val))) => Ok(Some((Some(cfg_key), cfg_val.to_string()))),
        (None, None) => Ok(None),
    }
}

/// Resolve a canonical top-level override (`effort` / `mode`) against its
/// target config option and reject any duplicate `config_options.<opt.id>`
/// entry whose value is unsupported or resolves to a different wire value.
pub fn resolve_override_with_config_duplicate(
    option: &SessionConfigOptionInfo,
    field: &str,
    wanted: &str,
    config_options: &BTreeMap<String, String>,
) -> Result<String, String> {
    let resolved = resolve_option_value(option, wanted)?;
    if let Some(cfg_val) = config_options.get(&option.id) {
        let cfg_resolved = resolve_option_value(option, cfg_val).map_err(|msg| {
            format!(
                "conflicting {field} overrides (`config_options.{}` invalid): {msg}",
                option.id
            )
        })?;
        if cfg_resolved != resolved {
            return Err(format!(
                "conflicting {field} overrides: `{field}`={wanted:?} (resolved {resolved:?}) vs `config_options.{}`={cfg_val:?} (resolved {cfg_resolved:?})",
                option.id
            ));
        }
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::connection::SetterOutcome;
    use crate::acp::types::{
        SessionConfigBooleanInfo, SessionConfigSelectGroupInfo, SessionConfigSelectInfo,
        SessionConfigSelectOptionInfo, SessionModeInfo,
    };

    fn select_opt(
        id: &str,
        name: &str,
        category: Option<&str>,
        current: &str,
        values: &[(&str, &str)],
    ) -> SessionConfigOptionInfo {
        SessionConfigOptionInfo {
            id: id.into(),
            name: name.into(),
            description: None,
            category: category.map(str::to_string),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.into(),
                options: values
                    .iter()
                    .map(|(v, n)| SessionConfigSelectOptionInfo {
                        value: (*v).into(),
                        name: (*n).into(),
                        description: None,
                        reasoning_efforts: None,
                    })
                    .collect(),
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    fn bool_opt(
        id: &str,
        name: &str,
        category: Option<&str>,
        current: bool,
    ) -> SessionConfigOptionInfo {
        SessionConfigOptionInfo {
            id: id.into(),
            name: name.into(),
            description: None,
            category: category.map(str::to_string),
            kind: SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo {
                current_value: current,
            }),
            recommended_value: None,
        }
    }

    #[test]
    fn find_effort_option_prefers_select_over_kiro_boolean_thinking() {
        let options = vec![
            bool_opt("thinking", "Thinking", Some("thought_level"), true),
            select_opt(
                "reasoning_effort",
                "Reasoning Effort",
                Some("thought_level"),
                "medium",
                &[("low", "Low"), ("medium", "Medium"), ("high", "High")],
            ),
        ];
        assert_eq!(find_effort_option(&options).unwrap().id, "reasoning_effort");
    }

    #[test]
    fn find_effort_option_prefers_effort_id_over_kiro_select_thinking() {
        let options = vec![
            select_opt(
                "thinking",
                "Thinking",
                Some("thought_level"),
                "on",
                &[("default", "default"), ("on", "on"), ("off", "off")],
            ),
            select_opt(
                "reasoning_effort",
                "Reasoning Effort",
                Some("thought_level"),
                "medium",
                &[("low", "Low"), ("medium", "Medium"), ("high", "High")],
            ),
        ];
        assert_eq!(find_effort_option(&options).unwrap().id, "reasoning_effort");
    }

    #[test]
    fn find_mode_option_skips_grok_effort_with_mode_category() {
        let options = vec![select_opt(
            "reasoning_effort",
            "Effort",
            Some("mode"),
            "medium",
            &[("low", "Low"), ("high", "High")],
        )];
        assert!(find_mode_option(&options).is_none());
    }

    #[test]
    fn resolve_option_value_matches_exact_ci_value_and_unique_name() {
        let opt = SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: Some("model".into()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: "gpt-5.4".into(),
                options: Vec::new(),
                groups: vec![SessionConfigSelectGroupInfo {
                    group: "openai".into(),
                    name: "OpenAI".into(),
                    options: vec![
                        SessionConfigSelectOptionInfo {
                            value: "gpt-5.4".into(),
                            name: "GPT 5.4".into(),
                            description: None,
                            reasoning_efforts: None,
                        },
                        SessionConfigSelectOptionInfo {
                            value: "o3".into(),
                            name: "OpenAI o3".into(),
                            description: None,
                            reasoning_efforts: None,
                        },
                    ],
                }],
            }),
            recommended_value: None,
        };
        assert_eq!(resolve_option_value(&opt, "gpt-5.4").unwrap(), "gpt-5.4");
        assert_eq!(resolve_option_value(&opt, "GPT-5.4").unwrap(), "gpt-5.4");
        assert_eq!(resolve_option_value(&opt, "openai o3").unwrap(), "o3");
        let err = resolve_option_value(&opt, "missing").unwrap_err();
        assert!(err.contains("gpt-5.4"));
        assert!(err.contains("o3"));
    }

    #[test]
    fn strip_overridden_prefs_clears_matching_keys_only() {
        let mut mode_id = Some("default".to_string());
        let mut cfg = BTreeMap::new();
        cfg.insert("model".into(), "sonnet".into());
        cfg.insert("reasoning_effort".into(), "low".into());
        cfg.insert("fast".into(), "true".into());
        cfg.insert("mode".into(), "ask".into());

        let overrides = SessionOptionOverrides {
            model: Some("opus".into()),
            effort: Some("high".into()),
            mode: Some("plan".into()),
            config_options: BTreeMap::new(),
        };
        strip_overridden_prefs(&mut mode_id, &mut cfg, &overrides);
        assert!(mode_id.is_none());
        assert!(!cfg.contains_key("model"));
        assert!(!cfg.contains_key("reasoning_effort"));
        assert!(!cfg.contains_key("mode"));
        assert_eq!(cfg.get("fast").map(String::as_str), Some("true"));
    }

    #[test]
    fn project_agent_options_outcome_separates_canonical_and_other_options() {
        let snap = AgentOptionsSnapshot {
            modes: Some(SessionModeStateInfo {
                current_mode_id: "default".into(),
                available_modes: vec![
                    SessionModeInfo {
                        id: "default".into(),
                        name: "Default".into(),
                        description: None,
                    },
                    SessionModeInfo {
                        id: "plan".into(),
                        name: "Plan".into(),
                        description: None,
                    },
                ],
            }),
            config_options: vec![
                select_opt(
                    "provider",
                    "Provider",
                    None,
                    "openai",
                    &[("openai", "OpenAI")],
                ),
                select_opt(
                    "model",
                    "Model",
                    Some("model"),
                    "gpt-5.4",
                    &[("gpt-5.4", "GPT 5.4")],
                ),
                select_opt(
                    "reasoning_effort",
                    "Reasoning Effort",
                    Some("thought_level"),
                    "medium",
                    &[("low", "Low"), ("medium", "Medium"), ("high", "High")],
                ),
                bool_opt("fast", "Fast", None, false),
            ],
            available_commands: Vec::new(),
            prompt_capabilities: None,
            unapplied_config_ids: Vec::new(),
        };
        assert_eq!(
            model_scope_option_ids(&snap.config_options),
            vec!["provider".to_string()]
        );
        let out = project_agent_options_outcome(
            AgentType::Codex,
            &snap,
            None,
            AgentOptionsSource::Cache,
            true,
            None,
        );
        assert!(out.ok);
        assert_eq!(out.model.as_ref().unwrap().id, "model");
        assert_eq!(out.effort.as_ref().unwrap().id, "reasoning_effort");
        assert_eq!(out.mode.as_ref().unwrap().kind, "mode");
        let other_ids: Vec<&str> = out.other_options.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(other_ids, vec!["provider", "fast"]);
    }

    #[test]
    fn expect_landed_checks_confirmed_accepted_and_refused() {
        assert_eq!(
            expect_landed(
                "model",
                "opus",
                &SetterOutcome::Confirmed {
                    current: "opus".into()
                },
                "avail"
            ),
            Ok(false)
        );
        assert_eq!(
            expect_landed("model", "opus", &SetterOutcome::Accepted, "avail"),
            Ok(true)
        );
        assert_eq!(
            expect_landed(
                "model",
                "opus",
                &SetterOutcome::Confirmed {
                    current: "sonnet".into()
                },
                "avail"
            )
            .unwrap_err()
            .code,
            "invalid_options"
        );
        for outcome in [SetterOutcome::NotExecuted, SetterOutcome::TurnRuns] {
            assert_eq!(
                expect_landed("model", "opus", &outcome, "avail")
                    .unwrap_err()
                    .code,
                "selection_failed"
            );
        }
        assert_eq!(
            expect_landed(
                "model",
                "opus",
                &SetterOutcome::Refused {
                    message: "nope".into()
                },
                "avail"
            )
            .unwrap_err()
            .code,
            "invalid_options"
        );
    }

    #[test]
    fn extract_model_override_normalizes_config_options_and_rejects_conflicts() {
        let opts = vec![select_opt(
            "model_id",
            "Model",
            Some("model"),
            "m1",
            &[("m1", "M1"), ("m2", "M2")],
        )];

        let mut cfg_only = SessionOptionOverrides::default();
        cfg_only.config_options.insert("model_id".into(), "m2".into());
        assert_eq!(
            extract_model_override(&opts, &cfg_only).unwrap(),
            Some((Some("model_id".into()), "m2".into()))
        );

        let mut literal_model = SessionOptionOverrides::default();
        literal_model.config_options.insert("model".into(), "m2".into());
        assert_eq!(
            extract_model_override(&opts, &literal_model).unwrap(),
            Some((Some("model".into()), "m2".into()))
        );

        let mut same = SessionOptionOverrides {
            model: Some("m2".into()),
            ..Default::default()
        };
        same.config_options.insert("model_id".into(), "M2".into());
        assert_eq!(
            extract_model_override(&opts, &same).unwrap(),
            Some((Some("model_id".into()), "m2".into()))
        );

        let mut conflict = SessionOptionOverrides {
            model: Some("m1".into()),
            ..Default::default()
        };
        conflict.config_options.insert("model_id".into(), "m2".into());
        assert!(extract_model_override(&opts, &conflict).is_err());
    }

    #[test]
    fn resolve_override_with_config_duplicate_validates_and_rejects_conflicts() {
        let effort = select_opt(
            "reasoning_effort",
            "Reasoning Effort",
            Some("thought_level"),
            "low",
            &[("low", "Low"), ("high", "High")],
        );

        let agreeing = BTreeMap::from([("reasoning_effort".to_string(), "High".to_string())]);
        assert_eq!(
            resolve_override_with_config_duplicate(&effort, "effort", "high", &agreeing).unwrap(),
            "high"
        );

        let conflicting = BTreeMap::from([("reasoning_effort".to_string(), "low".to_string())]);
        let err = resolve_override_with_config_duplicate(&effort, "effort", "high", &conflicting)
            .unwrap_err();
        assert!(
            err.contains("conflicting effort overrides"),
            "unexpected error: {err}"
        );

        let invalid_dup = BTreeMap::from([("reasoning_effort".to_string(), "bogus".to_string())]);
        let err = resolve_override_with_config_duplicate(&effort, "effort", "high", &invalid_dup)
            .unwrap_err();
        assert!(
            err.contains("conflicting effort overrides"),
            "unexpected error: {err}"
        );
    }
}
