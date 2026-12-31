//! One disposable turn on the instance's managed or official npm Codex CLI.
//! Only a definite usage rejection is retryable. A timeout, lost output or
//! interrupted child can still have consumed the request.
//!
//! Codex still includes its built-in instructions and the account's global
//! AGENTS.md. No project or conversation context is passed to the turn.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt;

use super::{AuthFile, CodexLocation};
use crate::acp::npm_package;
use crate::drivers::runtime::{self, LocatedCli};
use crate::models::agent::AgentType;
use crate::runtime_store::{codex_vendor_binary, Cli, Platform};
use crate::process_tree::{spawn_owned, OwnedChild, OwnedGroup};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::usage_limits) enum Outcome {
    Sent,
    RateLimited,
    Proxy,
    Launcher,
    Authorization,
    Failed,
    Unknown,
}

/// A location can be reused across sign-ins. Only bind to a named member of
/// a ChatGPT workspace, never to an opaque file digest, API key or keyring.
fn subscription(raw: &str) -> Option<String> {
    let json = serde_json::from_str::<Value>(raw).ok()?;
    if !(json["auth_mode"].is_null() || json["auth_mode"] == "chatgpt")
        || [
            "OPENAI_API_KEY",
            "agent_identity",
            "personal_access_token",
            "bedrock_api_key",
            "bedrock_access_keys",
        ]
        .iter()
        .any(|key| !json[*key].is_null())
    {
        return None;
    }
    let auth = AuthFile::parse(raw);
    auth.access_token.as_ref()?;
    auth.account_id.as_ref()?;
    auth.user_id.as_ref()?;
    Some(auth.fingerprint())
}

/// Extra sources can override the shared config's credential store on argv.
/// Accept only the built-in login overrides produced by the resolver. The
/// wake itself never forwards these arguments or a provider's environment.
fn file_override(location: &CodexLocation) -> Option<bool> {
    if location.instance.kind() != AgentType::Codex || !location.home.is_absolute() {
        return None;
    }
    if location.overrides.iter().any(|(name, value)| {
        !value.trim().is_empty() && crate::agents::resolver::CODEX_KEY_VARS.iter()
            .any(|key| name.eq_ignore_ascii_case(key))
    }) {
        return None;
    }
    let mut file = false;
    for pair in location.args.chunks(2) {
        let [option, setting] = pair else { return None };
        if !matches!(option.as_str(), "-c" | "--config") {
            return None;
        }
        let (key, value) = setting.split_once('=')?;
        let table = format!("value={value}").parse::<toml::Table>().ok()?;
        let value = table.get("value")?;
        let text = value.as_str().unwrap_or_default();
        match key.trim() {
            "cli_auth_credentials_store" if text == "file" => file = true,
            "model_provider" if text == "openai" => {}
            "forced_login_method" if text == "chatgpt" => {}
            "chatgpt_base_url" if text.trim_end_matches('/') == "https://chatgpt.com/backend-api" => {}
            "openai_base_url" if text.is_empty() => {}
            "model" | "model_catalog_json" if value.as_str().is_some() => {}
            "model_providers.codeg-openai.name" if text == "OpenAI" => {}
            "model_providers.codeg-openai.wire_api" if text == "responses" => {}
            "model_providers.codeg-openai.requires_openai_auth" if value.as_bool() == Some(true) => {}
            _ => return None,
        }
    }
    Some(file)
}

