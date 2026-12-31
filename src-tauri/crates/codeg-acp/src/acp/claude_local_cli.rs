//! Local Claude Code inspection and update helpers. Native launches use the
//! configured program. The legacy variable readers also handle older settings.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::runtime_store::{Cli, InstallMethod, Resolved};

use crate::acp::latest_release::is_strictly_newer;
use crate::acp::remote_registry;
use crate::commands::acp::{sanitize_custom_version, NPM_OFFICIAL_REGISTRY};

/// Environment variable read by `@agentclientprotocol/claude-agent-acp` to
/// override its bundled Claude Code CLI binary.
pub const CLAUDE_CODE_EXECUTABLE_VAR: &str = "CLAUDE_CODE_EXECUTABLE";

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
    Program,
    AgentEnv,
    SettingsFile,
    ProcessEnv,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeLocalCliInstallKind {
    Native,
    Npm,
}

/// What the user confirmed. The server always recomputes this from its own
/// detection and uses the server's copy, never client paths, for the update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUpdateTarget {
    pub path: String,
    pub program: String,
    pub version: String,
    pub install_kind: ClaudeLocalCliInstallKind,
    pub npm_prefix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalCliStatus {
    pub update_target: Option<ClaudeUpdateTarget>,
    pub managed: bool,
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
    let meets_min_version = installed.map(|version| Cli::Claude.meets_floor(version));
    (update_available, meets_min_version)
}

/// Infer whether `path` is a native installer binary or an npm wrapper/script.
pub fn detect_install_kind(path: &Path) -> ClaudeLocalCliInstallKind {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "cmd" | "bat" | "ps1" | "js" | "mjs" | "cjs"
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

/// Infer the global npm prefix owning `path` when it matches a standard
/// global npm layout for `@anthropic-ai/claude-code`:
/// - Unix/macOS: `<prefix>/lib/node_modules/@anthropic-ai/claude-code/...`
/// - Windows: `<prefix>/claude.cmd` (with `<prefix>/node_modules/@anthropic-ai/claude-code`)
///   or `<prefix>/node_modules/@anthropic-ai/claude-code/...` when `<prefix>/claude.cmd` exists.
///
/// Returns `None` for project-local installs (`<proj>/node_modules/.bin/...`)
/// or unrecognized layouts so auto-update never mutates an unrelated global prefix.
pub fn infer_npm_global_prefix_on_disk(path: &Path) -> Option<PathBuf> {
    if let Some(prefix) = infer_windows_global_shim_prefix(path) {
        return Some(prefix);
    }
    if let Ok(resolved) = std::fs::canonicalize(path) {
        if let Some(prefix) = infer_unix_global_prefix(&resolved) {
            return Some(prefix);
        }
        if let Some(prefix) = infer_windows_global_shim_prefix(&resolved) {
            return Some(prefix);
        }
    }
    infer_unix_global_prefix(path)
}

fn infer_unix_global_prefix(path: &Path) -> Option<PathBuf> {
    let comps: Vec<Component<'_>> = path.components().collect();
    for i in 0..comps.len() {
        let is_lib = comps[i]
            .as_os_str()
            .to_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("lib"));
        if !is_lib {
            continue;
        }
        let is_node_modules = comps
            .get(i + 1)
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("node_modules"));
        let is_scope = comps
            .get(i + 2)
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("@anthropic-ai"));
        let is_pkg = comps
            .get(i + 3)
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("claude-code"));
        if is_node_modules && is_scope && is_pkg && i > 0 {
            let mut prefix = PathBuf::new();
            for comp in &comps[..i] {
                prefix.push(comp.as_os_str());
            }
            return Some(prefix);
        }
    }
    None
}

fn has_claude_npm_pkg_under(prefix: &Path) -> bool {
    prefix
        .join("node_modules")
        .join("@anthropic-ai")
        .join("claude-code")
        .is_dir()
}

