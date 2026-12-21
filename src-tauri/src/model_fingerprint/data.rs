//! Reference data download, integrity verification, and caching (MIT, `Ikaleio/dubias`).

use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Utc};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::model_fingerprint::codec;
use crate::model_fingerprint::ranker::Ranker;
use crate::model_fingerprint::{BankModelSummary, BankStatus, Calibration, Detector, Error};

/// Data sources, tried in order.
pub const DEFAULT_DATA_URLS: &[&str] = &[
    "https://lm.ikale.io/data/",
    "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/",
];
const DATA_SCHEMA: &str = "lmfpd-data-v1";
const DETECTOR_SCHEMA: &str = "shared-detector-v2";
const BUNDLE: &str = "bundle.json";
const DETECTOR: &str = "shared_detector.bin";
const BUNDLE_TIMEOUT: Duration = Duration::from_secs(10);
const PART_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BUNDLE_BYTES: usize = 8 * 1024 * 1024;
const MAX_COMPRESSED_BYTES: usize = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

pub(crate) struct Model {
    pub id: String,
    pub display_name: String,
    pub family: String,
    pub family_name: String,
}

pub(crate) struct ReferenceData {
    pub built_at: String,
    pub models: Vec<Model>,
    pub base_sha256: String,
    pub ranker: Ranker,
    pub rerank: Option<Vec<Vec<u32>>>,
    pub calibration: Option<(Calibration, f64)>,
}

#[derive(Deserialize)]
struct Bank {
    #[serde(default)]
    built_at: Option<String>,
    #[serde(default)]
    models: Vec<BankModel>,
}

#[derive(Deserialize)]
struct BankModel {
    id: String,
    display_name: String,
    family: String,
    family_name: String,
    response_count: f64,
}

struct LoadedBank {
    cache_path: PathBuf,
    detector: Arc<Detector>,
    version: String,
    source_url: Option<String>,
    checked_at: SystemTime,
}

static LOADED_BANK: LazyLock<tokio::sync::RwLock<Option<LoadedBank>>> =
    LazyLock::new(|| tokio::sync::RwLock::new(None));
static LOAD_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
static DOWNLOAD_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

fn cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join("lmfpd").join("data.bin")
}

fn string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}

fn strings(value: Option<&Value>) -> Option<Vec<&str>> {
    value?.as_array()?.iter().map(Value::as_str).collect()
}

fn calibration(detector: &Value, model_ids: &[&str]) -> Option<(Calibration, f64)> {
    let head = detector.get("calibration")?;
    let binding = head.get("binding")?;
    let tau = head
        .get(if detector.get("rerank").is_some() {
            "rerank_tau"
        } else {
            "tau"
        })?
        .as_f64()?;
    let valid = string(head, "schema") == Some("shared-confidence-v2")
        && string(head, "method") == Some("ranking-temperature")
        && tau.is_finite()
        && (0.001..=1000.0).contains(&tau)
        && string(binding, "base_sha256")
            .is_some_and(|s| Some(s) == string(detector, "base_sha256"))
        && string(binding, "reference_sha256")
            .is_some_and(|s| Some(s) == string(detector, "source_reference_sha256"))
        && strings(binding.get("model_ids")).is_some_and(|ids| ids == model_ids);
    valid.then(|| {
        let output = Calibration {
            method: "ranking-temperature".into(),
            run: string(head, "calibration_run").unwrap_or_default().into(),
            tau,
            sha256: string(detector, "calibration_sha256").map(Into::into),
        };
        (output, tau)
    })
}

