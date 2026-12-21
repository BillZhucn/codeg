//! Local Claude Code CLI reuse & update-check helpers.
//!
//! `claude-agent-acp` runs the Claude Code binary bundled in its own
//! `@anthropic-ai/claude-agent-sdk` dependency by default, which can lag behind
//! newly released models by a patch version or two. Setting
//! `CLAUDE_CODE_EXECUTABLE` points the adapter at the user's locally installed
//! `claude` CLI instead (requires Claude Code >= 2.1.327 for stdin MCP and
//! settings delivery).

use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;

use crate::acp::latest_release::is_strictly_newer;
use crate::acp::remote_registry;
use crate::commands::acp::{sanitize_custom_version, NPM_OFFICIAL_REGISTRY};

/// Environment variable read by `@agentclientprotocol/claude-agent-acp` to
/// override its bundled Claude Code CLI binary.
pub const CLAUDE_CODE_EXECUTABLE_VAR: &str = "CLAUDE_CODE_EXECUTABLE";

/// Minimum local Claude Code CLI version supporting stdin MCP servers and
/// settings delivery with `claude-agent-acp` 0.118.0+.
pub const MIN_SUPPORTED_CLAUDE_CLI_VERSION: &str = "2.1.327";

/// Anthropic's native Claude Code release channel pointer (plain text).
pub const CLAUDE_CODE_RELEASES_LATEST_URL: &str =
    "https://downloads.claude.ai/claude-code-releases/latest";

/// Official npm package name for Claude Code CLI fallback update checks and
/// upgrades of npm-managed installs.
pub const CLAUDE_CODE_NPM_PACKAGE: &str = "@anthropic-ai/claude-code";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeLocalCliSource {
    Detected,
    Configured,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeLocalCliConfigOrigin {
    AgentEnv,
    SettingsFile,
    ProcessEnv,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeLocalCliInstallKind {
    Native,
    Npm,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalCliStatus {
    pub detected_path: Option<String>,
    pub configured_path: Option<String>,
    pub config_origin: ClaudeLocalCliConfigOrigin,
    pub effective_path: Option<String>,
    pub source: Option<ClaudeLocalCliSource>,
    pub installed_version: Option<String>,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub min_supported_version: String,
    pub meets_min_version: Option<bool>,
    pub install_kind: Option<ClaudeLocalCliInstallKind>,
}

/// Parse a plain-text version response (e.g. `"2.1.354\n"`). Rejects multi-line
/// HTML/error payloads and non-version strings.
pub fn parse_plain_latest_version(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() || trimmed.contains(['\n', '\r']) {
        return None;
    }
    let sanitized = sanitize_custom_version(trimmed)?;
    let starts_with_digit = sanitized
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_digit());
    if !starts_with_digit || !sanitized.contains('.') {
        return None;
    }
    Some(sanitized)
}

/// Parse npm's `/-/package/<pkg>/dist-tags` JSON and extract the `latest` tag.
pub fn parse_npm_latest_dist_tag(body: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(body).ok()?;
    let latest = parsed.get("latest")?.as_str()?;
    parse_plain_latest_version(latest)
}

/// Compute `(update_available, meets_min_version)` from probed versions.
pub fn evaluate_versions(installed: Option<&str>, latest: Option<&str>) -> (bool, Option<bool>) {
    let update_available = match (installed, latest) {
        (Some(cur), Some(lat)) => is_strictly_newer(lat, cur),
        _ => false,
    };
    let meets_min_version =
        installed.map(|cur| !is_strictly_newer(MIN_SUPPORTED_CLAUDE_CLI_VERSION, cur));
    (update_available, meets_min_version)
}

/// Infer whether `path` is a native installer binary or an npm wrapper/script.
pub fn detect_install_kind(path: &Path) -> ClaudeLocalCliInstallKind {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "cmd" | "ps1" | "js" | "mjs" | "cjs"
        ) {
            return ClaudeLocalCliInstallKind::Npm;
        }
    }
    let in_node_modules = path.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|part| part.eq_ignore_ascii_case("node_modules"))
    });
    if in_node_modules {
        ClaudeLocalCliInstallKind::Npm
    } else {
        ClaudeLocalCliInstallKind::Native
    }
}

