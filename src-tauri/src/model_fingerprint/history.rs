//! Independent, sanitized test history stored under `<data_dir>/lmfpd/history.json`.
//!
//! Never persists API keys, URL credentials/queries, raw prompts, or raw model
//! transcripts, and never touches Codeg's conversation database.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::model_fingerprint::{Analysis, Api};

const MAX_HISTORY_ENTRIES: usize = 50;
const MAX_ITEMS_PER_ENTRY: usize = 500;
const MAX_STRING_CHARS: usize = 500;

static HISTORY_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistorySourceKind {
    ApiProvider,
    ApiCustom,
    LocalAgent,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryMode {
    Single,
    Batch,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySummary {
    pub total_models: usize,
    pub probed_ok: usize,
    pub probed_failed: usize,
    pub fingerprinted_ok: usize,
    pub fingerprinted_failed: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub model: String,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub probe_status: Option<String>,
    #[serde(default)]
    pub probe_latency_ms: Option<u64>,
    #[serde(default)]
    pub probe_http_status: Option<u16>,
    #[serde(default)]
    pub probe_error: Option<String>,
    #[serde(default)]
    pub response_model: Option<String>,
    pub fingerprint_status: String,
    #[serde(default)]
    pub prediction: Option<String>,
    #[serde(default)]
    pub prediction_name: Option<String>,
    #[serde(default)]
    pub family_prediction_name: Option<String>,
    #[serde(default)]
    pub probability: Option<f64>,
    #[serde(default)]
    pub first_byte_ms: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub analysis: Option<Analysis>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub created_at: String,
    pub source_kind: HistorySourceKind,
    pub mode: HistoryMode,
    pub target_label: String,
    #[serde(default)]
    pub provider_id: Option<i32>,
    #[serde(default)]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub api: Option<Api>,
    #[serde(default)]
    pub base_url_display: Option<String>,
    #[serde(default)]
    pub ephemeral_sessions_cleaned: bool,
    #[serde(default)]
    pub summary: HistorySummary,
    #[serde(default)]
    pub items: Vec<HistoryItem>,
}

fn history_path(data_dir: &Path) -> PathBuf {
    data_dir.join("lmfpd").join("history.json")
}

fn truncate_str(raw: &str, max_chars: usize) -> String {
    raw.trim().chars().take(max_chars).collect()
}

fn sanitize_opt_string(raw: Option<String>, max_chars: usize) -> Option<String> {
    raw.map(|s| truncate_str(&s, max_chars))
        .filter(|s| !s.is_empty())
}

/// Strips credentials, query parameters, and fragments from a URL so no
/// query-string token can ever land in history.
pub(crate) fn sanitize_base_url_display(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        if matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some() {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.set_query(None);
            parsed.set_fragment(None);
            return Some(truncate_str(parsed.as_str(), MAX_STRING_CHARS));
        }
    }
    // A malformed URL may still contain credentials. Never store its raw text.
    None
}

fn sanitize_entry(mut entry: HistoryEntry) -> HistoryEntry {
    if entry.id.trim().is_empty() {
        entry.id = uuid::Uuid::new_v4().to_string();
    } else {
        entry.id = truncate_str(&entry.id, 128);
    }
    if entry.created_at.trim().is_empty() {
        entry.created_at = Utc::now().to_rfc3339();
    } else {
        entry.created_at = truncate_str(&entry.created_at, 64);
    }
    entry.target_label = truncate_str(&entry.target_label, 200);
    entry.agent_type = sanitize_opt_string(entry.agent_type, 128);
    entry.base_url_display = entry
        .base_url_display
        .as_deref()
        .and_then(sanitize_base_url_display);
    entry.items.truncate(MAX_ITEMS_PER_ENTRY);
    for item in &mut entry.items {
        item.model = truncate_str(&item.model, 256);
        item.model_label = sanitize_opt_string(item.model_label.take(), 256);
        item.probe_status = sanitize_opt_string(item.probe_status.take(), 32);
        item.probe_error = sanitize_opt_string(item.probe_error.take(), MAX_STRING_CHARS);
        item.response_model = sanitize_opt_string(item.response_model.take(), 256);
        item.fingerprint_status = truncate_str(&item.fingerprint_status, 32);
        item.prediction = sanitize_opt_string(item.prediction.take(), 256);
        item.prediction_name = sanitize_opt_string(item.prediction_name.take(), 256);
        item.family_prediction_name = sanitize_opt_string(item.family_prediction_name.take(), 256);
        item.error = sanitize_opt_string(item.error.take(), MAX_STRING_CHARS);
    }
    entry
}

fn read_history_sync(path: &Path) -> Result<Vec<HistoryEntry>, AppCommandError> {
    // Only an absent file is an empty history. A read or format error must
    // abort the read-modify-write so we preserve the user's original file.
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(AppCommandError::io_error(format!(
                "Failed to read history: {e}"
            )));
        }
    };
    serde_json::from_slice(&bytes)
        .map_err(|e| AppCommandError::io_error(format!("Failed to decode history: {e}")))
}

