//! Lightweight connectivity probe for API endpoints (Stage 1 of two-stage
//! batch model fingerprint testing). Sends a minimal non-streaming request
//! (`store: false` on OpenAI Responses) to verify that a model is reachable
//! before spending full 3-sample fingerprint tokens on it.

use std::time::{Duration, Instant};

use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::model_fingerprint::request::Options;
use crate::model_fingerprint::sample::{clean_error, SAMPLE_CLIENT};
use crate::model_fingerprint::{Api, DetectConfig};

const PROBE_PROMPT: &str = "Reply with ok.";
const MAX_PROBE_BODY_BYTES: usize = 512 * 1024;
const DEFAULT_PROBE_TIMEOUT_SECS: f64 = 15.0;

#[derive(Debug, Clone, PartialEq)]
pub struct ApiProbeConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api: Api,
    pub timeout_secs: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub reachable: bool,
    pub latency_ms: u64,
    pub http_status: Option<u16>,
    pub response_model: Option<String>,
    pub error: Option<String>,
}

fn build_probe_body(api: Api, model: &str, use_max_completion_tokens: bool) -> Value {
    match api {
        Api::Responses => json!({
            "model": model,
            "input": [{ "role": "user", "content": PROBE_PROMPT }],
            "max_output_tokens": 16,
            "stream": false,
            "store": false,
        }),
        Api::ChatCompletions => {
            if use_max_completion_tokens {
                json!({
                    "model": model,
                    "messages": [{ "role": "user", "content": PROBE_PROMPT }],
                    "max_completion_tokens": 16,
                    "stream": false,
                })
            } else {
                json!({
                    "model": model,
                    "messages": [{ "role": "user", "content": PROBE_PROMPT }],
                    "max_tokens": 16,
                    "stream": false,
                })
            }
        }
        Api::Messages => json!({
            "model": model,
            "messages": [{ "role": "user", "content": PROBE_PROMPT }],
            "max_tokens": 16,
            "stream": false,
        }),
        Api::Gemini => json!({
            "contents": [{ "role": "user", "parts": [{ "text": PROBE_PROMPT }] }],
            "generationConfig": { "maxOutputTokens": 16 },
        }),
    }
}

fn extract_error_detail(body: &str, status_reason: &str) -> String {
    let detail = match serde_json::from_str::<Value>(body) {
        Ok(data) => [
            data.get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or(""),
            data.get("message").and_then(Value::as_str).unwrap_or(""),
            data.get("error").and_then(Value::as_str).unwrap_or(""),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .map_or_else(|| body.to_string(), str::to_string),
        Err(_) => body.to_string(),
    };
    if detail.trim().is_empty() {
        status_reason.to_string()
    } else {
        detail
    }
}

fn extract_response_model(api: Api, data: &Value) -> Option<String> {
    let field = if api == Api::Gemini {
        "modelVersion"
    } else {
        "model"
    };
    data.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn check_upstream_probe_error(api: Api, data: &Value) -> Option<String> {
    let error = data.get("error").unwrap_or(&Value::Null);
    let has_error = match error {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::Array(_) | Value::Object(_) => true,
    };
    if has_error || data.get("type").and_then(Value::as_str) == Some("error") {
        let detail = [
            error.get("message").and_then(Value::as_str).unwrap_or(""),
            data.get("message").and_then(Value::as_str).unwrap_or(""),
            error.as_str().unwrap_or(""),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Request failed.");
        return Some(format!("Upstream error: {detail}"));
    }
    if api == Api::Responses && data.get("status").and_then(Value::as_str) == Some("failed") {
        let detail = data
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Responses request failed.");
        return Some(format!("Upstream error: {detail}"));
    }
    None
}

async fn read_probe_body(
    response: reqwest::Response,
    deadline: Instant,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, &'static str> {
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("timeout");
        }
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err("cancelled"),
            res = tokio::time::timeout(left, stream.next()) => match res {
                Ok(chunk) => chunk,
                Err(_) => return Err("timeout"),
            },
        };
        match next {
            Some(Ok(chunk)) => {
                let remaining = MAX_PROBE_BODY_BYTES.saturating_sub(out.len());
                if remaining == 0 {
                    break;
                }
                let take = chunk.len().min(remaining);
                out.extend_from_slice(&chunk[..take]);
                if out.len() >= MAX_PROBE_BODY_BYTES {
                    break;
                }
            }
            Some(Err(_)) => return Err("stream_error"),
            None => break,
        }
    }
    Ok(out)
}