pub(in crate::usage_limits) async fn login_fingerprint(location: &CodexLocation) -> Option<String> {
    let force_file = file_override(location)?;
    // An old auth.json beside a keyring login is not necessarily that login.
    match tokio::fs::read_to_string(location.home.join("config.toml")).await {
        Ok(raw) => {
            let config = raw.parse::<toml::Table>().ok()?;
            if !force_file && config
                .get("cli_auth_credentials_store")
                .is_some_and(|mode| mode.as_str() != Some("file"))
            {
                return None;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let raw = tokio::fs::read_to_string(location.home.join("auth.json"))
        .await
        .ok()?;
    subscription(&raw)
}

/// The resolver records npm provenance only when it found the platform
/// binary through @openai/codex/bin/codex.js. Never fall back to a bare PATH
/// program or trust a name/version string supplied by an arbitrary executable.
fn recognized(cli: &LocatedCli) -> bool {
    if cli.cli != Cli::Codex || !cli.program.is_absolute() || !cli.program.is_file() {
        return false;
    }
    if cli.managed {
        return true;
    }
    let var = |key: &str| cli.env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    let Some(root) = var("CODEX_MANAGED_PACKAGE_ROOT") else { return false };
    let root = Path::new(root);
    let Some(platform) = Platform::current() else { return false };
    var("CODEX_MANAGED_BY_NPM") == Some("1")
        && root.is_absolute()
        && npm_package::is_package(root, "@openai/codex")
        && npm_package::field(root, "version").as_deref() == Some(cli.version.as_str())
        && codex_vendor_binary(root, platform).as_ref() == Some(&cli.program)
}

/// The source's overrides and explicit removals take precedence over
/// inherited settings, also across case variants on Windows. Do not append
/// provider credentials, unrelated routing, or an authenticated proxy to
/// the isolated command. Never silently send direct on a malformed route.
fn network_env(
    overrides: &BTreeMap<String, String>,
    inherited: &[(String, String)],
) -> Result<BTreeMap<String, String>, Outcome> {
    use crate::network::proxy;

    let mut network = BTreeMap::new();
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] {
        let mut own = overrides.iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.as_str());
        let mut parent = inherited.iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.as_str());
        let raw = if let Some(first) = own.next() {
            if own.any(|value| value != first) {
                return Err(Outcome::Proxy);
            }
            first
        } else if let Some(first) = parent.next() {
            if parent.any(|value| value != first) {
                return Err(Outcome::Proxy);
            }
            first
        } else {
            continue;
        };
        if raw.is_empty() {
            continue;
        }
        if raw.chars().any(char::is_control) || raw.contains('@') {
            return Err(Outcome::Proxy);
        }
        let value = if key == "NO_PROXY" {
            if raw.contains("://") || raw.contains(['?', '#']) {
                return Err(Outcome::Proxy);
            }
            proxy::normalize_no_proxy(raw).map_err(|_| Outcome::Proxy)?.unwrap_or_default()
        } else {
            let normalized = proxy::normalize_proxy_url(raw).map_err(|_| Outcome::Proxy)?;
            let url = url::Url::parse(&normalized).map_err(|_| Outcome::Proxy)?;
            if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
                || !url.username().is_empty() || url.password().is_some()
                || url.query().is_some() || url.fragment().is_some()
                || !matches!(url.path(), "" | "/")
            {
                return Err(Outcome::Proxy);
            }
            normalized
        };
        network.insert(key.into(), value.clone());
        network.insert(key.to_ascii_lowercase(), value);
    }
    proxy::add_no_proxy_to_launch_env(&mut network, &[]);
    Ok(network)
}

fn command(cli: &Path, home: &Path, cwd: &Path) -> tokio::process::Command {
    let mut cmd = crate::process::tokio_command(cli);
    // No inherited API keys, provider routing, NODE_OPTIONS or session
    // overrides. The validated network subset is added only at dispatch.
    cmd.env_clear();
    for name in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    crate::process::configure_tokio_command(&mut cmd);
    cmd.current_dir(cwd)
        .env("CODEX_HOME", home)
        .args([
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--no-subagents",
            "--json",
        ]);
    // The CLI reads its own login. No credentials in argv, environment,
    // temporary files or logs. Unsupported flags fail closed.
    for setting in [
        "model_provider='openai'",
        "cli_auth_credentials_store='file'",
        "approval_policy='never'",
        "model_reasoning_effort='low'",
        "project_doc_max_bytes=0",
        "skills.include_instructions=false",
        "web_search='disabled'",
        "features.shell_tool=false",
        "features.shell_snapshot=false",
        "features.view_image=false",
        "features.image_generation=false",
        "features.memories=false",
        "features.apps=false",
        "features.hooks=false",
        "features.plugins=false",
        "features.js_repl=false",
        "analytics.enabled=false",
        "developer_instructions='Do not use tools. Reply only OK.'",
    ] {
        cmd.args(["-c", setting]);
    }
    cmd.arg("Reply only OK.");
    cmd
}