fn write_history_sync(path: &Path, entries: &[HistoryEntry]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "history path has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("failed to create history dir: {e}"))?;
    let payload =
        serde_json::to_vec_pretty(entries).map_err(|e| format!("failed to encode history: {e}"))?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("temp file failed: {e}"))?;
    tmp.as_file_mut()
        .write_all(&payload)
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|e| format!("failed to write history: {e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("failed to persist history: {}", e.error))?;
    Ok(())
}

async fn with_history_file(
    data_dir: &Path,
    operation: impl FnOnce(&Path) -> Result<Vec<HistoryEntry>, AppCommandError> + Send + 'static,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    let guard = HISTORY_LOCK.lock().await;
    let path = history_path(data_dir);
    tokio::task::spawn_blocking(move || {
        // The blocking operation can outlive a cancelled request.
        let _guard = guard;
        operation(&path)
    })
    .await
    .map_err(|e| AppCommandError::io_error(format!("History operation failed: {e}")))?
}

pub async fn list_history(data_dir: &Path) -> Result<Vec<HistoryEntry>, AppCommandError> {
    with_history_file(data_dir, read_history_sync).await
}

pub async fn save_history_entry(
    data_dir: &Path,
    entry: HistoryEntry,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    let clean = sanitize_entry(entry);
    with_history_file(data_dir, move |path| {
        let mut entries = read_history_sync(path)?;
        entries.retain(|existing| existing.id != clean.id);
        entries.insert(0, clean);
        entries.truncate(MAX_HISTORY_ENTRIES);
        write_history_sync(path, &entries).map_err(AppCommandError::io_error)?;
        Ok(entries)
    })
    .await
}

pub async fn delete_history(
    data_dir: &Path,
    id: Option<String>,
) -> Result<Vec<HistoryEntry>, AppCommandError> {
    with_history_file(data_dir, move |path| {
        let mut entries = match id.as_deref().map(str::trim) {
            Some("") => return Err(AppCommandError::invalid_input("Missing history entry ID.")),
            Some(target_id) => {
                let mut current = read_history_sync(path)?;
                let before = current.len();
                current.retain(|e| e.id != target_id);
                if current.len() == before {
                    return Ok(current);
                }
                current
            }
            None => Vec::new(),
        };
        if entries.is_empty() {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(AppCommandError::io_error(format!(
                        "Failed to delete history: {e}"
                    )));
                }
            }
        } else {
            entries.truncate(MAX_HISTORY_ENTRIES);
            write_history_sync(path, &entries).map_err(AppCommandError::io_error)?;
        }
        Ok(entries)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_urls_stripping_credentials_and_query_tokens() {
        assert_eq!(
            sanitize_base_url_display("https://user:secret@api.example.com/v1?api_key=sk-123#frag")
                .as_deref(),
            Some("https://api.example.com/v1")
        );
        assert_eq!(sanitize_base_url_display("   "), None);
        assert_eq!(sanitize_base_url_display("user:secret@api.example.com"), None);
    }

    fn test_entry() -> HistoryEntry {
        HistoryEntry {
            id: "h1".into(),
            created_at: "2026-12-26T00:00:00Z".into(),
            source_kind: HistorySourceKind::ApiCustom,
            mode: HistoryMode::Batch,
            target_label: "relay.example.com".into(),
            provider_id: None,
            agent_type: None,
            api: Some(Api::Responses),
            base_url_display: Some("https://relay.example.com/v1?key=secret".into()),
            ephemeral_sessions_cleaned: false,
            summary: HistorySummary {
                total_models: 1,
                probed_ok: 1,
                probed_failed: 0,
                fingerprinted_ok: 1,
                fingerprinted_failed: 0,
            },
            items: Vec::new(),
        }
    }

    #[tokio::test]
    async fn unreadable_or_corrupt_history_is_not_silently_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = history_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let corrupt = b"[{\"id\": \"h1\"";
        fs::write(&path, corrupt).unwrap();
        assert!(list_history(dir.path()).await.is_err());
        assert!(save_history_entry(dir.path(), test_entry()).await.is_err());
        assert!(delete_history(dir.path(), Some("h1".into())).await.is_err());
        assert_eq!(fs::read(&path).unwrap().as_slice(), corrupt);
        // Explicit clear can still remove a malformed history.
        assert!(delete_history(dir.path(), None).await.unwrap().is_empty());
        assert!(delete_history(dir.path(), None).await.unwrap().is_empty());

        // A directory at the file path gives a portable read/unlink error.
        fs::create_dir(&path).unwrap();
        assert!(list_history(dir.path()).await.is_err());
        assert!(delete_history(dir.path(), None).await.is_err());
        assert!(path.is_dir());
    }

    #[tokio::test]
    async fn saves_lists_deletes_and_clears_history() {
        let dir = tempfile::tempdir().unwrap();
        let entry = test_entry();

        let after_save = save_history_entry(dir.path(), entry).await.unwrap();
        assert_eq!(after_save.len(), 1);
        assert_eq!(
            after_save[0].base_url_display.as_deref(),
            Some("https://relay.example.com/v1")
        );

        assert!(delete_history(dir.path(), Some("  ".into())).await.is_err());
        let listed = list_history(dir.path()).await.unwrap();
        assert_eq!(listed.len(), 1);

        let after_delete = delete_history(dir.path(), Some("h1".into())).await.unwrap();
        assert!(after_delete.is_empty());
        assert!(!history_path(dir.path()).exists());
    }
}