/// Infer whether `path` is a native installer binary or an npm wrapper/script,
/// falling back to `std::fs::canonicalize` so Unix global npm symlinks
/// (e.g. `/usr/local/bin/claude -> ../lib/node_modules/.../cli.js`) are also
/// detected as npm-managed.
pub fn detect_install_kind_on_disk(path: &Path) -> ClaudeLocalCliInstallKind {
    let kind = detect_install_kind(path);
    if kind == ClaudeLocalCliInstallKind::Npm {
        return kind;
    }
    match std::fs::canonicalize(path) {
        Ok(resolved) => detect_install_kind(&resolved),
        Err(_) => kind,
    }
}

fn find_non_blank_var_ci(map: &BTreeMap<String, String>, name: &str) -> Option<String> {
    map.iter()
        .find(|(key, value)| key.eq_ignore_ascii_case(name) && !value.trim().is_empty())
        .map(|(_, value)| value.trim().to_string())
}

/// Resolve the active `CLAUDE_CODE_EXECUTABLE` override using the exact
/// precedence of `build_runtime_env_from_setting`: `settings.json`'s `env`
/// overlays `agent_setting.env_json`, and both overlay Codeg's process env.
pub fn resolve_configured_executable(
    agent_env: &BTreeMap<String, String>,
    settings_env: &BTreeMap<String, String>,
    process_env: Option<&str>,
) -> (Option<String>, ClaudeLocalCliConfigOrigin) {
    if let Some(val) = find_non_blank_var_ci(settings_env, CLAUDE_CODE_EXECUTABLE_VAR) {
        return (Some(val), ClaudeLocalCliConfigOrigin::SettingsFile);
    }
    if let Some(val) = find_non_blank_var_ci(agent_env, CLAUDE_CODE_EXECUTABLE_VAR) {
        return (Some(val), ClaudeLocalCliConfigOrigin::AgentEnv);
    }
    if let Some(val) = process_env.map(str::trim).filter(|s| !s.is_empty()) {
        return (Some(val.to_string()), ClaudeLocalCliConfigOrigin::ProcessEnv);
    }
    (None, ClaudeLocalCliConfigOrigin::None)
}