async fn send_probe_once(
    url: &str,
    api: Api,
    api_key: &str,
    body_value: &Value,
    deadline: Instant,
    cancel: &CancellationToken,
) -> Result<(u16, String, Vec<u8>, bool), String> {
    let mut req = SAMPLE_CLIENT
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json");
    match api {
        Api::Gemini => {
            req = req.header("x-goog-api-key", api_key);
        }
        Api::Messages => {
            req = req
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01");
        }
        Api::Responses | Api::ChatCompletions => {
            req = req.header("Authorization", format!("Bearer {api_key}"));
        }
    }
    let body_bytes = serde_json::to_vec(body_value).map_err(|e| e.to_string())?;
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err("Timed out waiting for response.".into());
    }
    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err("Cancelled.".into()),
        res = tokio::time::timeout(left, req.body(body_bytes).send()) => match res {
            Ok(Ok(resp)) => resp,
            Ok(Err(err)) => return Err(err.to_string()),
            Err(_) => return Err("Timed out waiting for response.".into()),
        },
    };
    let status = response.status();
    let status_code = status.as_u16();
    let status_reason = status.canonical_reason().unwrap_or("").to_string();
    let is_sse = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"));
    let bytes = match read_probe_body(response, deadline, cancel).await {
        Ok(b) => b,
        Err("cancelled") => return Err("Cancelled.".into()),
        Err("timeout") => return Err("Timed out reading response body.".into()),
        Err(_) => return Err("Failed reading response body.".into()),
    };
    Ok((status_code, status_reason, bytes, is_sse))
}

fn should_retry_with_max_completion_tokens(api: Api, status: u16, detail: &str) -> bool {
    if api != Api::ChatCompletions || status != 400 {
        return false;
    }
    let lower = detail.to_ascii_lowercase();
    lower.contains("max_completion_tokens")
        && (lower.contains("max_tokens") || lower.contains("unsupported"))
}