/// No stderr or assistant prose can trigger a retry. The exec JSON stream
/// carries only a message on turn.failed, not the app-server error code.
fn outcome(stdout: &[u8], success: bool) -> Outcome {
    let mut started = false;
    let mut activity = false;
    let mut incomplete = false;
    for line in stdout.split(|&byte| byte == b'\n') {
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            incomplete |= !line.iter().all(u8::is_ascii_whitespace);
            continue;
        };
        match event["type"].as_str() {
            Some("turn.started") => started = true,
            Some("item.started" | "item.completed") => activity = true,
            Some("turn.completed") => return Outcome::Sent,
            Some("turn.failed") => {
                let message = event["error"]["message"].as_str().unwrap_or_default();
                if incomplete || success {
                    return Outcome::Unknown;
                }
                if !activity
                    && (message.starts_with("You’ve hit your usage limit.")
                        || message.starts_with("You've hit your usage limit."))
                {
                    return Outcome::RateLimited;
                }
                return Outcome::Failed;
            }
            _ => {}
        }
    }
    if !success && !started && !activity && !incomplete {
        Outcome::Failed
    } else {
        Outcome::Unknown
    }
}

// Also sweep the CLI behind the Node launcher if the future is cancelled.
struct Cleanup(OwnedGroup);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