/// Query Anthropic's native release channel for the latest Claude Code version,
/// falling back to npm's official `dist-tags` endpoint. Returns `None` on
/// network or parse failure without failing caller inspection.
pub async fn fetch_latest_claude_cli_version() -> Option<String> {
    let client = match remote_registry::registry_http_client() {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!(
                target: "codeg_lib::acp::claude_local_cli",
                "[claude_local_cli] failed to build HTTP client: {err}"
            );
            return None;
        }
    };

    match client.get(CLAUDE_CODE_RELEASES_LATEST_URL).send().await {
        Ok(response) if response.status().is_success() => {
            if let Ok(text) = response.text().await {
                if let Some(version) = parse_plain_latest_version(&text) {
                    return Some(version);
                }
                tracing::warn!(
                    target: "codeg_lib::acp::claude_local_cli",
                    "[claude_local_cli] unrecognized response from native latest channel"
                );
            }
        }
        Ok(response) => {
            tracing::warn!(
                target: "codeg_lib::acp::claude_local_cli",
                status = %response.status(),
                "[claude_local_cli] native latest channel returned non-success status"
            );
        }
        Err(err) => {
            tracing::warn!(
                target: "codeg_lib::acp::claude_local_cli",
                "[claude_local_cli] failed to query native latest channel: {err}"
            );
        }
    }

    let npm_url = format!(
        "{NPM_OFFICIAL_REGISTRY}/-/package/{}/dist-tags",
        CLAUDE_CODE_NPM_PACKAGE.replace('/', "%2F")
    );
    match client.get(&npm_url).send().await {
        Ok(response) if response.status().is_success() => match response.text().await {
            Ok(text) => {
                let parsed = parse_npm_latest_dist_tag(&text);
                if parsed.is_none() {
                    tracing::warn!(
                        target: "codeg_lib::acp::claude_local_cli",
                        "[claude_local_cli] npm dist-tags had no valid latest version"
                    );
                }
                parsed
            }
            Err(err) => {
                tracing::warn!(
                    target: "codeg_lib::acp::claude_local_cli",
                    "[claude_local_cli] failed to read npm dist-tags body: {err}"
                );
                None
            }
        },
        Ok(response) => {
            tracing::warn!(
                target: "codeg_lib::acp::claude_local_cli",
                status = %response.status(),
                "[claude_local_cli] npm dist-tags returned non-success status"
            );
            None
        }
        Err(err) => {
            tracing::warn!(
                target: "codeg_lib::acp::claude_local_cli",
                "[claude_local_cli] failed to query npm dist-tags: {err}"
            );
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_plain_latest_version_accepts_semver_and_rejects_noise() {
        assert_eq!(
            parse_plain_latest_version("2.1.354\n").as_deref(),
            Some("2.1.354")
        );
        assert_eq!(
            parse_plain_latest_version("  v2.1.354  ").as_deref(),
            Some("2.1.354")
        );
        assert_eq!(parse_plain_latest_version(""), None);
        assert_eq!(parse_plain_latest_version("<html>\nerror\n</html>"), None);
        assert_eq!(parse_plain_latest_version("latest"), None);
        assert_eq!(parse_plain_latest_version("2"), None);
    }

    #[test]
    fn parse_npm_latest_dist_tag_reads_latest_field() {
        assert_eq!(
            parse_npm_latest_dist_tag(r#"{"stable":"2.1.352","latest":"2.1.354"}"#).as_deref(),
            Some("2.1.354")
        );
        assert_eq!(parse_npm_latest_dist_tag(r#"{"stable":"2.1.352"}"#), None);
        assert_eq!(parse_npm_latest_dist_tag("not json"), None);
    }

    #[test]
    fn evaluate_versions_checks_update_and_min_floor() {
        assert_eq!(
            evaluate_versions(Some("2.1.353"), Some("2.1.354")),
            (true, Some(true))
        );
        assert_eq!(
            evaluate_versions(Some("2.1.354"), Some("2.1.354")),
            (false, Some(true))
        );
        assert_eq!(
            evaluate_versions(Some("2.1.327"), Some("2.1.354")),
            (true, Some(true))
        );
        assert_eq!(
            evaluate_versions(Some("2.1.326"), Some("2.1.354")),
            (true, Some(false))
        );
        assert_eq!(evaluate_versions(None, Some("2.1.354")), (false, None));
        assert_eq!(evaluate_versions(Some("2.1.354"), None), (false, Some(true)));
    }

    #[test]
    fn detect_install_kind_distinguishes_native_and_npm() {
        assert_eq!(
            detect_install_kind(Path::new(r"C:\Users\alice\.local\bin\claude.exe")),
            ClaudeLocalCliInstallKind::Native
        );
        assert_eq!(
            detect_install_kind(Path::new("/home/alice/.local/bin/claude")),
            ClaudeLocalCliInstallKind::Native
        );
        assert_eq!(
            detect_install_kind(Path::new(r"C:\nvm4w\nodejs\claude.cmd")),
            ClaudeLocalCliInstallKind::Npm
        );
        assert_eq!(
            detect_install_kind(Path::new(
                "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"
            )),
            ClaudeLocalCliInstallKind::Npm
        );
    }

    #[test]
    fn resolve_configured_executable_follows_runtime_precedence() {
        let mut agent_env = BTreeMap::new();
        let mut settings_env = BTreeMap::new();

        assert_eq!(
            resolve_configured_executable(&agent_env, &settings_env, None),
            (None, ClaudeLocalCliConfigOrigin::None)
        );
        assert_eq!(
            resolve_configured_executable(&agent_env, &settings_env, Some(" /proc/claude ")),
            (
                Some("/proc/claude".to_string()),
                ClaudeLocalCliConfigOrigin::ProcessEnv
            )
        );

        agent_env.insert("claude_code_executable".to_string(), "/agent/claude".to_string());
        assert_eq!(
            resolve_configured_executable(&agent_env, &settings_env, Some("/proc/claude")),
            (
                Some("/agent/claude".to_string()),
                ClaudeLocalCliConfigOrigin::AgentEnv
            )
        );

        settings_env.insert("CLAUDE_CODE_EXECUTABLE".to_string(), "/settings/claude".to_string());
        assert_eq!(
            resolve_configured_executable(&agent_env, &settings_env, Some("/proc/claude")),
            (
                Some("/settings/claude".to_string()),
                ClaudeLocalCliConfigOrigin::SettingsFile
            )
        );

        // Blank values fall through.
        settings_env.insert("CLAUDE_CODE_EXECUTABLE".to_string(), "   ".to_string());
        assert_eq!(
            resolve_configured_executable(&agent_env, &settings_env, Some("/proc/claude")),
            (
                Some("/agent/claude".to_string()),
                ClaudeLocalCliConfigOrigin::AgentEnv
            )
        );
    }
}
