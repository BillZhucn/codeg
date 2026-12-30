//! A wake is one disposable turn in the official CLI bundled with Codex ACP.
//! Only a definite usage rejection is retryable. A timeout, lost output or
//! interrupted child can still have consumed the request.
//!
//! Codex still includes its built-in instructions and the account's global
//! AGENTS.md. No project or conversation context is passed to the turn.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt;

use super::{AuthFile, CodexLocation};
use crate::acp::codex_runtime;
use crate::process_tree::{spawn_owned, OwnedChild, OwnedGroup};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::usage_limits) enum Outcome {
    Sent,
    RateLimited,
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

pub(in crate::usage_limits) async fn login_fingerprint(location: &CodexLocation) -> Option<String> {
    // An old auth.json beside a keyring login is not necessarily that login.
    match tokio::fs::read_to_string(location.home.join("config.toml")).await {
        Ok(raw) => {
            let config = raw.parse::<toml::Table>().ok()?;
            if config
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

fn command(node: &Path, cli: &Path, home: &Path, cwd: &Path) -> tokio::process::Command {
    let mut cmd = crate::process::tokio_command(node);
    // No inherited API keys, provider routing, NODE_OPTIONS or session
    // overrides. Only the verified login location goes to the CLI.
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
        .arg(cli)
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
    for line in stdout.split(|&byte| byte == b'\n') {
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("turn.started") => started = true,
            Some("item.started" | "item.completed") => activity = true,
            Some("turn.completed") => return Outcome::Sent,
            Some("turn.failed") => {
                let message = event["error"]["message"].as_str().unwrap_or_default();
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
    if !success && !started && !activity {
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

pub(in crate::usage_limits) async fn send(
    location: &CodexLocation,
    fingerprint: &str,
    still_enabled: impl FnOnce() -> bool + Send,
) -> Outcome {
    let Some(runtime) = codex_runtime::current().await.validated_entry() else {
        return Outcome::Failed;
    };
    let (Ok(node), Ok(cwd)) = (which::which("node"), tempfile::tempdir()) else {
        return Outcome::Failed;
    };
    let cmd = command(
        &node,
        Path::new(&runtime.codex_js),
        &location.home,
        cwd.path(),
    );
    // Resolve the runtime first so the identity check is right at dispatch.
    if login_fingerprint(location).await.as_deref() != Some(fingerprint) || !still_enabled() {
        return Outcome::Failed;
    }
    let Ok(mut child) = spawn_owned(cmd) else {
        return Outcome::Failed;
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
        let location = CodexLocation {
            home: dir.path().to_path_buf(),
            overrides: Default::default(),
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
        assert_eq!(login_fingerprint(&location).await, Some(expected));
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
    }

    #[test]
    fn always_runs_isolated_without_a_project_or_session() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = command(
            Path::new("node"),
            Path::new("codex.js"),
            Path::new("test-home"),
            dir.path(),
        );
        let run = cmd.as_std();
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
