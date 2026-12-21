//! Claude Code's subscription limits: the OAuth usage endpoint the CLI's own
//! `/usage` reads (undocumented; paseo `claude-usage-source`, orca
//! `providers/claude`, t3code `claudeUsageLimits.ts`), with the login Claude
//! Code stored — the macOS keychain item, else `.credentials.json`.
//!
//! The token is normally renewed by the Claude CLI when it runs. When no
//! Claude session is active in Codeg and no external `claude` CLI process is
//! running, Codeg may safely refresh an expired file-based credential under the
//! same `.oauth_refresh.lock` directory lock the CLI uses, double-checking on
//! disk inside the lock and merging tokens back atomically.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::models::agent::AgentType;
use crate::usage_limits::http;
use crate::usage_limits::model::{
    BalanceUnit, UsageBalance, UsageFigures, UsageProblem, UsageWindow, WindowKind,
};
use crate::usage_limits::ownership::EffectiveEnv;

use super::{
    clamp_percent, digest, number, report_id, time, title_case, Attempt, Failure, Fetched,
};

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const HOSTS: &[&str] = &["api.anthropic.com"];
const OAUTH_TOKEN_URL: &str = "https://platform.claude.com/v1/oauth/token";
const OAUTH_TOKEN_HOSTS: &[&str] = &["platform.claude.com"];
const OAUTH_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_REFRESH_LOCK_NAME: &str = ".oauth_refresh.lock";
const OAUTH_REFRESH_OWNER_NAME: &str = ".oauth_refresh.lock.owner";
const OAUTH_REFRESH_RECLAIM_LOCK_NAME: &str = ".oauth_refresh.reclaim.lock";
const OAUTH_LOCK_STALE_SECS: u64 = 60;
const OAUTH_REFRESH_FAILURE_COOLDOWN_SECS: i64 = 5 * 60;
const OAUTH_LOCK_WAIT_ATTEMPTS: usize = 8;
const OAUTH_LOCK_WAIT_STEP: Duration = Duration::from_millis(250);
const PROCESS_CHECK_TIMEOUT: Duration = Duration::from_secs(2);
const OAUTH_BETA: &str = "oauth-2025-04-20";
/// Anthropic's OAuth token endpoint (`/v1/oauth/token`) rejects
/// `claude-code/*` user agents with HTTP 429 (`rate_limit_error`), whereas
/// Claude Code CLI's native `claude-cli/... (external, cli)` user agent passes
/// both token refresh and `/api/oauth/usage`.
const USER_AGENT: &str = "claude-cli/2.1.341 (external, cli)";
const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
const KEYCHAIN_FALLBACK_ACCOUNT: &str = "claude-code-user";
#[cfg(target_os = "macos")]
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

static REFRESH_FAILURE_COOLDOWN: LazyLock<Mutex<HashMap<String, DateTime<Utc>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone, PartialEq, Eq)]
enum CredentialOrigin {
    #[allow(dead_code)]
    Keychain,
    File(PathBuf),
}

#[derive(Debug, Clone, Copy)]
struct LockWait {
    attempts: usize,
    step: Duration,
    stale_ttl: Duration,
    pid_probe: fn(u32) -> crate::acp::scratch_dir::PidState,
}