fn infer_windows_global_shim_prefix(path: &Path) -> Option<PathBuf> {
    let parent = path.parent()?;
    // A shim directly in `<prefix>/claude.{cmd,ps1}` alongside
    // `<prefix>/node_modules/@anthropic-ai/claude-code` is a global Windows prefix.
    // Project-local `<proj>/node_modules/.bin/claude.cmd` fails because
    // `.bin/node_modules/@anthropic-ai/claude-code` does not exist.
    if has_claude_npm_pkg_under(parent) {
        return Some(parent.to_path_buf());
    }
    // Or a direct script path `<prefix>/node_modules/@anthropic-ai/claude-code/...`
    // where `<prefix>/claude.cmd` or `<prefix>/claude.ps1` exists.
    let comps: Vec<Component<'_>> = path.components().collect();
    for i in 0..comps.len() {
        let is_node_modules = comps[i]
            .as_os_str()
            .to_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("node_modules"));
        let is_scope = comps
            .get(i + 1)
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("@anthropic-ai"));
        let is_pkg = comps
            .get(i + 2)
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("claude-code"));
        if is_node_modules && is_scope && is_pkg && i > 0 {
            let mut prefix = PathBuf::new();
            for comp in &comps[..i] {
                prefix.push(comp.as_os_str());
            }
            if ["claude.cmd", "claude.bat", "claude.ps1"]
                .iter()
                .any(|shim| prefix.join(shim).is_file())
            {
                return Some(prefix);
            }
        }
    }
    None
}

