//! Shared wire types and argument parsing for per-call session options
//! (`model`, `effort`, `mode`, `config_options`) and the read-only
//! `get_agent_options` MCP tool.
//!
//! Lives in `codeg-protocol` (pure serde, zero runtime dependencies) so both
//! the `codeg-mcp` companion and the host crates share one parser and wire
//! contract without pulling `codeg-acp` into `codeg-mcp`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::acp::delegation::types::AgentDelegationDefaults;

/// Explicit per-call option overrides passed on `delegate_to_agent`,
/// `resume_delegation`, or `send_session_message`.
///
/// All fields are optional; an empty struct means "inherit defaults / existing
/// session options untouched". When any field is set, the host validates and
/// applies it strictly before sending any prompt.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionOptionOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_options: BTreeMap<String, String>,
}

impl SessionOptionOverrides {
    pub fn is_empty(&self) -> bool {
        self.model.is_none()
            && self.effort.is_none()
            && self.mode.is_none()
            && self.config_options.is_empty()
    }
}

fn parse_optional_non_empty_string(
    args: &serde_json::Value,
    field: &str,
) -> Result<Option<String>, String> {
    match args.get(field) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Err(format!("`{field}` must be a non-empty string"))
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err(format!("`{field}` must be a non-empty string")),
    }
}

fn coerce_config_value(key: &str, value: &serde_json::Value) -> Result<String, String> {
    let raw = match value {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => {
            return Err(format!(
                "`config_options.{key}` must be a non-empty string, boolean, or number"
            ));
        }
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("`config_options.{key}` must be a non-empty string"));
    }
    Ok(trimmed.to_string())
}

/// Parse optional `model`, `effort`, `mode`, and `config_options` arguments
/// from a tool call's JSON `arguments` object.
///
/// Rejects malformed types, empty strings, and conflicting values when a
/// top-level field (`model` / `mode`) disagrees with the corresponding key in
/// `config_options`. When both specify the identical value, the duplicate key
/// is stripped from `config_options` so the canonical field is applied once.
pub fn session_option_overrides_from_args(
    args: &serde_json::Value,
) -> Result<SessionOptionOverrides, String> {
    if args.is_null() {
        return Ok(SessionOptionOverrides::default());
    }
    if !args.is_object() {
        return Ok(SessionOptionOverrides::default());
    }

    let model = parse_optional_non_empty_string(args, "model")?;
    let effort = parse_optional_non_empty_string(args, "effort")?;
    let mode = parse_optional_non_empty_string(args, "mode")?;
    let mut config_options = BTreeMap::new();

    match args.get("config_options") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Object(map)) => {
            for (raw_key, raw_val) in map {
                let key = raw_key.trim();
                if key.is_empty() {
                    return Err("`config_options` keys must be non-empty strings".to_string());
                }
                let val = coerce_config_value(key, raw_val)?;
                if let Some(existing) = config_options.insert(key.to_string(), val.clone()) {
                    if existing != val {
                        return Err(format!(
                            "conflicting values for `config_options.{key}`: {existing:?} vs {val:?}"
                        ));
                    }
                }
            }
        }
        Some(_) => {
            return Err("`config_options` must be an object mapping option id to value".to_string());
        }
    }

    if let Some(m) = model.as_deref() {
        if let Some(dup) = config_options.get("model") {
            if dup != m {
                return Err(format!(
                    "conflicting values for `model` ({m:?}) and `config_options.model` ({dup:?})"
                ));
            }
            config_options.remove("model");
        }
    }
    if let Some(m) = mode.as_deref() {
        if let Some(dup) = config_options.get("mode") {
            if dup != m {
                return Err(format!(
                    "conflicting values for `mode` ({m:?}) and `config_options.mode` ({dup:?})"
                ));
            }
            config_options.remove("mode");
        }
    }

    Ok(SessionOptionOverrides {
        model,
        effort,
        mode,
        config_options,
    })
}

/// Effective options confirmed on a child / target session after overrides
/// were applied.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppliedSessionOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_values: BTreeMap<String, String>,
    /// Option labels the agent accepted without explicitly confirming the new
    /// value in its reply (`SetterOutcome::Accepted`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unconfirmed: Vec<String>,
}

impl AppliedSessionOptions {
    pub fn is_empty(&self) -> bool {
        self.model.is_none()
            && self.effort.is_none()
            && self.mode.is_none()
            && self.config_values.is_empty()
            && self.unconfirmed.is_empty()
    }