impl Default for LockWait {
    fn default() -> Self {
        Self {
            attempts: OAUTH_LOCK_WAIT_ATTEMPTS,
            step: OAUTH_LOCK_WAIT_STEP,
            stale_ttl: Duration::from_secs(OAUTH_LOCK_STALE_SECS),
            pid_probe: crate::acp::scratch_dir::probe_pid,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct RefreshedTokens {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<DateTime<Utc>>,
    scopes: Option<Vec<String>>,
}

struct RefreshLockGuard {
    path: PathBuf,
    owner_path: PathBuf,
    token: String,
    owner_written: bool,
}

impl RefreshLockGuard {
    fn try_acquire(config_dir: &Path) -> std::io::Result<Option<Self>> {
        let lock_path = config_dir.join(OAUTH_REFRESH_LOCK_NAME);
        let owner_path = config_dir.join(OAUTH_REFRESH_OWNER_NAME);
        match std::fs::create_dir(&lock_path) {
            Ok(()) => {
                let token = uuid::Uuid::new_v4().simple().to_string();
                let owner_written = write_lock_owner_best_effort(config_dir, &owner_path, &token);
                Ok(Some(Self {
                    path: lock_path,
                    owner_path,
                    token,
                    owner_written,
                }))
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
            Err(err) => Err(err),
        }
    }
}

impl Drop for RefreshLockGuard {
    fn drop(&mut self) {
        // Release only if we still own the lock: if another process reclaimed an
        // expired lock and replaced `.owner` (or removed it when Claude CLI
        // took over), never remove their active lock.
        let still_ours = if self.owner_written {
            matches!(
                read_lock_owner(&self.owner_path),
                Some((_, Some(ref tok))) if tok == &self.token
            )
        } else {
            !self.owner_path.exists()
        };
        if !still_ours {
            return;
        }
        let _ = std::fs::remove_file(&self.owner_path);
        let _ = std::fs::remove_dir(&self.path);
    }
}

struct ReclaimLockGuard(PathBuf);

impl Drop for ReclaimLockGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn write_lock_owner_best_effort(config_dir: &Path, owner_path: &Path, token: &str) -> bool {
    let payload = serde_json::json!({
        "pid": std::process::id(),
        "acquiredAt": Utc::now().timestamp_millis(),
        "token": token,
    })
    .to_string();
    let Ok(mut tmp) = tempfile::NamedTempFile::new_in(config_dir) else {
        return false;
    };
    use std::io::Write;
    if tmp.as_file_mut().write_all(payload.as_bytes()).is_ok() {
        return tmp.persist(owner_path).is_ok();
    }
    false
}

fn read_lock_owner(owner_path: &Path) -> Option<(u32, Option<String>)> {
    let raw = std::fs::read_to_string(owner_path).ok()?;
    let trimmed = raw.trim();
    if let Ok(pid) = trimmed.parse::<u32>() {
        return Some((pid, None));
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    let raw_pid = value.get("pid").and_then(Value::as_u64)?;
    let pid = u32::try_from(raw_pid).ok()?;
    let token = value
        .get("token")
        .and_then(Value::as_str)
        .map(str::to_string);
    Some((pid, token))
}

fn safe_probe_pid(
    pid: u32,
    pid_probe: fn(u32) -> crate::acp::scratch_dir::PidState,
) -> crate::acp::scratch_dir::PidState {
    if pid == 0 || pid > i32::MAX as u32 {
        return crate::acp::scratch_dir::PidState::Unknown;
    }
    pid_probe(pid)
}

fn dir_age(path: &Path) -> Option<Duration> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    std::time::SystemTime::now().duration_since(modified).ok()
}

fn lock_is_abandoned(
    config_dir: &Path,
    stale_ttl: Duration,
    pid_probe: fn(u32) -> crate::acp::scratch_dir::PidState,
) -> bool {
    let lock_path = config_dir.join(OAUTH_REFRESH_LOCK_NAME);
    let Ok(lock_meta) = std::fs::metadata(&lock_path) else {
        return false;
    };
    let lock_modified = lock_meta.modified().ok();
    let age = lock_modified.and_then(|m| std::time::SystemTime::now().duration_since(m).ok());
    let owner_path = config_dir.join(OAUTH_REFRESH_OWNER_NAME);
    // An `.owner` file written strictly before the current `.oauth_refresh.lock`
    // directory is leftover from a previous crashed lock holder (Claude CLI
    // does not write `.owner`). Ignore it so we never steal Claude CLI's fresh lock.
    let owner_matches_current_lock = match (
        lock_modified,
        std::fs::metadata(&owner_path)
            .ok()
            .and_then(|m| m.modified().ok()),
    ) {
        (Some(lock_m), Some(owner_m)) => owner_m >= lock_m,
        (None, Some(_)) => true,
        _ => false,
    };
    if owner_matches_current_lock {
        if let Some((pid, _)) = read_lock_owner(&owner_path) {
            match safe_probe_pid(pid, pid_probe) {
                crate::acp::scratch_dir::PidState::Dead => return true,
                crate::acp::scratch_dir::PidState::Alive => {
                    return age.is_some_and(|elapsed| elapsed >= stale_ttl);
                }
                crate::acp::scratch_dir::PidState::Unknown => {}
            }
        }
    }
    age.is_some_and(|elapsed| elapsed >= stale_ttl)
}

fn try_reclaim_abandoned_lock(
    config_dir: &Path,
    stale_ttl: Duration,
    pid_probe: fn(u32) -> crate::acp::scratch_dir::PidState,
) -> bool {
    if !lock_is_abandoned(config_dir, stale_ttl, pid_probe) {
        return false;
    }
    let reclaim_path = config_dir.join(OAUTH_REFRESH_RECLAIM_LOCK_NAME);
    match std::fs::create_dir(&reclaim_path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            if dir_age(&reclaim_path).is_some_and(|elapsed| elapsed >= stale_ttl) {
                let _ = std::fs::remove_dir(&reclaim_path);
                if std::fs::create_dir(&reclaim_path).is_err() {
                    return false;
                }
            } else {
                return false;
            }
        }
        Err(_) => return false,
    }
    let _reclaim_guard = ReclaimLockGuard(reclaim_path);
    if !lock_is_abandoned(config_dir, stale_ttl, pid_probe) {
        return false;
    }
    let owner_path = config_dir.join(OAUTH_REFRESH_OWNER_NAME);
    let lock_path = config_dir.join(OAUTH_REFRESH_LOCK_NAME);
    let _ = std::fs::remove_file(&owner_path);
    match std::fs::remove_dir(&lock_path) {
        Ok(()) => {
            tracing::info!(
                target: "codeg_lib::usage_limits::sources::claude",
                "reclaimed abandoned Claude OAuth refresh lock"
            );
            true
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

/// Where one Claude login lives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeLocation {
    /// `CLAUDE_CONFIG_DIR`, else `~/.claude`.
    pub config_dir: PathBuf,
    /// The file holding `oauthAccount` (the account label).
    pub global_config: PathBuf,
    pub keychain_service: String,
    pub keychain_account: String,
}

impl ClaudeLocation {
    pub fn from_env(env: &EffectiveEnv) -> Option<Self> {
        let config_dir = crate::acp::file_system_runtime::agent_home_dir(
            AgentType::ClaudeCode,
            env.overrides(),
        )?;
        // Claude Code keeps its global config in the config dir when one is
        // set, else beside it in the home directory.
        let global_config = match env.get("CLAUDE_CONFIG_DIR") {
            Some(_) => config_dir.join(".claude.json"),
            None => crate::acp::file_system_runtime::child_home_dir(env.overrides())?
                .join(".claude.json"),
        };
        // `CLAUDE_SECURESTORAGE_CONFIG_DIR` names the keychain item instead of
        // the config dir; set but empty, it asks for the plain name.
        let keychain_dir = match env.raw("CLAUDE_SECURESTORAGE_CONFIG_DIR") {
            Some(dir) => Some(dir.to_string()),
            None => env.get("CLAUDE_CONFIG_DIR").map(str::to_string),
        };
        Some(Self {
            config_dir,
            global_config,
            keychain_service: keychain_service(keychain_dir.as_deref()),
            keychain_account: keychain_account(env.get("USER")),
        })
    }

    pub fn report_id(&self) -> String {
        report_id(
            "claude",
            &format!("{}\0{}", self.keychain_service, self.config_dir.display()),
        )
    }
}

/// Claude Code's keychain service name: the plain one, or — for a config
/// directory — that name plus the first 8 hex digits of SHA-256 over the
/// NFC-normalized directory (CLI 2.1.59 `_c()`).
pub fn keychain_service(config_dir: Option<&str>) -> String {
    match config_dir.filter(|dir| !dir.is_empty()) {
        Some(dir) => {
            use sha2::{Digest, Sha256};
            let normalized: String = dir.nfc().collect();
            let hash = format!("{:x}", Sha256::digest(normalized.as_bytes()));
            format!("{KEYCHAIN_SERVICE}-{}", &hash[..8])
        }
        None => KEYCHAIN_SERVICE.to_string(),
    }
}

/// The account Claude Code files its keychain item under.
pub fn keychain_account(user: Option<&str>) -> String {
    match user {
        Some(user)
            if !user.is_empty()
                && user
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-') =>
        {
            user.to_string()
        }
        _ => KEYCHAIN_FALLBACK_ACCOUNT.to_string(),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeCredentials {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub scopes: Vec<String>,
    pub subscription_type: Option<String>,
    pub rate_limit_tier: Option<String>,
}

/// `{"claudeAiOauth": {...}}` as Claude Code stores it.
pub fn parse_credentials(raw: &str) -> Option<ClaudeCredentials> {
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    let oauth = value.get("claudeAiOauth")?;
    let text = |key: &str| {
        oauth
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let scopes = oauth
        .get("scopes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(ClaudeCredentials {
        access_token: text("accessToken")?,
        refresh_token: text("refreshToken"),
        expires_at: time(oauth.get("expiresAt")),
        scopes,
        subscription_type: text("subscriptionType"),
        rate_limit_tier: text("rateLimitTier"),
    })
}

#[cfg(target_os = "macos")]
async fn keychain_read(service: &str, account: Option<&str>) -> Option<String> {
    let mut command = crate::process::tokio_command("/usr/bin/security");
    command.arg("find-generic-password");
    if let Some(account) = account {
        command.arg("-a").arg(account);
    }
    command
        .arg("-w")
        .arg("-s")
        .arg(service)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(KEYCHAIN_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

async fn read_credentials_from_file(path: &Path) -> Option<ClaudeCredentials> {
    let raw = tokio::fs::read_to_string(path).await.ok()?;
    parse_credentials(&raw)
}

async fn read_credentials_with_origin(
    location: &ClaudeLocation,
) -> Option<(ClaudeCredentials, CredentialOrigin)> {
    #[cfg(target_os = "macos")]
    for account in [Some(location.keychain_account.as_str()), None] {
        if let Some(raw) = keychain_read(&location.keychain_service, account).await {
            if let Some(credentials) = parse_credentials(&raw) {
                return Some((credentials, CredentialOrigin::Keychain));
            }
        }
    }
    let path = location.config_dir.join(".credentials.json");
    let credentials = read_credentials_from_file(&path).await?;
    Some((credentials, CredentialOrigin::File(path)))
}

/// The login at `location`: the keychain item (with the account, then
/// without, as Claude Code itself falls back), else the credentials file.
pub async fn read_credentials(location: &ClaudeLocation) -> Option<ClaudeCredentials> {
    read_credentials_with_origin(location)
        .await
        .map(|(credentials, _)| credentials)
}

#[cfg(target_os = "windows")]
pub(crate) async fn has_running_claude_process() -> bool {
    let mut cmd = crate::process::tokio_command("tasklist");
    cmd.args(["/FI", "IMAGENAME eq claude.exe", "/FO", "CSV", "/NH"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(PROCESS_CHECK_TIMEOUT, cmd.output()).await else {
        return true;
    };
    if !output.status.success() {
        return true;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout.to_ascii_lowercase().contains("claude.exe")
}

#[cfg(unix)]
pub(crate) async fn has_running_claude_process() -> bool {
    let mut cmd = crate::process::tokio_command("pgrep");
    cmd.args(["-x", "claude"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(PROCESS_CHECK_TIMEOUT, cmd.status()).await {
        Ok(Ok(status)) => status.code() != Some(1),
        _ => true,
    }
}

#[cfg(not(any(target_os = "windows", unix)))]
pub(crate) async fn has_running_claude_process() -> bool {
    true
}

fn is_refresh_cooled_down(key: &str, now: DateTime<Utc>) -> bool {
    let mut map = REFRESH_FAILURE_COOLDOWN
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    match map.get(key).copied() {
        Some(until) if until > now => true,
        Some(_) => {
            map.remove(key);
            false
        }
        None => false,
    }
}

fn record_refresh_failure(key: &str, now: DateTime<Utc>) {
    let mut map = REFRESH_FAILURE_COOLDOWN
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    map.insert(
        key.to_string(),
        now + chrono::Duration::seconds(OAUTH_REFRESH_FAILURE_COOLDOWN_SECS),
    );
}

fn clear_refresh_failure(key: &str) {
    let mut map = REFRESH_FAILURE_COOLDOWN
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    map.remove(key);
}

fn parse_refresh_response(raw: &str, now: DateTime<Utc>) -> Option<RefreshedTokens> {
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    let text = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let access_token = text("access_token")?;
    let refresh_token = text("refresh_token");
    let expires_at = number(value.get("expires_in"))
        .filter(|secs| *secs > 0.0)
        .map(|secs| now + chrono::Duration::seconds(secs.floor() as i64));
    let scopes = text("scope").map(|raw_scope| {
        raw_scope
            .split_whitespace()
            .map(str::to_string)
            .collect::<Vec<_>>()
    });
    Some(RefreshedTokens {
        access_token,
        refresh_token,
        expires_at,
        scopes: scopes.filter(|list| !list.is_empty()),
    })
}

fn merge_and_write_credentials_atomically(
    path: &Path,
    expected_refresh_token: &str,
    expected_access_token: &str,
    refreshed: &RefreshedTokens,
) -> Result<ClaudeCredentials, String> {
    let raw = std::fs::read_to_string(path).map_err(|e| format!("read failed: {e}"))?;
    let current = parse_credentials(&raw)
        .ok_or_else(|| "on-disk credentials changed or became invalid".to_string())?;
    if current.refresh_token.as_deref() != Some(expected_refresh_token)
        || current.access_token != expected_access_token
    {
        return Err("on-disk credentials changed while OAuth refresh was in flight".to_string());
    }
    let mut root: Value =
        serde_json::from_str(raw.trim()).map_err(|e| format!("parse failed: {e}"))?;
    let Some(oauth) = root
        .get_mut("claudeAiOauth")
        .and_then(Value::as_object_mut)
    else {
        return Err("missing claudeAiOauth object".to_string());
    };
    oauth.insert(
        "accessToken".to_string(),
        Value::String(refreshed.access_token.clone()),
    );
    if let Some(rt) = &refreshed.refresh_token {
        oauth.insert("refreshToken".to_string(), Value::String(rt.clone()));
    }
    if let Some(exp) = refreshed.expires_at {
        oauth.insert(
            "expiresAt".to_string(),
            Value::Number(exp.timestamp_millis().into()),
        );
    } else {
        oauth.remove("expiresAt");
    }
    if let Some(scopes) = &refreshed.scopes {
        oauth.insert(
            "scopes".to_string(),
            Value::Array(scopes.iter().cloned().map(Value::String).collect()),
        );
    }
    let updated = parse_credentials(&serde_json::to_string(&root).unwrap_or_default())
        .ok_or_else(|| "refreshed credentials missing expected fields".to_string())?;
    let serialized =
        serde_json::to_string_pretty(&root).map_err(|e| format!("serialize failed: {e}"))?;

    let parent = path
        .parent()
        .ok_or_else(|| "credentials path has no parent directory".to_string())?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("temp file failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("set permissions failed: {e}"))?;
    }
    {
        use std::io::Write;
        tmp.as_file_mut()
            .write_all(serialized.as_bytes())
            .and_then(|()| tmp.as_file().sync_all())
            .map_err(|e| format!("write failed: {e}"))?;
    }
    tmp.persist(path)
        .map_err(|e| format!("persist failed: {}", e.error))?;
    Ok(updated)
}

fn build_oauth_refresh_request_body(refresh_token: &str, scopes: &[String]) -> Value {
    let mut body = serde_json::json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": OAUTH_CLIENT_ID,
    });
    let joined_scopes = scopes
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if !joined_scopes.is_empty() {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("scope".to_string(), Value::String(joined_scopes));
        }
    }
    body
}

async fn request_oauth_refresh(
    refresh_token: &str,
    scopes: &[String],
    now: DateTime<Utc>,
) -> Result<RefreshedTokens, String> {
    let body = build_oauth_refresh_request_body(refresh_token, scopes).to_string();
    let headers = [
        ("Content-Type", "application/json".to_string()),
        ("Accept", "application/json".to_string()),
        ("User-Agent", USER_AGENT.to_string()),
    ];
    let answer = http::send(
        reqwest::Method::POST,
        OAUTH_TOKEN_URL,
        OAUTH_TOKEN_HOSTS,
        &headers,
        Some(body),
        refresh_token,
        REQUEST_TIMEOUT,
    )
    .await
    .map_err(|problem| format!("{problem:?}"))?;
    if let Some(problem) = http::status_problem(&answer, refresh_token) {
        return Err(format!("{problem:?}"));
    }
    parse_refresh_response(&answer.body, now)
        .ok_or_else(|| "OAuth refresh response did not contain a valid access token".to_string())
}

async fn try_refresh_expired_credentials_with<C, CFut, F, Fut>(
    cred_path: &Path,
    expired: &ClaudeCredentials,
    now: DateTime<Utc>,
    wait: LockWait,
    mut can_refresh: C,
    exchange: F,
) -> Option<ClaudeCredentials>
where
    C: FnMut() -> CFut,
    CFut: std::future::Future<Output = bool>,
    F: FnOnce(String, Vec<String>, DateTime<Utc>) -> Fut,
    Fut: std::future::Future<Output = Result<RefreshedTokens, String>>,
{
    if expired.refresh_token.is_none() || !can_refresh().await {
        return None;
    }
    let config_dir = cred_path.parent()?.to_path_buf();
    let mut lock_guard = None;
    for attempt in 0..wait.attempts {
        let dir = config_dir.clone();
        let acquired = tokio::task::spawn_blocking(move || match RefreshLockGuard::try_acquire(&dir) {
            Ok(Some(guard)) => Ok(Some(guard)),
            Ok(None) => {
                if try_reclaim_abandoned_lock(&dir, wait.stale_ttl, wait.pid_probe) {
                    RefreshLockGuard::try_acquire(&dir)
                } else {
                    Ok(None)
                }
            }
            Err(err) => Err(err),
        })
        .await
        .ok()?;
        match acquired {
            Ok(Some(guard)) => {
                lock_guard = Some(guard);
                break;
            }
            Ok(None) => {
                if attempt + 1 < wait.attempts {
                    tokio::time::sleep(wait.step).await;
                    if let Some(fresh) = read_credentials_from_file(cred_path).await {
                        if fresh.expires_at.is_none_or(|at| at > now) {
                            return Some(fresh);
                        }
                    }
                }
            }
            Err(_) => return None,
        }
    }
    let Some(guard) = lock_guard else {
        return read_credentials_from_file(cred_path)
            .await
            .filter(|fresh| fresh.expires_at.is_none_or(|at| at > now));
    };

    let result = async {
        let latest = read_credentials_from_file(cred_path).await?;
        if latest.expires_at.is_none_or(|at| at > now) {
            return Some(latest);
        }
        if !can_refresh().await {
            return None;
        }
        let expected_access_token = latest.access_token;
        let scopes = latest.scopes;
        let refresh_token = latest.refresh_token?;
        let cooldown_key = digest(&[
            "claude-refresh-fail",
            &cred_path.to_string_lossy(),
            &refresh_token,
        ]);
        if is_refresh_cooled_down(&cooldown_key, now) {
            return None;
        }

        match exchange(refresh_token.clone(), scopes, now).await {
            Ok(tokens) => {
                let write_path = cred_path.to_path_buf();
                let write_refresh_token = refresh_token.clone();
                let write_expected_access = expected_access_token.clone();
                let merged = tokio::task::spawn_blocking(move || {
                    merge_and_write_credentials_atomically(
                        &write_path,
                        &write_refresh_token,
                        &write_expected_access,
                        &tokens,
                    )
                })
                .await
                .map_err(|err| format!("failed to join credential write task: {err}"))
                .and_then(|res| res);
                match merged {
                    Ok(updated) => {
                        clear_refresh_failure(&cooldown_key);
                        tracing::info!(
                            target: "codeg_lib::usage_limits::sources::claude",
                            "refreshed expired Claude OAuth token"
                        );
                        Some(updated)
                    }
                    Err(err) => {
                        record_refresh_failure(&cooldown_key, now);
                        tracing::warn!(
                            target: "codeg_lib::usage_limits::sources::claude",
                            error = %err,
                            "failed to persist refreshed Claude OAuth token"
                        );
                        None
                    }
                }
            }
            Err(err) => {
                record_refresh_failure(&cooldown_key, now);
                tracing::warn!(
                    target: "codeg_lib::usage_limits::sources::claude",
                    error = %err,
                    "Claude OAuth token refresh failed"
                );
                None
            }
        }
    }
    .await;

    let _ = tokio::task::spawn_blocking(move || drop(guard)).await;
    result
}

/// The account a login belongs to, from Claude Code's global config.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaudeAccount {
    pub email: Option<String>,
    pub account_uuid: Option<String>,
    pub organization_uuid: Option<String>,
}

pub fn parse_account(raw: &str) -> ClaudeAccount {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return ClaudeAccount::default();
    };
    let Some(account) = value.get("oauthAccount") else {
        return ClaudeAccount::default();
    };
    let text = |key: &str| {
        account
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    ClaudeAccount {
        email: text("emailAddress"),
        account_uuid: text("accountUuid"),
        organization_uuid: text("organizationUuid"),
    }
}

async fn read_account(path: &Path) -> ClaudeAccount {
    match tokio::fs::read_to_string(path).await {
        Ok(raw) => parse_account(&raw),
        Err(_) => ClaudeAccount::default(),
    }
}

/// The identity figures belong to: the account and organization when Claude
/// Code recorded them — stable across the CLI's own token refreshes — else
/// the refresh token.
pub fn fingerprint_of(credentials: &ClaudeCredentials, account: &ClaudeAccount) -> String {
    match (&account.account_uuid, &account.organization_uuid) {
        (Some(account), organization) => digest(&[
            "claude-account",
            account,
            organization.as_deref().unwrap_or(""),
        ]),
        (None, _) => digest(&[
            "claude-token",
            credentials
                .refresh_token
                .as_deref()
                .unwrap_or(&credentials.access_token),
        ]),
    }
}

/// Local-only metadata read from disk/keychain without sending any HTTP request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalClaudeMeta {
    pub fingerprint: Option<String>,
    pub account_label: Option<String>,
    pub plan_label: Option<String>,
    pub token_valid: bool,
}

/// Reads the login fingerprint, labels, and token expiry locally so passive
/// session streams can hydrate cold reports without calling `/api/oauth/usage`.
pub async fn read_local_metadata(
    location: &ClaudeLocation,
    now: DateTime<Utc>,
) -> LocalClaudeMeta {
    let Some(credentials) = read_credentials(location).await else {
        return LocalClaudeMeta::default();
    };
    let account = read_account(&location.global_config).await;
    LocalClaudeMeta {
        fingerprint: Some(fingerprint_of(&credentials, &account)),
        account_label: account.email,
        plan_label: plan_label(
            credentials.subscription_type.as_deref(),
            credentials.rate_limit_tier.as_deref(),
        ),
        token_valid: credentials.expires_at.is_none_or(|at| at > now),
    }
}

/// The fingerprint of the login at `location` now, for a session that is
/// about to report figures of its own (plan §8).
pub async fn current_fingerprint(location: &ClaudeLocation) -> Option<String> {
    let credentials = read_credentials(location).await?;
    let account = read_account(&location.global_config).await;
    Some(fingerprint_of(&credentials, &account))
}

/// "Max 5x" from `max` and `default_claude_max_5x`.
pub fn plan_label(
    subscription_type: Option<&str>,
    rate_limit_tier: Option<&str>,
) -> Option<String> {
    let label = title_case(subscription_type?)?;
    let tier = rate_limit_tier
        .and_then(|tier| tier.rsplit('_').next())
        .filter(|tier| {
            tier.len() >= 2
                && tier.ends_with(['x', 'X'])
                && tier[..tier.len() - 1].bytes().all(|b| b.is_ascii_digit())
        });
    Some(match tier {
        Some(tier) => format!("{label} {tier}"),
        None => label,
    })
}

pub async fn fetch(location: &ClaudeLocation, now: DateTime<Utc>) -> Attempt {
    let attempt = read_once(location, now).await;
    // Signed in to another account while the request was out: whatever came
    // back — figures or a failure — is the old login's, and is not kept
    // under the new one.
    if attempt.fingerprint.is_some() {
        let now_fingerprint = current_fingerprint(location).await;
        if now_fingerprint != attempt.fingerprint {
            // The endpoint's wait is the location's, whoever is signed in.
            let (retry_after_secs, claude_rate_limited) = match &attempt.result {
                Err(failure) => (failure.retry_after_secs, failure.claude_rate_limited),
                Ok(_) => (0, false),
            };
            return Attempt {
                fingerprint: now_fingerprint,
                result: Err(Failure {
                    problem: UsageProblem::Failed {
                        message: "the sign-in changed during the read".into(),
                    },
                    retry_after_secs,
                    claude_rate_limited,
                }),
            };
        }
    }
    attempt
}

async fn read_once(location: &ClaudeLocation, now: DateTime<Utc>) -> Attempt {
    let Some((mut credentials, origin)) = read_credentials_with_origin(location).await else {
        return Attempt {
            fingerprint: None,
            result: Err(Failure::new(UsageProblem::NotSignedIn)),
        };
    };
    let account = read_account(&location.global_config).await;
    if credentials.expires_at.is_some_and(|at| at <= now) {
        if let CredentialOrigin::File(cred_path) = &origin {
            if credentials.refresh_token.is_some() {
                if let Some(refreshed) = try_refresh_expired_credentials_with(
                    cred_path,
                    &credentials,
                    now,
                    LockWait::default(),
                    || async {
                        !crate::usage_limits::service::has_active_claude_session()
                            && !has_running_claude_process().await
                    },
                    |rt, scopes, t| async move { request_oauth_refresh(&rt, &scopes, t).await },
                )
                .await
                {
                    credentials = refreshed;
                }
            }
        }
    }
    let fingerprint = Some(fingerprint_of(&credentials, &account));
    if credentials.expires_at.is_some_and(|at| at <= now) {
        return Attempt {
            fingerprint,
            result: Err(Failure::new(UsageProblem::Expired {
                expires_at: credentials.expires_at,
                refreshed_by: AgentType::ClaudeCode,
            })),
        };
    }
    let result = query_usage(&credentials.access_token, now)
        .await
        .map(|figures| Fetched {
            figures,
            account_label: account.email.clone(),
            plan_label: plan_label(
                credentials.subscription_type.as_deref(),
                credentials.rate_limit_tier.as_deref(),
            ),
        });
    Attempt {
        fingerprint,
        result,
    }
}

/// The OAuth usage endpoint with `token`, answered as figures. Shared with
/// Pi, whose Anthropic sign-in asks the same endpoint.
pub(crate) async fn query_usage(token: &str, now: DateTime<Utc>) -> Result<UsageFigures, Failure> {
    let headers = [
        ("Authorization", format!("Bearer {token}")),
        ("anthropic-beta", OAUTH_BETA.to_string()),
        ("Accept", "application/json".to_string()),
        ("Content-Type", "application/json".to_string()),
        ("User-Agent", USER_AGENT.to_string()),
    ];
    let answer = http::get(USAGE_URL, HOSTS, &headers, token, REQUEST_TIMEOUT)
        .await
        .map_err(Failure::new)?;
    if answer.status == 429 {
        let retry_after_secs = http::retry_after_secs(answer.retry_after.as_deref(), now);
        let body_excerpt = http::excerpt(&http::redact(&answer.body, token));
        tracing::warn!(
            target: "codeg_lib::usage_limits::sources::claude",
            status = answer.status,
            retry_after = ?answer.retry_after,
            retry_after_secs,
            body_excerpt = ?body_excerpt,
            "Claude OAuth usage endpoint returned 429"
        );
        return Err(Failure {
            problem: UsageProblem::Failed {
                message: "rate limited".into(),
            },
            retry_after_secs,
            claude_rate_limited: true,
        });
    }
    if let Some(problem) = http::status_problem(&answer, token) {
        return Err(Failure::new(problem));
    }
    serde_json::from_str::<Value>(&answer.body)
        .map(|body| parse_usage(&body))
        .map_err(|_| Failure::failed("the usage endpoint did not answer JSON"))
}

/// Fold a name into an id fragment: `Claude Opus` → `claude_opus`.
pub fn normalize_name(name: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for ch in name.trim().chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            if gap && !out.is_empty() {
                out.push('_');
            }
            gap = false;
            out.push(ch);
        } else {
            gap = true;
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dimension {
    Model,
    Surface,
}

#[derive(Debug, Clone)]
struct Scoped {
    dimension: Dimension,
    id: Option<String>,
    name: String,
    used: Option<f64>,
    resets_at: Option<DateTime<Utc>>,
}

fn same_limit(a: &Scoped, b: &Scoped) -> bool {
    if a.dimension != b.dimension {
        return false;
    }
    match (&a.id, &b.id) {
        (Some(x), Some(y)) => x == y,
        _ => normalize_name(&a.name) == normalize_name(&b.name),
    }
}

/// A plain window (`five_hour`, `seven_day`, `seven_day_opus`): `utilization`
/// is a percentage here, unlike the session stream's fraction.
fn window_used(value: &Value) -> Option<f64> {
    number(value.get("utilization")).or_else(|| number(value.get("used_percentage")))
}

fn base_window(
    id: &str,
    kind: WindowKind,
    label: &str,
    mins: u32,
    value: &Value,
) -> Option<UsageWindow> {
    Some(UsageWindow {
        id: id.to_string(),
        kind,
        label: label.to_string(),
        scope_label: None,
        used_percent: clamp_percent(window_used(value)?),
        resets_at: time(value.get("resets_at")),
        duration_mins: Some(mins),
        model_scope: Vec::new(),
    })
}

fn scoped_limits(body: &Value) -> Vec<Scoped> {
    let mut limits: Vec<Scoped> = Vec::new();
    for (field, name) in [("seven_day_opus", "Opus"), ("seven_day_sonnet", "Sonnet")] {
        if let Some(value) = body.get(field).filter(|v| v.is_object()) {
            limits.push(Scoped {
                dimension: Dimension::Model,
                id: None,
                name: name.to_string(),
                used: window_used(value),
                resets_at: time(value.get("resets_at")),
            });
        }
    }
    // `limits[]` entries one at a time: a malformed one is skipped, not fatal.
    for entry in body
        .get("limits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if entry.get("kind").and_then(Value::as_str) != Some("weekly_scoped") {
            continue;
        }
        let Some(scope) = entry.get("scope") else {
            continue;
        };
        let found = [("model", Dimension::Model), ("surface", Dimension::Surface)]
            .into_iter()
            .find_map(|(key, dimension)| {
                let label = scope.get(key).filter(|v| v.is_object())?;
                let id = label
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
                let name = label
                    .get("display_name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
                    .or_else(|| id.clone())?;
                Some((dimension, id, name))
            });
        let Some((dimension, id, name)) = found else {
            continue;
        };
        let scoped = Scoped {
            dimension,
            id,
            name,
            used: number(entry.get("percent")),
            resets_at: time(entry.get("resets_at")),
        };
        // The `limits[]` shape wins on identity; each value falls back to the
        // legacy twin it replaces.
        match limits.iter().position(|known| same_limit(known, &scoped)) {
            Some(index) => {
                let twin = limits[index].clone();
                limits[index] = Scoped {
                    used: scoped.used.or(twin.used),
                    resets_at: scoped.resets_at.or(twin.resets_at),
                    ..scoped
                };
            }
            None => limits.push(scoped),
        }
    }
    limits
}

/// Money as `{amount_minor, currency, exponent}` (`spend`) in major units.
fn money(value: Option<&Value>) -> Option<(f64, Option<String>)> {
    let value = value?;
    if let Some(plain) = value.as_f64() {
        return Some((plain, None));
    }
    let minor = number(value.get("amount_minor"))?;
    let exponent = number(value.get("exponent")).unwrap_or(2.0);
    if exponent.fract() != 0.0 || !(0.0..=6.0).contains(&exponent) {
        return None;
    }
    let currency = value
        .get("currency")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string);
    Some((minor / 10f64.powi(exponent as i32), currency))
}

struct Spend {
    enabled: bool,
    spent: Option<f64>,
    limit: Option<f64>,
    percent: Option<f64>,
    currency: String,
}

/// orca `claude-usage-credits.ts`: the `spend` object, else the older
/// `extra_usage` whose amounts are minor units at `decimal_places`.
fn spend(body: &Value) -> Option<Spend> {
    if let Some(spend) = body.get("spend").filter(|v| v.is_object()) {
        let spent = money(spend.get("used"));
        let limit = money(spend.get("limit"))
            .or_else(|| money(spend.get("cap").and_then(|cap| cap.get("money"))));
        if let Some((limit_amount, limit_currency)) = limit {
            let spent_amount = spent.as_ref().map(|(amount, _)| *amount);
            let percent = number(spend.get("percent"))
                .map(clamp_percent)
                .or(match spent_amount {
                    Some(used) if limit_amount > 0.0 => {
                        Some(clamp_percent(used / limit_amount * 100.0))
                    }
                    _ => None,
                });
            let currency = spent
                .and_then(|(_, currency)| currency)
                .or(limit_currency)
                .unwrap_or_else(|| "USD".to_string());
            return Some(Spend {
                enabled: spend.get("enabled").and_then(Value::as_bool) == Some(true),
                spent: spent_amount,
                limit: Some(limit_amount),
                percent,
                currency,
            });
        }
    }
    let extra = body.get("extra_usage").filter(|v| v.is_object())?;
    let exponent = number(extra.get("decimal_places")).unwrap_or(2.0);
    if exponent.fract() != 0.0 || !(0.0..=6.0).contains(&exponent) {
        return None;
    }
    let scale = 10f64.powi(exponent as i32);
    let limit = number(extra.get("monthly_limit")).map(|minor| minor / scale)?;
    let spent = number(extra.get("used_credits")).map(|minor| minor / scale);
    let percent = match spent {
        Some(used) if limit > 0.0 => Some(clamp_percent(used / limit * 100.0)),
        _ => None,
    };
    Some(Spend {
        enabled: extra.get("is_enabled").and_then(Value::as_bool) == Some(true),
        spent,
        limit: Some(limit),
        percent,
        currency: extra
            .get("currency")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .unwrap_or("USD")
            .to_string(),
    })
}

/// The figures in one answer of the usage endpoint.
pub fn parse_usage(body: &Value) -> UsageFigures {
    let mut windows = Vec::new();
    if let Some(window) = body
        .get("five_hour")
        .and_then(|v| base_window("five_hour", WindowKind::Session, "Session", 300, v))
    {
        windows.push(window);
    }
    if let Some(window) = body
        .get("seven_day")
        .and_then(|v| base_window("weekly", WindowKind::Weekly, "Weekly", 10_080, v))
    {
        windows.push(window);
    }
    let mut taken: Vec<String> = windows.iter().map(|w| w.id.clone()).collect();
    for limit in scoped_limits(body) {
        let Some(used) = limit.used else { continue };
        let prefix = match limit.dimension {
            Dimension::Model => "weekly_model",
            Dimension::Surface => "weekly_surface",
        };
        let fragment = limit
            .id
            .clone()
            .unwrap_or_else(|| normalize_name(&limit.name));
        let mut id = format!("{prefix}:{fragment}");
        let mut suffix = 2;
        while taken.contains(&id) {
            id = format!("{prefix}:{fragment}_{suffix}");
            suffix += 1;
        }
        taken.push(id.clone());
        windows.push(UsageWindow {
            id,
            kind: WindowKind::Weekly,
            label: format!("Weekly · {}", limit.name),
            scope_label: Some(limit.name.clone()),
            used_percent: clamp_percent(used),
            resets_at: limit.resets_at,
            duration_mins: Some(10_080),
            // A surface limit meters an entry point, not a model: it never
            // stands for the model the user is on (plan §8).
            model_scope: match limit.dimension {
                Dimension::Model => vec![normalize_name(&limit.name)],
                Dimension::Surface => Vec::new(),
            },
        });
    }
    let mut balances = Vec::new();
    if let Some(spend) = spend(body).filter(|spend| spend.enabled) {
        // A cap of zero is "no extra usage allowed": no percentage of it.
        if let (Some(percent), Some(limit)) = (spend.percent, spend.limit) {
            if limit > 0.0 {
                windows.push(UsageWindow {
                    id: "monthly_spend".into(),
                    kind: WindowKind::Monthly,
                    label: "Monthly spend".into(),
                    scope_label: None,
                    used_percent: percent,
                    resets_at: None,
                    duration_mins: Some(43_200),
                    model_scope: Vec::new(),
                });
            }
        }
        let mut balance = UsageBalance::new(
            "extra_usage",
            "Extra usage",
            BalanceUnit::Currency(spend.currency.to_ascii_uppercase()),
        );
        balance.used = spend.spent;
        balance.limit = spend.limit;
        balance.remaining = match (spend.spent, spend.limit) {
            (Some(used), Some(limit)) => Some((limit - used).max(0.0)),
            _ => None,
        };
        balances.push(balance);
    }
    UsageFigures {
        windows,
        balances,
        reset_credits: None,
    }
}

/// A window from the session stream's `SDKRateLimitInfo`
/// (`_meta["_claude/rateLimit"]` of a `usage_update`, or the `rateLimit` of a
/// prompt that failed with `errorKind: "rate_limit"`). `utilization` is a
/// fraction there. Overage buckets are left out, as t3code leaves them.
pub fn stream_window(info: &Value) -> Option<UsageWindow> {
    let kind = info.get("rateLimitType").and_then(Value::as_str)?;
    let (id, window_kind, label, mins, scope): (&str, _, &str, u32, Option<&str>) = match kind {
        "five_hour" => ("five_hour", WindowKind::Session, "Session", 300, None),
        "seven_day" => ("weekly", WindowKind::Weekly, "Weekly", 10_080, None),
        "seven_day_opus" => (
            "weekly_model:opus",
            WindowKind::Weekly,
            "Weekly · Opus",
            10_080,
            Some("Opus"),
        ),
        "seven_day_sonnet" => (
            "weekly_model:sonnet",
            WindowKind::Weekly,
            "Weekly · Sonnet",
            10_080,
            Some("Sonnet"),
        ),
        _ => return None,
    };
    let rejected = info.get("status").and_then(Value::as_str) == Some("rejected");
    let used = match number(info.get("utilization")) {
        Some(fraction) => clamp_percent(fraction * 100.0),
        None if rejected => 100.0,
        None => return None,
    };
    // Turned away: the window is spent, whatever the rounded figure says.
    let used = if rejected { used.max(100.0) } else { used };
    Some(UsageWindow {
        id: id.to_string(),
        kind: window_kind,
        label: label.to_string(),
        scope_label: scope.map(str::to_string),
        used_percent: clamp_percent(used),
        resets_at: number(info.get("resetsAt")).and_then(super::epoch),
        duration_mins: Some(mins),
        model_scope: scope.map(|s| vec![normalize_name(s)]).unwrap_or_default(),
    })
}

/// The windows of an ACP `quota/status_update` (claude-agent-acp 0.117.0,
/// #1802, the RFD's `unstable_quota`): `{pools: [{poolId, label, state,
/// meters: [{meterId, label, usedPercent?, window?, resetsAt?, status?}]}]}`.
///
/// The adapter builds it from Claude Code's `rate_limit_event`s and the
/// `/usage` read it runs through a live session after each of them, so unlike
/// one event it carries the usage of every window. Its ids are fixed by the
/// adapter (`src/quota-status.ts`): pool `plan` holds the meters `five_hour`
/// and `seven_day`; each model's weekly window is pool
/// `seven_day_<model slug>`, labelled `"<model> weekly"`, with the meter
/// `seven_day`. They map onto the windows [`parse_usage`] and
/// [`stream_window`] name. `seven_day_overage_included` and the `extra_usage`
/// pool have no window of codeg's and are left out; the usage endpoint reports
/// the spend. `usedPercent` is a percentage with one decimal; a meter whose
/// `status` is `exceeded` is spent whatever the figure says, as a rejected
/// event is.
pub fn quota_windows(status: &Value) -> Vec<UsageWindow> {
    let mut windows = Vec::new();
    for pool in status
        .get("pools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(pool_id) = pool.get("poolId").and_then(Value::as_str) else {
            continue;
        };
        for meter in pool
            .get("meters")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let meter_id = meter.get("meterId").and_then(Value::as_str);
            let (id, kind, label, mins, scope) = match (pool_id, meter_id) {
                ("plan", Some("five_hour")) => (
                    "five_hour".to_string(),
                    WindowKind::Session,
                    "Session".to_string(),
                    300,
                    None,
                ),
                ("plan", Some("seven_day")) => (
                    "weekly".to_string(),
                    WindowKind::Weekly,
                    "Weekly".to_string(),
                    10_080,
                    None,
                ),
                (model_pool, Some("seven_day")) if model_pool.starts_with("seven_day_") => {
                    let Some(model) = pool
                        .get("label")
                        .and_then(Value::as_str)
                        .and_then(|label| label.trim().strip_suffix(" weekly"))
                        .map(str::trim)
                        .filter(|model| !model.is_empty())
                    else {
                        continue;
                    };
                    (
                        format!("weekly_model:{}", normalize_name(model)),
                        WindowKind::Weekly,
                        format!("Weekly · {model}"),
                        10_080,
                        Some(model.to_string()),
                    )
                }
                _ => continue,
            };
            let exceeded = meter.get("status").and_then(Value::as_str) == Some("exceeded");
            let used = match number(meter.get("usedPercent")) {
                Some(percent) if exceeded => percent.max(100.0),
                Some(percent) => percent,
                None if exceeded => 100.0,
                None => continue,
            };
            windows.push(UsageWindow {
                id,
                kind,
                label,
                model_scope: scope.iter().map(|s| normalize_name(s)).collect(),
                scope_label: scope,
                used_percent: clamp_percent(used),
                resets_at: time(meter.get("resetsAt")),
                duration_mins: Some(mins),
            });
        }
    }
    windows
}

/// Balances and optional `monthly_spend` window carried inside the
/// `extra_usage` pool of a Claude ACP `quota/status_update`.
pub fn quota_balances(status: &Value) -> (Vec<UsageBalance>, Option<UsageWindow>) {
    let mut balances = Vec::new();
    let mut spend_window = None;
    for pool in status
        .get("pools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if pool.get("poolId").and_then(Value::as_str) != Some("extra_usage") {
            continue;
        }
        for meter in pool
            .get("meters")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if meter.get("meterId").and_then(Value::as_str) != Some("monthly_cap") {
                continue;
            }
            let used = number(meter.get("used"));
            let limit = number(meter.get("limit"));
            let unit = meter
                .get("unit")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "USD".to_string());
            if used.is_some() || limit.is_some() {
                let mut balance =
                    UsageBalance::new("extra_usage", "Extra usage", BalanceUnit::Currency(unit));
                balance.used = used;
                balance.limit = limit;
                balance.remaining = match (used, limit) {
                    (Some(u), Some(l)) => Some((l - u).max(0.0)),
                    _ => None,
                };
                balances.push(balance);
            }
            let exceeded = meter.get("status").and_then(Value::as_str) == Some("exceeded");
            let pct = match (number(meter.get("usedPercent")), used, limit) {
                (Some(p), _, _) => Some(if exceeded { p.max(100.0) } else { p }),
                (None, Some(u), Some(l)) if l > 0.0 => {
                    let p = u / l * 100.0;
                    Some(if exceeded { p.max(100.0) } else { p })
                }
                (None, _, _) if exceeded => Some(100.0),
                _ => None,
            };
            if let Some(pct) = pct {
                if limit.is_none_or(|l| l > 0.0) || exceeded {
                    spend_window = Some(UsageWindow {
                        id: "monthly_spend".into(),
                        kind: WindowKind::Monthly,
                        label: "Monthly spend".into(),
                        scope_label: None,
                        used_percent: clamp_percent(pct),
                        resets_at: time(meter.get("resetsAt")),
                        duration_mins: Some(43_200),
                        model_scope: Vec::new(),
                    });
                }
            }
        }
    }
    (balances, spend_window)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keychain_names_follow_claude_code() {
        assert_eq!(keychain_service(None), "Claude Code-credentials");
        assert_eq!(keychain_service(Some("")), "Claude Code-credentials");
        // Same vectors as paseo's tests (sha256 hex, first 8).
        assert_eq!(
            keychain_service(Some("/fixture/work")),
            "Claude Code-credentials-84f4a13a"
        );
        assert_eq!(
            keychain_service(Some("/fixture/secure-storage")),
            "Claude Code-credentials-4c089723"
        );
        // NFC: a decomposed é hashes like the composed one.
        assert_eq!(
            keychain_service(Some("/caf\u{0065}\u{0301}")),
            keychain_service(Some("/caf\u{00e9}"))
        );
        assert_eq!(keychain_account(Some("alice.b-c_1")), "alice.b-c_1");
        assert_eq!(keychain_account(Some("a b")), "claude-code-user");
        assert_eq!(keychain_account(None), "claude-code-user");
    }

    #[test]
    fn credentials_and_plan_labels_parse() {
        let raw = r#"{"claudeAiOauth":{"accessToken":"at","refreshToken":"rt","expiresAt":1800000000000,"scopes":["user:profile"," user:inference ",""],"subscriptionType":"max","rateLimitTier":"default_claude_max_5x"}}"#;
        let credentials = parse_credentials(raw).unwrap();
        assert_eq!(credentials.access_token, "at");
        assert_eq!(credentials.expires_at.unwrap().timestamp(), 1_800_000_000);
        assert_eq!(
            credentials.scopes,
            vec!["user:profile".to_string(), "user:inference".to_string()]
        );
        assert_eq!(
            parse_credentials(r#"{"claudeAiOauth":{"accessToken":"at"}}"#)
                .unwrap()
                .scopes,
            Vec::<String>::new()
        );
        assert_eq!(
            plan_label(
                credentials.subscription_type.as_deref(),
                credentials.rate_limit_tier.as_deref()
            )
            .as_deref(),
            Some("Max 5x")
        );
        assert_eq!(
            plan_label(Some("pro"), Some("default_claude_ai")).as_deref(),
            Some("Pro")
        );
        assert_eq!(plan_label(None, Some("x")), None);
        assert!(parse_credentials(r#"{"claudeAiOauth":{}}"#).is_none());
        assert!(parse_credentials("not json").is_none());
    }

    #[test]
    fn the_account_identity_outlives_a_token_refresh() {
        let account = parse_account(
            r#"{"oauthAccount":{"emailAddress":"a@example.com","accountUuid":"u1","organizationUuid":"o1"},"projects":{}}"#,
        );
        assert_eq!(account.email.as_deref(), Some("a@example.com"));
        let creds = |token: &str| ClaudeCredentials {
            access_token: token.into(),
            refresh_token: Some(format!("r-{token}")),
            expires_at: None,
            scopes: Vec::new(),
            subscription_type: None,
            rate_limit_tier: None,
        };
        assert_eq!(
            fingerprint_of(&creds("one"), &account),
            fingerprint_of(&creds("two"), &account)
        );
        let other = ClaudeAccount {
            account_uuid: Some("u2".into()),
            ..account.clone()
        };
        assert_ne!(
            fingerprint_of(&creds("one"), &account),
            fingerprint_of(&creds("one"), &other)
        );
        // Without a recorded account the token stands in.
        let none = ClaudeAccount::default();
        assert_ne!(
            fingerprint_of(&creds("one"), &none),
            fingerprint_of(&creds("two"), &none)
        );
    }

    #[test]
    fn usage_maps_windows_scopes_and_spend() {
        let body: Value = serde_json::from_str(include_str!("fixtures/claude_usage.json")).unwrap();
        let figures = parse_usage(&body);
        let ids: Vec<&str> = figures.windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "five_hour",
                "weekly",
                "weekly_model:opus",
                "weekly_surface:claude_code",
                "monthly_spend"
            ]
        );
        let five = &figures.windows[0];
        assert_eq!(five.used_percent, 62.0);
        assert_eq!(five.kind, WindowKind::Session);
        assert_eq!(
            five.resets_at.unwrap().timestamp(),
            DateTime::parse_from_rfc3339("2026-12-06T09:00:00Z")
                .unwrap()
                .timestamp()
        );
        // The `limits[]` entry replaces the legacy Opus key, keeping its reset.
        let opus = &figures.windows[2];
        assert_eq!(opus.used_percent, 71.0);
        assert_eq!(opus.model_scope, vec!["opus".to_string()]);
        assert!(opus.resets_at.is_some());
        // A surface is never a model scope.
        assert!(figures.windows[3].model_scope.is_empty());
        // Spend in minor units at the reported exponent.
        let spend = &figures.windows[4];
        assert!((spend.used_percent - 24.8).abs() < 1e-9);
        let balance = &figures.balances[0];
        assert_eq!(balance.unit, BalanceUnit::Currency("USD".into()));
        assert!((balance.used.unwrap() - 12.4).abs() < 1e-9);
        assert_eq!(balance.limit, Some(50.0));
    }

    #[test]
    fn legacy_extra_usage_uses_its_decimal_places_and_a_zero_cap_has_no_percent() {
        let body = json!({
            "extra_usage": {"is_enabled": true, "monthly_limit": 5000, "used_credits": 1240, "currency": "usd", "decimal_places": 2}
        });
        let figures = parse_usage(&body);
        assert_eq!(figures.windows.len(), 1);
        assert!((figures.windows[0].used_percent - 24.8).abs() < 1e-9);
        assert!((figures.balances[0].used.unwrap() - 12.4).abs() < 1e-9);
        let zero =
            json!({"extra_usage": {"is_enabled": true, "monthly_limit": 0, "used_credits": 0}});
        let figures = parse_usage(&zero);
        assert!(figures.windows.is_empty());
        assert_eq!(figures.balances[0].limit, Some(0.0));
        let off =
            json!({"extra_usage": {"is_enabled": false, "monthly_limit": 5000, "used_credits": 1}});
        assert!(parse_usage(&off).is_empty());
    }

    #[test]
    fn a_malformed_entry_does_not_take_the_rest_down() {
        let body = json!({
            "five_hour": {"utilization": "bad"},
            "seven_day": {"utilization": 10, "resets_at": null},
            "limits": [{"kind": "weekly_scoped"}, 7, {"kind": "weekly_scoped", "percent": 5, "scope": {"model": {"display_name": "Fable"}}}]
        });
        let ids: Vec<String> = parse_usage(&body)
            .windows
            .into_iter()
            .map(|w| w.id)
            .collect();
        assert_eq!(ids, ["weekly", "weekly_model:fable"]);
    }

    #[test]
    fn stream_info_is_a_fraction_and_rejected_means_spent() {
        let window = stream_window(&json!({
            "status": "allowed_warning", "rateLimitType": "five_hour", "utilization": 0.83, "resetsAt": 1800000000
        }))
        .unwrap();
        assert_eq!(window.id, "five_hour");
        assert!((window.used_percent - 83.0).abs() < 1e-9);
        assert_eq!(window.resets_at.unwrap().timestamp(), 1_800_000_000);
        let rejected = stream_window(&json!({
            "status": "rejected", "rateLimitType": "seven_day_opus", "resetsAt": 1800000000
        }))
        .unwrap();
        assert_eq!(rejected.id, "weekly_model:opus");
        assert_eq!(rejected.used_percent, 100.0);
        assert!(stream_window(&json!({"rateLimitType": "overage", "utilization": 0.5})).is_none());
        assert!(
            stream_window(&json!({"status": "allowed", "rateLimitType": "five_hour"})).is_none()
        );
    }

    /// A `quota/status_update` in the shape claude-agent-acp 0.117.0's own
    /// tests pin (`src/tests/quota-status.test.ts`): the plan's windows, a
    /// model's weekly window, and the pools codeg has no window for.
    #[test]
    fn quota_snapshot_maps_onto_the_usage_windows() {
        let windows = quota_windows(&json!({"pools": [
            {"poolId": "plan", "label": "Plan usage", "state": "available", "meters": [
                {"meterId": "five_hour", "label": "5-hour limit", "usedPercent": 10,
                 "window": "PT5H", "status": "ok"},
                {"meterId": "seven_day", "label": "Weekly limit", "usedPercent": 44.8,
                 "window": "P7D", "resetsAt": "2023-11-14T22:13:20.000Z", "status": "ok"},
                {"meterId": "seven_day_overage_included", "label": "Weekly limit (overage included)",
                 "usedPercent": 50, "window": "P7D"}
            ]},
            {"poolId": "seven_day_fable", "label": "Fable weekly", "state": "exhausted", "meters": [
                {"meterId": "seven_day", "label": "Weekly limit", "usedPercent": 99.6,
                 "window": "P7D", "resetsAt": "2023-11-14T22:13:20.000Z", "status": "exceeded"}
            ]},
            {"poolId": "seven_day_claude_opus", "label": "Claude Opus weekly", "state": "available",
             "meters": [{"meterId": "seven_day", "label": "Weekly limit", "window": "P7D"}]},
            {"poolId": "extra_usage", "label": "Extra usage", "state": "available", "meters": [
                {"meterId": "monthly_cap", "label": "Monthly spend limit", "usedPercent": 25,
                 "used": 12.4, "limit": 50, "unit": "USD"}
            ]},
            {"poolId": "extra_usage", "label": "Extra usage", "state": "unavailable", "meters": []}
        ]}));
        type Row<'a> = (&'a str, f64, Option<i64>, Option<&'a str>, Vec<String>);
        let rows: Vec<Row> = windows
            .iter()
            .map(|w| {
                (
                    w.id.as_str(),
                    w.used_percent,
                    w.resets_at.map(|t| t.timestamp()),
                    w.scope_label.as_deref(),
                    w.model_scope.clone(),
                )
            })
            .collect();
        assert_eq!(
            rows,
            vec![
                ("five_hour", 10.0, None, None, vec![]),
                ("weekly", 44.8, Some(1_700_000_000), None, vec![]),
                // Spent: the integer read said 100, which is what `exceeded` means.
                (
                    "weekly_model:fable",
                    100.0,
                    Some(1_700_000_000),
                    Some("Fable"),
                    vec!["fable".to_string()]
                ),
            ]
        );
        assert_eq!(windows[2].label, "Weekly · Fable");
        assert_eq!(windows[2].kind, WindowKind::Weekly);
        assert_eq!(windows[0].duration_mins, Some(300));
        assert!(quota_windows(&json!({"pools": []})).is_empty());
        assert!(quota_windows(&json!({"pools": "none"})).is_empty());
        assert!(quota_windows(&json!({})).is_empty());
    }

    fn write_sample_credentials_file(
        dir: &Path,
        access_token: &str,
        refresh_token: &str,
        expires_at_ms: i64,
    ) -> PathBuf {
        let path = dir.join(".credentials.json");
        let payload = json!({
            "claudeAiOauth": {
                "accessToken": access_token,
                "refreshToken": refresh_token,
                "expiresAt": expires_at_ms,
                "scopes": ["user:profile", "user:inference"],
                "subscriptionType": "max",
                "rateLimitTier": "default_claude_max_5x"
            },
            "mcpOAuth": {
                "preserved": true
            }
        });
        std::fs::write(&path, serde_json::to_string_pretty(&payload).unwrap()).unwrap();
        path
    }

    #[test]
    fn parse_refresh_response_parses_tokens_and_rejects_empty_access_token() {
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let parsed = parse_refresh_response(
            r#"{"access_token":"new-acc","refresh_token":"new-rt","expires_in":28800,"scope":"user:profile user:inference"}"#,
            now,
        )
        .unwrap();
        assert_eq!(parsed.access_token, "new-acc");
        assert_eq!(parsed.refresh_token.as_deref(), Some("new-rt"));
        assert_eq!(parsed.expires_at.unwrap().timestamp(), 1_800_028_800);
        assert_eq!(
            parsed.scopes,
            Some(vec!["user:profile".to_string(), "user:inference".to_string()])
        );
        assert!(parse_refresh_response(r#"{"access_token":"   "}"#, now).is_none());
    }

    #[test]
    fn merge_and_write_credentials_atomically_preserves_metadata_and_unknown_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_sample_credentials_file(dir.path(), "old-acc", "old-rt", 1_700_000_000_000);
        let refreshed = RefreshedTokens {
            access_token: "fresh-acc".into(),
            refresh_token: Some("fresh-rt".into()),
            expires_at: Some(DateTime::from_timestamp(1_800_028_800, 0).unwrap()),
            scopes: None,
        };
        let updated =
            merge_and_write_credentials_atomically(&path, "old-rt", "old-acc", &refreshed)
                .unwrap();
        assert_eq!(updated.access_token, "fresh-acc");
        assert_eq!(updated.refresh_token.as_deref(), Some("fresh-rt"));
        assert_eq!(updated.subscription_type.as_deref(), Some("max"));
        assert_eq!(updated.rate_limit_tier.as_deref(), Some("default_claude_max_5x"));

        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["mcpOAuth"]["preserved"], json!(true));
        assert_eq!(
            saved["claudeAiOauth"]["scopes"],
            json!(["user:profile", "user:inference"])
        );
        assert_eq!(saved["claudeAiOauth"]["expiresAt"], json!(1_800_028_800_000i64));
    }

    #[tokio::test]
    async fn refresh_skips_when_can_refresh_is_false() {
        let dir = tempfile::tempdir().unwrap();
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let path = write_sample_credentials_file(dir.path(), "old-acc", "old-rt", (now.timestamp() - 60) * 1000);
        let expired = read_credentials_from_file(&path).await.unwrap();

        let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called_inner = std::sync::Arc::clone(&called);
        let out = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { false },
            move |_, _, _| async move {
                called_inner.store(true, std::sync::atomic::Ordering::SeqCst);
                Err("should not run".into())
            },
        )
        .await;
        assert!(out.is_none());
        assert!(!called.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn refresh_respects_existing_lock_and_picks_up_concurrent_cli_renewal() {
        let dir = tempfile::tempdir().unwrap();
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let path = write_sample_credentials_file(dir.path(), "old-acc", "rt-lock", (now.timestamp() - 60) * 1000);
        let expired = read_credentials_from_file(&path).await.unwrap();
        let lock_dir = dir.path().join(OAUTH_REFRESH_LOCK_NAME);
        std::fs::create_dir(&lock_dir).unwrap();

        let out_locked = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            |_, _, _| async { panic!("must not call exchange while locked") },
        )
        .await;
        assert!(out_locked.is_none());
        assert!(lock_dir.exists(), "must never delete foreign lock");

        write_sample_credentials_file(dir.path(), "cli-acc", "cli-rt", (now.timestamp() + 3600) * 1000);
        let out_cli_renewed = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            |_, _, _| async { panic!("must adopt fresh file instead of calling exchange") },
        )
        .await
        .unwrap();
        assert_eq!(out_cli_renewed.access_token, "cli-acc");
        assert!(lock_dir.exists(), "still must not remove foreign lock");
    }

    #[tokio::test]
    async fn refresh_reclaims_abandoned_lock_when_owner_exited_or_ttl_elapsed() {
        fn dead_probe(_pid: u32) -> crate::acp::scratch_dir::PidState {
            crate::acp::scratch_dir::PidState::Dead
        }
        fn alive_probe(_pid: u32) -> crate::acp::scratch_dir::PidState {
            crate::acp::scratch_dir::PidState::Alive
        }

        // Case 1: Dead owner PID in `.oauth_refresh.lock.owner` -> immediately reclaimed,
        // whereas live owner PID is still respected.
        let dir = tempfile::tempdir().unwrap();
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let path = write_sample_credentials_file(dir.path(), "old-acc", "rt-stale-1", (now.timestamp() - 60) * 1000);
        let expired = read_credentials_from_file(&path).await.unwrap();
        let lock_dir = dir.path().join(OAUTH_REFRESH_LOCK_NAME);
        let owner_file = dir.path().join(OAUTH_REFRESH_OWNER_NAME);
        std::fs::create_dir(&lock_dir).unwrap();
        std::fs::write(&owner_file, r#"{"pid":424242,"acquiredAt":1700000000000}"#).unwrap();

        let live_held = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 1,
                step: Duration::from_millis(5),
                stale_ttl: Duration::from_secs(60),
                pid_probe: alive_probe,
            },
            || async { true },
            |_, _, _| async { panic!("must respect live owner lock within TTL") },
        )
        .await;
        assert!(live_held.is_none());
        assert!(lock_dir.exists());

        let recovered = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 1,
                step: Duration::from_millis(5),
                stale_ttl: Duration::from_secs(60),
                pid_probe: dead_probe,
            },
            || async { true },
            |_rt, _scopes, ts| async move {
                Ok(RefreshedTokens {
                    access_token: "recovered-acc".into(),
                    refresh_token: Some("rt-stale-2".into()),
                    expires_at: Some(ts + chrono::Duration::hours(8)),
                    scopes: None,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(recovered.access_token, "recovered-acc");
        assert!(!lock_dir.exists());
        assert!(!owner_file.exists());

        // Case 2: Orphaned lock directory without owner file past stale TTL -> reclaimed.
        let dir2 = tempfile::tempdir().unwrap();
        let path2 = write_sample_credentials_file(dir2.path(), "old-acc", "rt-ttl-1", (now.timestamp() - 60) * 1000);
        let expired2 = read_credentials_from_file(&path2).await.unwrap();
        let lock_dir2 = dir2.path().join(OAUTH_REFRESH_LOCK_NAME);
        std::fs::create_dir(&lock_dir2).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        let recovered2 = try_refresh_expired_credentials_with(
            &path2,
            &expired2,
            now,
            LockWait {
                attempts: 1,
                step: Duration::from_millis(5),
                stale_ttl: Duration::from_millis(10),
                pid_probe: alive_probe,
            },
            || async { true },
            |_rt, _scopes, ts| async move {
                Ok(RefreshedTokens {
                    access_token: "recovered-ttl-acc".into(),
                    refresh_token: Some("rt-ttl-2".into()),
                    expires_at: Some(ts + chrono::Duration::hours(8)),
                    scopes: None,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(recovered2.access_token, "recovered-ttl-acc");
        assert!(!lock_dir2.exists());
    }

    #[tokio::test]
    async fn refresh_acquires_and_releases_lock_and_applies_token_cooldown() {
        let dir = tempfile::tempdir().unwrap();
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let path = write_sample_credentials_file(dir.path(), "old-acc", "rt-fail-1", (now.timestamp() - 60) * 1000);
        let expired_fail = read_credentials_from_file(&path).await.unwrap();
        let lock_dir = dir.path().join(OAUTH_REFRESH_LOCK_NAME);
        let owner_file = dir.path().join(OAUTH_REFRESH_OWNER_NAME);

        let err_out = try_refresh_expired_credentials_with(
            &path,
            &expired_fail,
            now,
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            |_, _, _| async { Err("invalid_grant".into()) },
        )
        .await;
        assert!(err_out.is_none());
        assert!(!lock_dir.exists(), "lock must be released after failure");
        assert!(!owner_file.exists(), "owner file must be released after failure");

        let cooled = try_refresh_expired_credentials_with(
            &path,
            &expired_fail,
            now + chrono::Duration::seconds(30),
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            |_, _, _| async { panic!("same refresh_token is in failure cooldown") },
        )
        .await;
        assert!(cooled.is_none());

        // New refresh_token written externally bypasses old token's cooldown and cleans lock on success.
        write_sample_credentials_file(dir.path(), "old-acc-2", "rt-good-2", (now.timestamp() - 60) * 1000);
        let expired_new = read_credentials_from_file(&path).await.unwrap();
        let refreshed = try_refresh_expired_credentials_with(
            &path,
            &expired_new,
            now + chrono::Duration::seconds(30),
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            |rt, scopes, ts| async move {
                assert_eq!(rt, "rt-good-2");
                assert_eq!(
                    scopes,
                    vec!["user:profile".to_string(), "user:inference".to_string()]
                );
                Ok(RefreshedTokens {
                    access_token: "fresh-acc-2".into(),
                    refresh_token: Some("rt-good-3".into()),
                    expires_at: Some(ts + chrono::Duration::hours(8)),
                    scopes: None,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(refreshed.access_token, "fresh-acc-2");
        assert!(!lock_dir.exists(), "lock must be released after success");
    }

    #[tokio::test]
    async fn refresh_rejects_write_if_credentials_changed_in_flight() {
        let dir = tempfile::tempdir().unwrap();
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let path = write_sample_credentials_file(
            dir.path(),
            "old-acc",
            "old-rt",
            (now.timestamp() - 60) * 1000,
        );
        let expired = read_credentials_from_file(&path).await.unwrap();
        let lock_dir = dir.path().join(OAUTH_REFRESH_LOCK_NAME);

        // Direct merge helper rejects mismatched refresh_token or access_token without touching disk.
        let stale_tokens = RefreshedTokens {
            access_token: "stale-new-acc".into(),
            refresh_token: Some("stale-new-rt".into()),
            expires_at: Some(now + chrono::Duration::hours(8)),
            scopes: None,
        };
        assert!(merge_and_write_credentials_atomically(
            &path,
            "different-rt",
            "old-acc",
            &stale_tokens,
        )
        .is_err());
        assert!(merge_and_write_credentials_atomically(
            &path,
            "old-rt",
            "different-acc",
            &stale_tokens,
        )
        .is_err());
        assert_eq!(
            read_credentials_from_file(&path).await.unwrap().access_token,
            "old-acc"
        );

        // Simulate another login overwriting `.credentials.json` while OAuth exchange is in flight.
        let path_for_exchange = path.clone();
        let replaced_expires_ms = (now.timestamp() + 7200) * 1000;
        let out = try_refresh_expired_credentials_with(
            &path,
            &expired,
            now,
            LockWait {
                attempts: 2,
                step: Duration::from_millis(5),
                ..LockWait::default()
            },
            || async { true },
            move |_rt, _scopes, ts| async move {
                write_sample_credentials_file(
                    path_for_exchange.parent().unwrap(),
                    "replacement-acc",
                    "replacement-rt",
                    replaced_expires_ms,
                );
                Ok(RefreshedTokens {
                    access_token: "stale-refreshed-acc".into(),
                    refresh_token: Some("stale-refreshed-rt".into()),
                    expires_at: Some(ts + chrono::Duration::hours(8)),
                    scopes: None,
                })
            },
        )
        .await;
        assert!(out.is_none());
        assert!(!lock_dir.exists(), "lock must be released after mismatch");

        let on_disk = read_credentials_from_file(&path).await.unwrap();
        assert_eq!(on_disk.access_token, "replacement-acc");
        assert_eq!(on_disk.refresh_token.as_deref(), Some("replacement-rt"));
    }

    #[test]
    fn oauth_refresh_request_uses_claude_cli_ua_and_preserves_scopes() {
        assert!(
            USER_AGENT.starts_with("claude-cli/"),
            "token refresh endpoint rate-limits claude-code/* UAs"
        );
        let with_scopes = build_oauth_refresh_request_body(
            "rt-1",
            &["user:profile".to_string(), " user:inference ".to_string()],
        );
        assert_eq!(
            with_scopes,
            json!({
                "grant_type": "refresh_token",
                "refresh_token": "rt-1",
                "client_id": OAUTH_CLIENT_ID,
                "scope": "user:profile user:inference",
            })
        );

        let without_scopes = build_oauth_refresh_request_body("rt-2", &["  ".to_string()]);
        assert_eq!(
            without_scopes,
            json!({
                "grant_type": "refresh_token",
                "refresh_token": "rt-2",
                "client_id": OAUTH_CLIENT_ID,
            })
        );
    }

    #[tokio::test]
    async fn stale_owner_older_than_lock_dir_is_not_reclaimed_and_stale_guard_does_not_drop_new_owner() {
        let dir = tempfile::tempdir().unwrap();
        let lock_dir = dir.path().join(OAUTH_REFRESH_LOCK_NAME);
        let owner_file = dir.path().join(OAUTH_REFRESH_OWNER_NAME);

        // Stale `.owner` written before a fresh `.oauth_refresh.lock` directory.
        std::fs::write(&owner_file, r#"{"pid":424242,"token":"old-token"}"#).unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        std::fs::create_dir(&lock_dir).unwrap();
        assert!(
            !lock_is_abandoned(dir.path(), Duration::from_secs(60), |_| {
                crate::acp::scratch_dir::PidState::Dead
            }),
            "must not steal a newer lock based on an older .owner leftover"
        );
        let _ = std::fs::remove_dir(&lock_dir);
        let _ = std::fs::remove_file(&owner_file);

        // Guard whose lock was reclaimed by a newer holder must not remove the new holder's lock.
        let guard_a = RefreshLockGuard::try_acquire(dir.path()).unwrap().unwrap();
        let token_a = guard_a.token.clone();
        std::fs::remove_file(&owner_file).unwrap();
        std::fs::remove_dir(&lock_dir).unwrap();
        let guard_b = RefreshLockGuard::try_acquire(dir.path()).unwrap().unwrap();
        assert_ne!(token_a, guard_b.token);

        drop(guard_a);
        assert!(lock_dir.exists(), "expired guard must not delete newer holder lock");
        assert!(owner_file.exists(), "expired guard must not delete newer holder owner file");

        drop(guard_b);
        assert!(!lock_dir.exists(), "current holder drop cleans up its own lock");
        assert!(!owner_file.exists(), "current holder drop cleans up its own owner file");
    }

    #[test]
    fn quota_balances_parses_extra_usage_monthly_cap() {
        let status = json!({"pools": [
            {"poolId": "extra_usage", "label": "Extra usage", "state": "available", "meters": [
                {"meterId": "monthly_cap", "label": "Monthly spend limit", "usedPercent": 24.8,
                 "used": 12.4, "limit": 50, "unit": "usd"}
            ]}
        ]});
        let (balances, spend_win) = quota_balances(&status);
        assert_eq!(balances.len(), 1);
        assert_eq!(balances[0].id, "extra_usage");
        assert_eq!(balances[0].unit, BalanceUnit::Currency("USD".into()));
        assert_eq!(balances[0].used, Some(12.4));
        assert_eq!(balances[0].limit, Some(50.0));
        assert!((balances[0].remaining.unwrap() - 37.6).abs() < 1e-9);
        let win = spend_win.expect("monthly_spend window");
        assert_eq!(win.id, "monthly_spend");
        assert!((win.used_percent - 24.8).abs() < 1e-9);
        assert_eq!(quota_balances(&json!({"pools": []})).0.len(), 0);
        assert!(quota_balances(&json!({"pools": []})).1.is_none());
    }
}