/// Resolve the user-selected wrapper, its program and its package owner
/// together. A neighboring npm tree is not proof that it owns this program.
pub(crate) fn update_target(copy: &Resolved, managed: bool) -> Option<ClaudeUpdateTarget> {
    if managed || copy.is_managed() || copy.cwd_sensitive || copy.cli != Cli::Claude {
        return None;
    }
    if matches!(copy.install_method.as_ref(), Some(
        InstallMethod::Homebrew { .. } | InstallMethod::Winget | InstallMethod::Nix | InstallMethod::DesktopApp
    )) {
        return None;
    }
    let program = crate::paths::simplify_verbatim_path(&copy.program.canonicalize().ok()?);
    let method = crate::runtime_store::install_method(Cli::Claude, &program);
    if matches!(method, InstallMethod::Homebrew { .. } | InstallMethod::Winget | InstallMethod::Nix) {
        return None;
    }
    let npm_owned = detect_install_kind(&program) == ClaudeLocalCliInstallKind::Npm
        || copy.install_method == Some(InstallMethod::Npm);
    let (install_kind, npm_prefix) = if npm_owned {
        // Start with the original path: a Windows .cmd/.bat often points
        // directly to a platform-specific .exe inside the global package.
        let prefix = infer_npm_global_prefix_on_disk(&copy.path)
            .or_else(|| infer_npm_global_prefix_on_disk(&program))?;
        let prefix = crate::paths::simplify_verbatim_path(&prefix.canonicalize().ok()?);
        if ![prefix.join("node_modules"), prefix.join("lib").join("node_modules")]
            .iter()
            .any(|root| program.starts_with(root.join("@anthropic-ai").join("claude-code")))
        {
            return None;
        }
        (ClaudeLocalCliInstallKind::Npm, Some(prefix.to_str()?.to_owned()))
    } else {
        (ClaudeLocalCliInstallKind::Native, None)
    };
    Some(ClaudeUpdateTarget {
        path: copy.path.to_str()?.to_owned(),
        program: program.to_str()?.to_owned(),
        version: copy.version.clone(),
        install_kind,
        npm_prefix,
    })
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
            (true, Some(true))
        );
        assert_eq!(evaluate_versions(Some("2.1.280"), None), (false, Some(true)));
        assert_eq!(evaluate_versions(Some("2.1.279"), None), (false, Some(false)));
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
    fn wrapper_and_target_are_preserved_without_guessing_the_package_owner() {
        let dir = tempfile::tempdir().unwrap();
        let pkg = dir.path().join("node_modules/@anthropic-ai/claude-code");
        std::fs::create_dir_all(&pkg).unwrap();
        let exe = pkg.join("claude.exe");
        std::fs::write(&exe, []).unwrap();
        let mut copy = Resolved {
            cli: Cli::Claude,
            program: exe.clone(),
            env: vec![],
            version: "2.1.270".to_owned(),
            origin: crate::runtime_store::CliOrigin::Explicit,
            path: dir.path().join("claude.cmd"),
            real_path: dir.path().join("claude.cmd"),
            install_method: Some(InstallMethod::Unknown),
            cwd_sensitive: false,
        };
        for wrapper in ["claude.cmd", "claude.bat"] {
            copy.path = dir.path().join(wrapper);
            std::fs::write(&copy.path, "placeholder").unwrap();
            let target = update_target(&copy, false).unwrap();
            assert_eq!(target.path, copy.path.to_str().unwrap());
            assert_ne!(target.path, target.program);
            assert_eq!(target.install_kind, ClaudeLocalCliInstallKind::Npm);
            assert!(target.npm_prefix.is_some());
            assert!(update_target(&copy, true).is_none());
        }
        let foreign = dir.path().join("node_modules/other/claude.exe");
        std::fs::create_dir_all(foreign.parent().unwrap()).unwrap();
        std::fs::write(&foreign, []).unwrap();
        copy.program = foreign;
        assert!(update_target(&copy, false).is_none());
        copy.program = dir.path().join("standalone.exe");
        std::fs::write(&copy.program, []).unwrap();
        assert_eq!(update_target(&copy, false).unwrap().install_kind, ClaudeLocalCliInstallKind::Native);
    }

    #[test]
    fn infer_npm_global_prefix_targets_only_recognized_global_layouts() {
        assert_eq!(
            infer_unix_global_prefix(Path::new(
                "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js"
            )),
            Some(PathBuf::from("/opt/homebrew"))
        );
        assert_eq!(
            infer_unix_global_prefix(Path::new(
                "/home/alice/.nvm/versions/node/v22.14.0/lib/node_modules/@anthropic-ai/claude-code/cli.js"
            )),
            Some(PathBuf::from("/home/alice/.nvm/versions/node/v22.14.0"))
        );
        assert_eq!(
            infer_unix_global_prefix(Path::new(
                "/opt/node/lib/node_modules/other-pkg/cli.js"
            )),
            None
        );
        assert_eq!(
            infer_unix_global_prefix(Path::new(
                "/workspace/project/node_modules/@anthropic-ai/claude-code/cli.js"
            )),
            None
        );

        let dir = tempfile::tempdir().unwrap();
        let pkg_dir = dir
            .path()
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        let shim = dir.path().join("claude.cmd");
        std::fs::write(&shim, "@echo off\n").unwrap();
        assert_eq!(
            infer_npm_global_prefix_on_disk(&shim),
            Some(dir.path().to_path_buf())
        );
        assert_eq!(
            infer_npm_global_prefix_on_disk(&pkg_dir.join("cli.js")),
            Some(dir.path().to_path_buf())
        );

        // Project-local node_modules/.bin/claude.cmd must NOT match a global prefix.
        let proj = tempfile::tempdir().unwrap();
        let bin_dir = proj.path().join("node_modules").join(".bin");
        let proj_pkg = proj
            .path()
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&proj_pkg).unwrap();
        let local_shim = bin_dir.join("claude.cmd");
        std::fs::write(&local_shim, "@echo off\n").unwrap();
        assert_eq!(infer_npm_global_prefix_on_disk(&local_shim), None);
        assert_eq!(infer_npm_global_prefix_on_disk(&proj_pkg.join("cli.js")), None);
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