/// Executes a lightweight single-turn HTTP probe against an API model.
pub async fn probe_api_model(config: &ApiProbeConfig, cancel: &CancellationToken) -> ProbeResult {
    let started = Instant::now();
    let timeout_secs = if config.timeout_secs.is_finite() && config.timeout_secs > 0.0 {
        config.timeout_secs.clamp(1.0, 120.0)
    } else {
        DEFAULT_PROBE_TIMEOUT_SECS
    };
    let detect_cfg = DetectConfig {
        base_url: config.base_url.clone(),
        api_key: config.api_key.clone(),
        model: config.model.clone(),
        api: config.api,
        stream: false,
        strict: false,
        count: 1,
        parallel: 1,
        timeout: timeout_secs,
        ..DetectConfig::default()
    };
    let options = match Options::new(&detect_cfg) {
        Ok(opts) => opts,
        Err(err) => {
            return ProbeResult {
                reachable: false,
                latency_ms: started.elapsed().as_millis() as u64,
                http_status: None,
                response_model: None,
                error: Some(clean_error(&err.to_string(), &config.api_key)),
            };
        }
    };
    let url = match options.endpoint() {
        Ok(url) => url,
        Err(err) => {
            return ProbeResult {
                reachable: false,
                latency_ms: started.elapsed().as_millis() as u64,
                http_status: None,
                response_model: None,
                error: Some(clean_error(&err.to_string(), &config.api_key)),
            };
        }
    };
    if cancel.is_cancelled() {
        return ProbeResult {
            reachable: false,
            latency_ms: started.elapsed().as_millis() as u64,
            http_status: None,
            response_model: None,
            error: Some("Cancelled.".into()),
        };
    }

    let deadline = started + Duration::from_secs_f64(timeout_secs);
    let mut use_max_completion_tokens = false;
    let (status_code, status_reason, bytes, is_sse) = loop {
        let body = build_probe_body(config.api, &options.model, use_max_completion_tokens);
        match send_probe_once(&url, config.api, &options.api_key, &body, deadline, cancel).await {
            Ok((status, reason, bytes, is_sse)) => {
                if !use_max_completion_tokens && !(200..300).contains(&status) {
                    let text = String::from_utf8_lossy(&bytes);
                    let detail = extract_error_detail(&text, &reason);
                    if should_retry_with_max_completion_tokens(config.api, status, &detail) {
                        use_max_completion_tokens = true;
                        continue;
                    }
                }
                break (status, reason, bytes, is_sse);
            }
            Err(err) => {
                return ProbeResult {
                    reachable: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    http_status: None,
                    response_model: None,
                    error: Some(clean_error(&err, &config.api_key)),
                };
            }
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    let body_text = String::from_utf8_lossy(&bytes);
    if !(200..300).contains(&status_code) {
        let detail = extract_error_detail(&body_text, &status_reason);
        return ProbeResult {
            reachable: false,
            latency_ms,
            http_status: Some(status_code),
            response_model: None,
            error: Some(clean_error(
                &format!("HTTP {status_code}: {detail}"),
                &config.api_key,
            )),
        };
    }

    if is_sse {
        let mut response_model: Option<String> = None;
        for line in body_text.lines() {
            let Some(payload) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(data) = serde_json::from_str::<Value>(payload) {
                if let Some(err) = check_upstream_probe_error(config.api, &data) {
                    return ProbeResult {
                        reachable: false,
                        latency_ms,
                        http_status: Some(status_code),
                        response_model,
                        error: Some(clean_error(&err, &config.api_key)),
                    };
                }
                if response_model.is_none() {
                    response_model = extract_response_model(config.api, &data);
                }
            }
        }
        return ProbeResult {
            reachable: true,
            latency_ms,
            http_status: Some(status_code),
            response_model,
            error: None,
        };
    }

    let data: Value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(v) if v.is_object() => v,
        _ => {
            return ProbeResult {
                reachable: false,
                latency_ms,
                http_status: Some(status_code),
                response_model: None,
                error: Some("The server did not return valid JSON.".into()),
            };
        }
    };

    let response_model = extract_response_model(config.api, &data);
    if let Some(err) = check_upstream_probe_error(config.api, &data) {
        return ProbeResult {
            reachable: false,
            latency_ms,
            http_status: Some(status_code),
            response_model,
            error: Some(clean_error(&err, &config.api_key)),
        };
    }

    ProbeResult {
        reachable: true,
        latency_ms,
        http_status: Some(status_code),
        response_model,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_minimal_probe_payloads_per_protocol() {
        let resp = build_probe_body(Api::Responses, "gpt-5", false);
        assert_eq!(resp["max_output_tokens"], json!(16));
        assert_eq!(resp["store"], json!(false));
        assert_eq!(resp["stream"], json!(false));

        let chat = build_probe_body(Api::ChatCompletions, "gpt-4o", false);
        assert_eq!(chat["max_tokens"], json!(16));
        assert!(chat.get("max_completion_tokens").is_none());

        let chat_reasoning = build_probe_body(Api::ChatCompletions, "o3", true);
        assert_eq!(chat_reasoning["max_completion_tokens"], json!(16));
        assert!(chat_reasoning.get("max_tokens").is_none());

        let msg = build_probe_body(Api::Messages, "claude-sonnet-4-5", false);
        assert_eq!(msg["max_tokens"], json!(16));
        assert_eq!(msg["stream"], json!(false));

        let gem = build_probe_body(Api::Gemini, "gemini-2.5-pro", false);
        assert_eq!(gem["generationConfig"]["maxOutputTokens"], json!(16));
    }

    #[test]
    fn detects_max_completion_tokens_retry_hint() {
        assert!(should_retry_with_max_completion_tokens(
            Api::ChatCompletions,
            400,
            "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
        ));
        assert!(!should_retry_with_max_completion_tokens(
            Api::Responses,
            400,
            "max_completion_tokens max_tokens"
        ));
        assert!(!should_retry_with_max_completion_tokens(
            Api::ChatCompletions,
            404,
            "model not found"
        ));
    }

    #[test]
    fn responses_incomplete_max_output_tokens_is_not_upstream_error() {
        let payload = json!({
            "id": "resp_1",
            "model": "gpt-5",
            "status": "incomplete",
            "incomplete_details": { "reason": "max_output_tokens" }
        });
        assert!(check_upstream_probe_error(Api::Responses, &payload).is_none());
        assert_eq!(
            extract_response_model(Api::Responses, &payload).as_deref(),
            Some("gpt-5")
        );
    }
}