    /// Compact single-line summary for MCP text results (e.g.
    /// `"model=gpt-5.4, effort=high, mode=plan"`).
    pub fn summary_line(&self) -> Option<String> {
        let mut parts = Vec::new();
        if let Some(model) = self.model.as_deref() {
            parts.push(format!("model={model}"));
        }
        if let Some(effort) = self.effort.as_deref() {
            parts.push(format!("effort={effort}"));
        }
        if let Some(mode) = self.mode.as_deref() {
            parts.push(format!("mode={mode}"));
        }
        if parts.is_empty() {
            for (k, v) in &self.config_values {
                parts.push(format!("{k}={v}"));
            }
        }
        if parts.is_empty() {
            None
        } else {
            let mut line = parts.join(", ");
            if !self.unconfirmed.is_empty() {
                line.push_str(&format!(" (unconfirmed: {})", self.unconfirmed.join(", ")));
            }
            Some(line)
        }
    }
}

/// One selectable value advertised by an agent option or mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentOptionChoice {
    pub value: String,
    pub name: String,
}

/// Canonical description of one agent option returned by `get_agent_options`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentOptionDescriptor {
    pub id: String,
    pub name: String,
    /// `"select"`, `"boolean"`, or `"mode"`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub current: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<AgentOptionChoice>,
}

/// Where `get_agent_options` obtained the snapshot it returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentOptionsSource {
    Cache,
    LiveSession,
    Probe,
}

/// Outcome returned by the `get_agent_options` MCP tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentOptionsOutcome {
    pub ok: bool,
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<AgentOptionsSource>,
    #[serde(default)]
    pub cached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<AgentOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<AgentOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<AgentOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub other_options: Vec<AgentOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defaults: Option<AgentDelegationDefaults>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

impl AgentOptionsOutcome {
    pub fn refused(
        agent_type: impl Into<String>,
        error_code: impl Into<String>,
        note: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            agent_type: agent_type.into(),
            source: None,
            cached: false,
            model: None,
            effort: None,
            mode: None,
            other_options: Vec::new(),
            defaults: None,
            note: Some(note.into()),
            error_code: Some(error_code.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_overrides_and_coerces_config_values() {
        let parsed = session_option_overrides_from_args(&json!({
            "model": " gpt-5.4 ",
            "effort": "high",
            "mode": "plan",
            "config_options": {
                "fast": true,
                "max_turns": 8,
                "model": "gpt-5.4",
                "mode": "plan",
                "provider": "openai"
            }
        }))
        .unwrap();
        assert_eq!(parsed.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(parsed.effort.as_deref(), Some("high"));
        assert_eq!(parsed.mode.as_deref(), Some("plan"));
        assert_eq!(parsed.config_options.get("fast").map(String::as_str), Some("true"));
        assert_eq!(
            parsed.config_options.get("max_turns").map(String::as_str),
            Some("8")
        );
        assert_eq!(
            parsed.config_options.get("provider").map(String::as_str),
            Some("openai")
        );
        assert!(!parsed.config_options.contains_key("model"));
        assert!(!parsed.config_options.contains_key("mode"));
    }

    #[test]
    fn rejects_empty_invalid_and_conflicting_overrides() {
        for bad in [
            json!({ "model": "  " }),
            json!({ "effort": 3 }),
            json!({ "mode": true }),
            json!({ "config_options": ["a"] }),
            json!({ "config_options": { "": "x" } }),
            json!({ "config_options": { "fast": null } }),
            json!({ "config_options": { "fast": "   " } }),
            json!({ "model": "a", "config_options": { "model": "b" } }),
            json!({ "mode": "plan", "config_options": { "mode": "auto" } }),
        ] {
            assert!(
                session_option_overrides_from_args(&bad).is_err(),
                "expected error for {bad}"
            );
        }
    }

    #[test]
    fn empty_and_null_args_produce_empty_overrides() {
        assert!(session_option_overrides_from_args(&json!({})).unwrap().is_empty());
        assert!(session_option_overrides_from_args(&json!(null)).unwrap().is_empty());
        assert!(
            session_option_overrides_from_args(&json!({ "model": null, "config_options": null }))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn applied_options_summary_and_outcome_round_trip_serde() {
        let applied = AppliedSessionOptions {
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            mode: Some("plan".into()),
            config_values: BTreeMap::new(),
            unconfirmed: vec!["effort".into()],
        };
        assert_eq!(
            applied.summary_line().as_deref(),
            Some("model=gpt-5.4, effort=high, mode=plan (unconfirmed: effort)")
        );
        let outcome = AgentOptionsOutcome::refused("codex", "disabled", "feature off");
        let encoded = serde_json::to_value(&outcome).unwrap();
        let decoded: AgentOptionsOutcome = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, outcome);
    }
}