fn decode_data(
    bank: &[u8],
    detector: &[u8],
    bank_name: &str,
    detector_name: &str,
) -> Result<ReferenceData, Error> {
    let bank: Bank =
        serde_json::from_slice(bank).map_err(|_| Error::new(format!("Cannot read {bank_name}.")))?;
    let cannot_read_detector = || Error::new(format!("Cannot read {detector_name}."));
    let decoded = codec::decode(detector).ok_or_else(cannot_read_detector)?;
    let header = &decoded.header;
    let model_ids = strings(header.get("model_ids")).unwrap_or_default();
    let response_counts = header
        .get("response_counts")
        .and_then(|v| decoded.vec(v))
        .unwrap_or_default();
    let matches = string(header, "schema") == Some(DETECTOR_SCHEMA)
        && bank.built_at.is_some()
        && bank.built_at.as_deref() == string(header, "bank_built_at")
        && bank.models.len() == model_ids.len()
        && response_counts.len() == model_ids.len()
        && bank
            .models
            .iter()
            .zip(&model_ids)
            .zip(&response_counts)
            .all(|((model, id), count)| model.id == *id && model.response_count == *count);
    if !matches {
        return Err(Error::new(
            "The reference bank does not match its detector.",
        ));
    }
    let ranker = decoded
        .ranker(model_ids.len())
        .ok_or_else(cannot_read_detector)?;
    let calibration = calibration(header, &model_ids);
    let rerank = if let Some(value) = header.get("rerank") {
        let rows = value
            .as_array()
            .filter(|v| v.len() == model_ids.len())
            .ok_or_else(cannot_read_detector)?;
        let mut groups = Vec::with_capacity(rows.len());
        for row in rows {
            let numbers = decoded.vec(row).ok_or_else(cannot_read_detector)?;
            groups.push(numbers.into_iter().map(|x| x as u32).collect());
        }
        Some(groups)
    } else {
        None
    };
    Ok(ReferenceData {
        built_at: bank.built_at.unwrap_or_default(),
        base_sha256: string(header, "base_sha256")
            .ok_or_else(cannot_read_detector)?
            .into(),
        models: bank
            .models
            .into_iter()
            .map(|m| Model {
                id: m.id,
                display_name: m.display_name,
                family: m.family,
                family_name: m.family_name,
            })
            .collect(),
        ranker,
        rerank,
        calibration,
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_safe_chunk_name(part: &str) -> bool {
    !part.is_empty()
        && !part.contains("..")
        && !part.contains('/')
        && !part.contains('\\')
        && !part.contains('?')
        && !part.contains('#')
}

struct Cached {
    data: ReferenceData,
    version: String,
    checked_at: SystemTime,
}

fn read_cache(path: &Path) -> Option<Cached> {
    let bytes = fs::read(path).ok()?;
    let checked_at = fs::metadata(path).and_then(|info| info.modified()).ok()?;
    let length = u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    let bundle_end = 4usize.checked_add(length)?;
    let bundle = bytes.get(4..bundle_end)?;
    let version: String = serde_json::from_slice::<Value>(bundle)
        .ok()?
        .get("files")?
        .get(DETECTOR)?
        .get("sha256")?
        .as_str()?
        .to_ascii_lowercase();
    let detector = &bytes[bundle_end..];
    if sha256_hex(detector) != version {
        return None;
    }
    let data = decode_data(bundle, detector, BUNDLE, DETECTOR).ok()?;
    Some(Cached {
        data,
        version,
        checked_at,
    })
}

fn write_cache_atomically(path: &Path, bundle: &[u8], detector: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "cache path has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("failed to create cache dir: {e}"))?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("temp file failed: {e}"))?;
    let len_bytes = u32::try_from(bundle.len())
        .map_err(|_| "bundle.json exceeds u32 length".to_string())?
        .to_le_bytes();
    tmp.as_file_mut()
        .write_all(&len_bytes)
        .and_then(|()| tmp.as_file_mut().write_all(bundle))
        .and_then(|()| tmp.as_file_mut().write_all(detector))
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|e| format!("failed to write cache: {e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("failed to persist cache: {}", e.error))?;
    Ok(())
}

async fn download_capped(url: &str, timeout: Duration, max_bytes: usize) -> Result<Vec<u8>, String> {
    let response = DOWNLOAD_CLIENT
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|len| len > max_bytes as u64)
    {
        return Err("download exceeds maximum allowed size".into());
    }
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err("download exceeds maximum allowed size".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn decompress_capped(compressed: &[u8]) -> Result<Vec<u8>, String> {
    let decoder = zstd::stream::Decoder::new(Cursor::new(compressed)).map_err(|e| e.to_string())?;
    let mut content = Vec::new();
    decoder
        .take(MAX_DECOMPRESSED_BYTES as u64 + 1)
        .read_to_end(&mut content)
        .map_err(|e| e.to_string())?;
    if content.len() > MAX_DECOMPRESSED_BYTES {
        return Err("decompressed detector exceeds 64 MiB limit".into());
    }
    Ok(content)
}

fn schema_text(value: &Value) -> String {
    match value {
        Value::Null => "undefined".into(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

async fn refresh_from(
    source: &str,
    cache: &Path,
    cached_version: Option<&str>,
) -> Result<Option<(ReferenceData, String)>, String> {
    let bundle_bytes =
        download_capped(&format!("{source}{BUNDLE}"), BUNDLE_TIMEOUT, MAX_BUNDLE_BYTES).await?;
    let bundle: Value = serde_json::from_slice(&bundle_bytes).map_err(|e| e.to_string())?;
    let (schema, detector_schema) = (&bundle["schema"], &bundle["detector_schema"]);
    if schema != DATA_SCHEMA || detector_schema != DETECTOR_SCHEMA {
        return Err(format!(
            "data schema {}/{} is not supported by this version.",
            schema_text(schema),
            schema_text(detector_schema),
        ));
    }
    let file = &bundle["files"][DETECTOR];
    let expected_sha = file["sha256"]
        .as_str()
        .map(|s| s.to_ascii_lowercase())
        .ok_or_else(|| "bundle.json is missing detector sha256".to_string())?;
    if cached_version == Some(expected_sha.as_str()) {
        return Ok(None);
    }
    let parts = file["parts"]
        .as_array()
        .ok_or_else(|| "bundle.json has no detector parts".to_string())?;
    let mut compressed = Vec::new();
    for part in parts {
        let part = part
            .as_str()
            .filter(|p| is_safe_chunk_name(p))
            .ok_or_else(|| "bundle.json has an invalid detector part".to_string())?;
        let remaining = MAX_COMPRESSED_BYTES.saturating_sub(compressed.len());
        if remaining == 0 {
            return Err("detector download exceeds 32 MiB compressed limit".into());
        }
        let chunk = download_capped(&format!("{source}chunks/{part}"), PART_TIMEOUT, remaining)
            .await?;
        compressed.extend_from_slice(&chunk);
    }
    let expected_for_task = expected_sha.clone();
    let detector = tokio::task::spawn_blocking(move || {
        let bytes = decompress_capped(&compressed)?;
        if sha256_hex(&bytes) != expected_for_task {
            return Err("detector sha256 mismatch".to_string());
        }
        Ok(bytes)
    })
    .await
    .map_err(|e| format!("failed to join decompression task: {e}"))??;

    let bundle_for_decode = bundle_bytes.clone();
    let detector_for_decode = detector.clone();
    let data = tokio::task::spawn_blocking(move || {
        decode_data(&bundle_for_decode, &detector_for_decode, BUNDLE, DETECTOR)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to join decode task: {e}"))??;

    let cache_for_write = cache.to_path_buf();
    let write_res = tokio::task::spawn_blocking(move || {
        write_cache_atomically(&cache_for_write, &bundle_bytes, &detector)
    })
    .await
    .map_err(|e| format!("failed to join cache write task: {e}"))?;
    if let Err(err) = write_res {
        tracing::warn!(
            target: "codeg_lib::model_fingerprint::data",
            error = %err,
            "failed to persist lmfpd cache"
        );
    }
    Ok(Some((data, expected_sha)))
}

fn status_from_loaded(loaded: &LoadedBank, error: Option<String>) -> BankStatus {
    let checked_at = DateTime::<Utc>::from(loaded.checked_at).to_rfc3339();
    BankStatus {
        ready: true,
        built_at: Some(loaded.detector.data.built_at.clone()),
        detector_sha256: Some(loaded.version.clone()),
        model_count: loaded.detector.data.models.len(),
        models: loaded
            .detector
            .data
            .models
            .iter()
            .map(|m| BankModelSummary {
                id: m.id.clone(),
                display_name: m.display_name.clone(),
                family: m.family.clone(),
                family_name: m.family_name.clone(),
            })
            .collect(),
        source_url: loaded.source_url.clone(),
        checked_at: Some(checked_at),
        error,
    }
}

pub fn empty_status(error: Option<String>) -> BankStatus {
    BankStatus {
        ready: false,
        built_at: None,
        detector_sha256: None,
        model_count: 0,
        models: Vec::new(),
        source_url: None,
        checked_at: None,
        error,
    }
}

enum MirrorRefresh {
    Updated {
        data: Box<ReferenceData>,
        version: String,
        source_url: String,
    },
    UpToDate {
        source_url: String,
    },
}

async fn download_from_mirrors(
    cache: &Path,
    cached_version: Option<&str>,
) -> Result<MirrorRefresh, Error> {
    let mut failures = Vec::with_capacity(DEFAULT_DATA_URLS.len());
    for source in DEFAULT_DATA_URLS {
        match refresh_from(source, cache, cached_version).await {
            Ok(Some((data, version))) => {
                return Ok(MirrorRefresh::Updated {
                    data: Box::new(data),
                    version,
                    source_url: (*source).to_string(),
                });
            }
            Ok(None) => {
                return Ok(MirrorRefresh::UpToDate {
                    source_url: (*source).to_string(),
                });
            }
            Err(cause) => failures.push(format!("{source} ({cause})")),
        }
    }
    Err(Error::new(format!(
        "Cannot download lm.ikale.io reference bank from {}",
        failures.join(", ")
    )))
}

/// Loads the reference bank from memory, `<data_dir>/lmfpd/data.bin`, or mirrors.
pub async fn load_detector(data_dir: &Path, force_refresh: bool) -> Result<(Arc<Detector>, BankStatus), Error> {
    let path = cache_path(data_dir);
    if !force_refresh {
        if let Some(loaded) = LOADED_BANK.read().await.as_ref() {
            if loaded.cache_path == path {
                return Ok((Arc::clone(&loaded.detector), status_from_loaded(loaded, None)));
            }
        }
    }
    let _guard = LOAD_LOCK.lock().await;
    if !force_refresh {
        if let Some(loaded) = LOADED_BANK.read().await.as_ref() {
            if loaded.cache_path == path {
                return Ok((Arc::clone(&loaded.detector), status_from_loaded(loaded, None)));
            }
        }
        let path_for_read = path.clone();
        if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || read_cache(&path_for_read)).await {
            let loaded = LoadedBank {
                cache_path: path,
                detector: Arc::new(Detector { data: cached.data }),
                version: cached.version,
                source_url: None,
                checked_at: cached.checked_at,
            };
            let status = status_from_loaded(&loaded, None);
            let detector = Arc::clone(&loaded.detector);
            *LOADED_BANK.write().await = Some(loaded);
            return Ok((detector, status));
        }
    }

    let cached_version = {
        let guard = LOADED_BANK.read().await;
        guard
            .as_ref()
            .filter(|l| l.cache_path == path)
            .map(|l| l.version.clone())
    };
    let disk_version = if cached_version.is_none() && path.exists() {
        let p = path.clone();
        tokio::task::spawn_blocking(move || read_cache(&p).map(|c| c.version))
            .await
            .ok()
            .flatten()
    } else {
        cached_version
    };

    match download_from_mirrors(&path, disk_version.as_deref()).await {
        Ok(MirrorRefresh::Updated {
            data,
            version,
            source_url,
        }) => {
            let loaded = LoadedBank {
                cache_path: path,
                detector: Arc::new(Detector { data: *data }),
                version,
                source_url: Some(source_url),
                checked_at: SystemTime::now(),
            };
            let status = status_from_loaded(&loaded, None);
            let detector = Arc::clone(&loaded.detector);
            *LOADED_BANK.write().await = Some(loaded);
            Ok((detector, status))
        }
        Ok(MirrorRefresh::UpToDate { source_url }) => {
            if let Some(loaded) = LOADED_BANK.write().await.as_mut() {
                if loaded.cache_path == path {
                    loaded.source_url = Some(source_url);
                    loaded.checked_at = SystemTime::now();
                    return Ok((Arc::clone(&loaded.detector), status_from_loaded(loaded, None)));
                }
            }
            let path_for_read = path.clone();
            if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || read_cache(&path_for_read)).await {
                let loaded = LoadedBank {
                    cache_path: path,
                    detector: Arc::new(Detector { data: cached.data }),
                    version: cached.version,
                    source_url: Some(source_url),
                    checked_at: SystemTime::now(),
                };
                let status = status_from_loaded(&loaded, None);
                let detector = Arc::clone(&loaded.detector);
                *LOADED_BANK.write().await = Some(loaded);
                return Ok((detector, status));
            }
            Err(Error::new("Reference bank cache disappeared during refresh."))
        }
        Err(err) => {
            if let Some(loaded) = LOADED_BANK.read().await.as_ref() {
                if loaded.cache_path == path {
                    return Ok((
                        Arc::clone(&loaded.detector),
                        status_from_loaded(loaded, Some(err.to_string())),
                    ));
                }
            }
            Err(err)
        }
    }
}

/// Returns current bank status; when `refresh` is false, inspects memory/disk
/// only without triggering network downloads.
pub async fn bank_status(data_dir: &Path, refresh: bool) -> BankStatus {
    if refresh {
        return match load_detector(data_dir, true).await {
            Ok((_, status)) => status,
            Err(err) => empty_status(Some(err.to_string())),
        };
    }
    let path = cache_path(data_dir);
    if let Some(loaded) = LOADED_BANK.read().await.as_ref() {
        if loaded.cache_path == path {
            return status_from_loaded(loaded, None);
        }
    }
    let path_for_read = path.clone();
    if let Ok(Some(cached)) = tokio::task::spawn_blocking(move || read_cache(&path_for_read)).await {
        let loaded = LoadedBank {
            cache_path: path,
            detector: Arc::new(Detector { data: cached.data }),
            version: cached.version,
            source_url: None,
            checked_at: cached.checked_at,
        };
        let status = status_from_loaded(&loaded, None);
        *LOADED_BANK.write().await = Some(loaded);
        return status;
    }
    empty_status(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_chunk_names_against_path_traversal() {
        assert!(is_safe_chunk_name("shared_detector.part0.zst"));
        assert!(!is_safe_chunk_name(""));
        assert!(!is_safe_chunk_name("../evil.zst"));
        assert!(!is_safe_chunk_name("a/b.zst"));
        assert!(!is_safe_chunk_name("a\\b.zst"));
        assert!(!is_safe_chunk_name("a.zst?x=1"));
        assert!(!is_safe_chunk_name("a.zst#frag"));
    }

    #[test]
    fn decode_data_rejects_mismatched_schema() {
        let bank = br#"{"built_at":"2026-01-01","models":[]}"#;
        let header = br#"{"schema":"wrong-schema","bank_built_at":"2026-01-01","model_ids":[],"response_counts":[]}"#;
        let mut detector = Vec::new();
        detector.extend_from_slice(&(header.len() as u32).to_le_bytes());
        detector.extend_from_slice(header);
        while !detector.len().is_multiple_of(4) {
            detector.push(0);
        }
        assert!(decode_data(bank, &detector, "bundle.json", "shared_detector.bin").is_err());
    }
}