async fn collect(child: &mut OwnedChild) -> std::io::Result<Outcome> {
    drop(child.stdin.take());
    let (Some(stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Ok(Outcome::Unknown);
    };
    let mut bytes = Vec::new();
    let mut output = stdout.take(128 * 1024);
    let mut sink = tokio::io::sink();
    let (status, _, _) = tokio::try_join!(
        child.wait(),
        output.read_to_end(&mut bytes),
        tokio::io::copy(&mut stderr, &mut sink)
    )?;
    Ok(outcome(&bytes, status.success()))
}

pub(in crate::usage_limits) async fn send<F: std::future::Future<Output = bool> + Send>(
    location: &CodexLocation,
    fingerprint: &str,
    still_enabled: impl FnOnce() -> F + Send,
    still_current: impl FnOnce() -> bool + Send,
) -> Outcome {
    let Some(clis) = runtime::installed() else {
        return Outcome::Launcher;
    };
    let Ok(cli) = clis.locate(&location.instance).await else {
        return Outcome::Launcher;
    };
    if !recognized(&cli) || (cli.managed && !clis.in_managed_store(&cli.program)) {
        return Outcome::Launcher;
    }
    // Hold a managed installation in use until the process tree is reaped.
    let _running = clis.running(&format!("codex-wake-{}", uuid::Uuid::new_v4()), &cli.program);
    let Ok(cwd) = tempfile::tempdir() else {
        return Outcome::Launcher;
    };
    // Resolve the runtime first so the identity check is right at dispatch.
    if !still_enabled().await
        || login_fingerprint(location).await.as_deref() != Some(fingerprint)
        || !still_current()
    {
        return Outcome::Authorization;
    }
    let mut inherited = crate::network::proxy::current_proxy_env_vars();
    inherited.extend(crate::network::proxy::current_no_proxy_env_vars());
    let Ok(network) = network_env(&location.overrides, &inherited) else {
        return Outcome::Proxy;
    };
    let mut cmd = command(&cli.program, &location.home, cwd.path());
    cmd.envs(network);
    let Ok(mut child) = spawn_owned(cmd) else {
        return Outcome::Launcher;
    };
    let guard = Cleanup(child.group());
    let result = tokio::time::timeout(Duration::from_secs(60), collect(&mut child)).await;
    drop(guard);
    if let Ok(Ok(result)) = result {
        return result;
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    Outcome::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn accepts_only_file_backed_chatgpt_logins_with_stable_membership() {
        let dir = tempfile::tempdir().unwrap();
        let mut location = CodexLocation {
            instance: codeg_protocol::agent::AgentInstanceId::default_for(AgentType::Codex),
            home: dir.path().to_path_buf(),
            overrides: Default::default(),
            args: Vec::new(),
        };
        let path = location.home.join("auth.json");
        let login = json!({
            "auth_mode":"chatgpt",
            "OPENAI_API_KEY":null,
            "tokens": {
                "account_id":"workspace", "access_token":"example",
                "id_token":"header.eyJzdWIiOiJ1In0.signature"
            }
        });
        assert_eq!(login_fingerprint(&location).await, None);
        std::fs::write(&path, login.to_string()).unwrap();
        let expected = AuthFile::parse(&login.to_string()).fingerprint();
        assert_eq!(login_fingerprint(&location).await.as_ref(), Some(&expected));
        for field in ["auth_mode", "OPENAI_API_KEY", "personal_access_token"] {
            let mut other = login.clone();
            other[field] = json!("other");
            assert_eq!(subscription(&other.to_string()), None);
        }
        let mut anonymous = login;
        anonymous["tokens"]["id_token"] = Value::Null;
        assert_eq!(subscription(&anonymous.to_string()), None);
        std::fs::write(
            location.home.join("config.toml"),
            "cli_auth_credentials_store = 'keyring'",
        )
        .unwrap();
        assert_eq!(login_fingerprint(&location).await, None);

        location.instance = "codex@work".parse().unwrap();
        location.args = vec!["-c".into(), "cli_auth_credentials_store='file'".into()];
        assert_eq!(login_fingerprint(&location).await.as_ref(), Some(&expected));
        for blocked in ["cli_auth_credentials_store='ephemeral'", "model_provider='custom'",
                        "chatgpt_base_url='https://example.invalid'"] {
            location.args = vec!["-c".into(), blocked.to_owned()];
            assert_eq!(login_fingerprint(&location).await, None);
        }
    }

    #[test]
    fn the_executable_name_alone_cannot_authorize_a_wake() {
        let dir = tempfile::tempdir().unwrap();
        let Some(platform) = Platform::current() else { return };
        let program = dir.path().join(platform.exe("codex"));
        std::fs::write(&program, b"fixture only").unwrap();
        let mut cli = LocatedCli {
            cli: Cli::Codex,
            program,
            env: Vec::new(),
            version: "0.180.0".into(),
            managed: false,
        };
        assert!(!recognized(&cli));
        cli.env = vec![
            ("CODEX_MANAGED_BY_NPM".into(), "1".into()),
            ("CODEX_MANAGED_PACKAGE_ROOT".into(), dir.path().to_string_lossy().into_owned()),
        ];
        let manifest = dir.path().join("package.json");
        std::fs::write(&manifest, r#"{"name":"codex","version":"0.180.0"}"#).unwrap();
        assert!(!recognized(&cli));
        std::fs::write(&manifest, r#"{"name":"@openai/codex","version":"0.180.0"}"#).unwrap();
        assert!(!recognized(&cli), "another binary beside the package");
        let vendor = dir.path().join("vendor").join(platform.codex_triple()).join("bin");
        std::fs::create_dir_all(&vendor).unwrap();
        cli.program = vendor.join(platform.exe("codex"));
        std::fs::write(&cli.program, b"fixture only").unwrap();
        assert!(recognized(&cli));
        cli.version = "0.181.0".into();
        assert!(!recognized(&cli));
        cli.managed = true;
        assert!(recognized(&cli));
    }

    #[test]
    fn network_overrides_are_scoped_and_never_copy_login_or_node_options() {
        let inherited = [
            ("HTTPS_PROXY".into(), "http://proxy.invalid:8000".into()),
            ("all_proxy".into(), "http://fallback.invalid:9000".into()),
            ("NODE_OPTIONS".into(), "--inspect".into()),
        ];
        let overrides = BTreeMap::from([
            ("https_proxy".into(), "127.0.0.1:7890".into()),
            ("ALL_PROXY".into(), String::new()),
            ("NO_PROXY".into(), "internal.example".into()),
            ("NODE_OPTIONS".into(), "--require=other".into()),
            ("OPENAI_API_KEY".into(), "sensitive".into()),
            ("OPENAI_BASE_URL".into(), "https://unrelated.invalid".into()),
            ("CODEX_HOME".into(), "other-home".into()),
        ]);
        let approved = network_env(&overrides, &inherited).unwrap();
        assert_eq!(approved.len(), 4);
        for name in ["HTTPS_PROXY", "https_proxy"] {
            assert_eq!(approved[name], "http://127.0.0.1:7890");
        }
        assert!(approved["NO_PROXY"].contains("localhost"));
        assert!(approved["no_proxy"].contains("internal.example"));
        assert!(!approved.contains_key("ALL_PROXY"));
        let other = network_env(&BTreeMap::new(), &inherited).unwrap();
        assert_eq!(other["https_proxy"], "http://proxy.invalid:8000");
        assert!(!other["no_proxy"].contains("internal.example"));
        assert!(!other.contains_key("NODE_OPTIONS"));
    }

    #[test]
    fn unsafe_network_configuration_never_falls_back_to_a_direct_request() {
        for value in ["http://user:pass@proxy.invalid", "http://", "file:///tmp/route",
                      "http://proxy.invalid/?secret=key", "http://proxy.invalid\nnext"] {
            let route = BTreeMap::from([("HTTPS_PROXY".into(), value.into())]);
            assert_eq!(network_env(&route, &[]), Err(Outcome::Proxy));
        }
        let ambiguous = BTreeMap::from([
            ("ALL_PROXY".into(), "http://one.invalid".into()),
            ("all_proxy".into(), "http://two.invalid".into()),
        ]);
        assert_eq!(network_env(&ambiguous, &[]), Err(Outcome::Proxy));
    }

    #[test]
    fn always_runs_isolated_without_a_project_or_session() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join(if cfg!(windows) { "codex.exe" } else { "codex" });
        let cmd = command(&program, Path::new("test-home"), dir.path());
        let run = cmd.as_std();
        assert_eq!(run.get_program(), program.as_os_str());
        assert!(!run.get_envs().any(|(key, _)| key == "CODEX_API_KEY" || key == "OPENAI_API_KEY"));
        assert_eq!(run.get_current_dir(), Some(dir.path()));
        let args: Vec<_> = run.get_args().map(|s| s.to_str().unwrap()).collect();
        for required in [
            "--ephemeral",
            "--ignore-user-config",
            "read-only",
            "features.hooks=false",
            "features.shell_tool=false",
            "model_provider='openai'",
        ] {
            assert!(args.contains(&required));
        }
        assert_eq!(args.last(), Some(&"Reply only OK."));
    }

    #[test]
    fn retries_only_unambiguous_quota_rejections() {
        let rejected =
            r#"{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Try later."}}"#;
        assert_eq!(outcome(rejected.as_bytes(), false), Outcome::RateLimited);
        assert_eq!(outcome(rejected.as_bytes(), true), Outcome::Unknown);
        let cut = format!("{{truncated\n{rejected}");
        assert_eq!(outcome(cut.as_bytes(), false), Outcome::Unknown);
        let replied = format!("{{\"type\":\"item.completed\"}}\n{rejected}");
        assert_eq!(outcome(replied.as_bytes(), false), Outcome::Failed);
        assert_eq!(
            outcome(
                br#"{"type":"error","message":"You've hit your usage limit."}"#,
                true
            ),
            Outcome::Unknown
        );
        assert_eq!(
            outcome(br#"{"type":"turn.failed","error":{"message":"429"}}"#, false),
            Outcome::Failed
        );
        assert_eq!(outcome(b"", false), Outcome::Failed);
        assert_eq!(
            outcome(br#"{"type":"turn.started"}"#, false),
            Outcome::Unknown
        );
        assert_eq!(
            outcome(br#"{"type":"turn.completed"}"#, true),
            Outcome::Sent
        );
    }
}
