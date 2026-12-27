//! Async live sampling with SSE/JSON streaming, cancellation, and redaction
//! (MIT, `Ikaleio/dubias`).

use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use futures::StreamExt;
use regex::Regex;
use serde_json::Value;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::model_fingerprint::analysis::join;
use crate::model_fingerprint::challenge::generate_challenges;
use crate::model_fingerprint::features::{minimum_numbers, parse_numbers};
use crate::model_fingerprint::request::Options;
use crate::model_fingerprint::{
    register_run, Api, Challenge, DetectConfig, DetectResult, Detector, Error, RunGuard, Sample,
    SampleState,
};

const NULL: Value = Value::Null;
const FINISHED: [&str; 3] = ["stop", "end_turn", "completed"];
const REFUSED: &str = "The model refused the request.";
const MAX_JSON_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_SSE_RAW_BYTES: usize = 2 * 1024 * 1024;
const PROGRESS_THROTTLE: Duration = Duration::from_millis(80);

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("valid regex"));

pub(crate) static SAMPLE_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

enum Failure {
    Timeout,
    Cancelled,
    Message(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Message(message.into())
    }
}

fn get<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&NULL)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn response_text<'a>(output: impl IntoIterator<Item = &'a Value>) -> String {
    output
        .into_iter()
        .filter(|item| get(item, "type") == "message")
        .flat_map(|item| items(get(item, "content")))
        .filter(|part| get(part, "type") == "output_text")
        .map(|part| text(get(part, "text")))
        .collect()
}

fn upstream_error(data: &Value) -> Result<(), Failure> {
    let error = get(data, "error");
    if truthy(error) || get(data, "type") == "error" {
        let detail = [
            text(get(error, "message")),
            text(get(data, "message")),
            text(error),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Request failed.");
        return Err(format!("Upstream error: {detail}").into());
    }
    Ok(())
}

pub(crate) fn clean_error(message: &str, key: &str) -> String {
    let message = if key.is_empty() {
        message.to_string()
    } else {
        message.replace(key, "[REDACTED]")
    };
    let mut units = 0;
    ANSI.replace_all(&message, "")
        .chars()
        .map(|c| {
            if matches!(c, '\x00'..='\x1f' | '\x7f'..='\u{9f}') {
                ' '
            } else {
                c
            }
        })
        .take_while(|c| {
            units += c.len_utf16();
            units <= 500
        })
        .collect()
}

fn frame_end(buffer: &[u8]) -> Option<(usize, usize)> {
    (0..buffer.len()).find_map(|i| {
        let rest = &buffer[i..];
        if rest.starts_with(b"\r\n\r\n") {
            Some((i, 4))
        } else if rest.starts_with(b"\n\n") || rest.starts_with(b"\r\r") {
            Some((i, 2))
        } else {
            None
        }
    })
}

struct Sampler<'a> {
    options: &'a Options,
    update: &'a mut (dyn FnMut(&Sample) + Send),
    sample: Sample,
    started: Instant,
    last_emit: Instant,
    last_emitted_state: Option<SampleState>,
    raw: String,
    finish: String,
    terminal: bool,
    truncated: bool,
}

impl Sampler<'_> {
    fn report(&mut self, force: bool) {
        let now = Instant::now();
        let state_changed = self.last_emitted_state != Some(self.sample.state);
        if force || state_changed || now.duration_since(self.last_emit) >= PROGRESS_THROTTLE {
            self.last_emit = now;
            self.last_emitted_state = Some(self.sample.state);
            (self.update)(&self.sample);
        }
    }

    fn first_byte(&mut self) {
        self.sample.first_byte_ms = Some(self.started.elapsed().as_millis() as u64);
    }

    fn accept_text(&mut self, text: String, last: bool) {
        let expected = self.sample.expected_count;
        let numbers = parse_numbers(if last {
            &text
        } else {
            text.trim_end_matches(|c: char| c.is_ascii_digit())
        });
        self.sample.count = numbers.len() as u64;
        if !self.options.strict && self.sample.count >= expected {
            self.sample.text = join(&numbers[..expected as usize]);
            self.sample.count = expected;
            self.truncated = !last || numbers.len() as u64 > expected;
        } else {
            self.sample.text = text.clone();
        }
        self.sample.raw_text = text;
        self.report(last);
    }

    fn append_text(&mut self, part: &str) {
        if self.raw.len() < MAX_SSE_RAW_BYTES {
            self.raw.push_str(part);
        }
        if !self.truncated {
            self.accept_text(self.raw.clone(), false);
        }
    }

    fn metadata(&mut self, data: &Value) {
        let (model_field, id_field) = if self.options.api == Api::Gemini {
            ("modelVersion", "responseId")
        } else {
            ("model", "id")
        };
        if let Some(model) = data.get(model_field).and_then(Value::as_str) {
            self.sample.response_model = Some(model.into());
        }
        if let Some(id) = data.get(id_field).and_then(Value::as_str) {
            self.sample.response_id = Some(id.into());
        }
    }

    fn gemini_text(&mut self, data: &Value) -> String {
        let candidates = items(get(data, "candidates"));
        let candidate = candidates
            .iter()
            .find(|c| get(c, "index").as_f64() == Some(0.0))
            .or_else(|| candidates.iter().find(|c| c.get("index").is_none()))
            .unwrap_or(&NULL);
        let blocked = text(get(get(data, "promptFeedback"), "blockReason"));
        let reason = if !blocked.is_empty() && blocked != "BLOCK_REASON_UNSPECIFIED" {
            "content_filter"
        } else {
            match text(get(candidate, "finishReason")) {
                "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII"
                | "MODEL_ARMOR" | "IMAGE_SAFETY" | "IMAGE_PROHIBITED_CONTENT"
                | "IMAGE_RECITATION" => "content_filter",
                "STOP" => "stop",
                "MAX_TOKENS" => "length",
                "FINISH_REASON_UNSPECIFIED" => "",
                reason => reason,
            }
        };
        if !reason.is_empty() {
            self.finish = reason.into();
            self.terminal = true;
        }
        items(get(get(candidate, "content"), "parts"))
            .iter()
            .filter(|part| get(part, "thought").as_bool() != Some(true))
            .map(|part| text(get(part, "text")))
            .collect()
    }

    fn check_refusal(&self) -> Result<(), Failure> {
        if self.finish == "refusal" || self.finish == "content_filter" {
            Err(REFUSED.into())
        } else {
            Ok(())
        }
    }

    fn finished(&self) -> bool {
        self.terminal && FINISHED.contains(&self.finish.as_str())
    }

    fn incomplete(&self) -> Failure {
        let finish = if self.finish.is_empty() {
            "missing finish status"
        } else {
            &self.finish
        };
        format!("The response did not complete ({finish}).").into()
    }

    fn event(&mut self, frame: &str) -> Result<(), Failure> {
        let payload = frame
            .split("\r\n")
            .flat_map(|line| line.split(['\r', '\n']))
            .filter_map(|line| line.strip_prefix("data:"))
            .map(|line| line.strip_prefix(' ').unwrap_or(line))
            .collect::<Vec<_>>()
            .join("\n");
        if payload.is_empty() {
            return Ok(());
        }
        if payload.trim() == "[DONE]" {
            self.terminal = true;
            return Ok(());
        }
        let data: Value = serde_json::from_str(&payload)
            .map_err(|_| Failure::from("The SSE response contains invalid JSON."))?;
        let data = if data.is_object() { data } else { Value::Null };
        upstream_error(&data)?;
        self.metadata(&data);
        let kind = text(get(&data, "type"));
        match self.options.api {
            Api::ChatCompletions => {
                let choices = items(get(&data, "choices"));
                let choice = choices
                    .iter()
                    .find(|c| get(c, "index").as_f64() == Some(0.0))
                    .or(choices.first())
                    .unwrap_or(&NULL);
                let delta = get(choice, "delta");
                if truthy(get(delta, "refusal")) {
                    return Err(REFUSED.into());
                }
                if truthy(get(choice, "finish_reason")) {
                    self.finish = text(get(choice, "finish_reason")).into();
                }
                if let Some(content) = get(delta, "content").as_str() {
                    self.append_text(content);
                }
            }
            Api::Messages => {
                if kind == "message_start" {
                    self.metadata(get(&data, "message"));
                }
                if kind == "content_block_start"
                    && get(get(&data, "content_block"), "type") == "text"
                {
                    self.append_text(text(get(get(&data, "content_block"), "text")));
                }
                let delta = get(&data, "delta");
                if kind == "content_block_delta" && get(delta, "type") == "text_delta" {
                    self.append_text(text(get(delta, "text")));
                }
                if kind == "message_delta" {
                    let stop = text(get(delta, "stop_reason"));
                    if !stop.is_empty() {
                        self.finish = stop.into();
                    }
                }
                if kind == "message_stop" {
                    self.terminal = true;
                }
            }
            Api::Gemini => {
                let content = self.gemini_text(&data);
                if !content.is_empty() && self.finish != "content_filter" {
                    self.append_text(&content);
                }
            }
            Api::Responses => {
                let response = get(&data, "response");
                if kind == "response.created" || kind == "response.in_progress" {
                    self.metadata(response);
                }
                if kind == "response.output_text.delta" {
                    self.append_text(text(get(&data, "delta")));
                }
                if kind == "response.output_text.done" && self.sample.raw_text.is_empty() {
                    self.accept_text(text(get(&data, "text")).into(), true);
                }
                if kind == "response.output_item.done" && self.sample.raw_text.is_empty() {
                    self.accept_text(response_text([get(&data, "item")]), true);
                }
                if kind == "response.refusal.delta" {
                    return Err(REFUSED.into());
                }
                if kind == "response.completed" {
                    self.metadata(response);
                    self.terminal = true;
                    let status = text(get(response, "status"));
                    self.finish = if status.is_empty() {
                        "completed".into()
                    } else {
                        status.into()
                    };
                    let full = response_text(items(get(response, "output")));
                    if !full.is_empty() && !self.truncated {
                        self.accept_text(full, true);
                    }
                }
                if kind == "response.failed" || kind == "response.incomplete" {
                    let detail = [
                        text(get(get(response, "error"), "message")),
                        text(get(get(response, "incomplete_details"), "reason")),
                        kind,
                    ]
                    .into_iter()
                    .find(|s| !s.is_empty())
                    .unwrap_or("");
                    return Err(format!("Responses request did not complete: {detail}.").into());
                }
            }
        }
        self.check_refusal()
    }

    fn reading(&self) -> bool {
        !self.terminal && !self.truncated
    }

    fn read_json(&mut self, body: &[u8]) -> Result<(), Failure> {
        let data: Value = serde_json::from_slice(body)
            .map_err(|_| Failure::from("The server did not return valid JSON or SSE."))?;
        self.first_byte();
        let data = if data.is_object() { data } else { Value::Null };
        upstream_error(&data)?;
        self.metadata(&data);
        let content = match self.options.api {
            Api::Responses => {
                self.finish = text(get(&data, "status")).into();
                self.terminal = self.finish == "completed";
                response_text(items(get(&data, "output")))
            }
            Api::Messages => {
                self.finish = text(get(&data, "stop_reason")).into();
                self.terminal = true;
                items(get(&data, "content"))
                    .iter()
                    .filter(|part| get(part, "type") == "text")
                    .map(|part| text(get(part, "text")))
                    .collect()
            }
            Api::Gemini => self.gemini_text(&data),
            Api::ChatCompletions => {
                let choice = items(get(&data, "choices")).first().unwrap_or(&NULL);
                let message = get(choice, "message");
                if truthy(get(message, "refusal")) {
                    return Err(REFUSED.into());
                }
                self.finish = text(get(choice, "finish_reason")).into();
                self.terminal = true;
                text(get(message, "content")).into()
            }
        };
        self.check_refusal()?;
        if !self.finished() {
            return Err(self.incomplete());
        }
        self.accept_text(content, true);
        Ok(())
    }

    async fn exchange(
        &mut self,
        prompt: &str,
        cancel: &CancellationToken,
    ) -> Result<SampleState, Failure> {
        let request = self.options.request(prompt).map_err(|e| e.to_string())?;
        let timeout = Duration::from_millis(self.options.timeout_ms);
        let deadline = if timeout.is_zero() {
            None
        } else {
            Some(Instant::now() + timeout)
        };
        let mut req = SAMPLE_CLIENT.post(&request.url);
        for (name, value) in &request.headers {
            req = req.header(name, value);
        }
        let body = serde_json::to_vec(&request.body).map_err(|e| e.to_string())?;
        let req_fut = req.body(body).send();
        let response = match deadline {
            Some(end) => {
                let left = end.saturating_duration_since(Instant::now());
                tokio::select! {
                    _ = cancel.cancelled() => return Err(Failure::Cancelled),
                    res = tokio::time::timeout(left, req_fut) => {
                        res.map_err(|_| Failure::Timeout)?.map_err(|e| Failure::Message(e.to_string()))?
                    }
                }
            }
            None => {
                tokio::select! {
                    _ = cancel.cancelled() => return Err(Failure::Cancelled),
                    res = req_fut => res.map_err(|e| Failure::Message(e.to_string()))?
                }
            }
        };

        let status = response.status();
        if !status.is_success() {
            let bytes = read_body_capped(response, MAX_JSON_BODY_BYTES, deadline, cancel).await?;
            let body = String::from_utf8_lossy(&bytes);
            let detail = match serde_json::from_str::<Value>(&body) {
                Ok(data) => [
                    text(get(get(&data, "error"), "message")),
                    text(get(&data, "message")),
                ]
                .into_iter()
                .find(|s| !s.is_empty())
                .map_or_else(|| body.to_string(), str::to_string),
                Err(_) => body.to_string(),
            };
            let detail = if detail.is_empty() {
                status.canonical_reason().unwrap_or("").to_string()
            } else {
                detail
            };
            return Err(format!("HTTP {}: {detail}", status.as_u16()).into());
        }

        let event_stream = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"));

        if event_stream {
            let mut stream = response.bytes_stream();
            let mut buffer = Vec::new();
            let mut first_byte_deadline = deadline;
            while self.reading() {
                let next_chunk = match first_byte_deadline {
                    Some(end) => {
                        let left = end.saturating_duration_since(Instant::now());
                        tokio::select! {
                            _ = cancel.cancelled() => return Err(Failure::Cancelled),
                            res = tokio::time::timeout(left, stream.next()) => {
                                res.map_err(|_| Failure::Timeout)?
                            }
                        }
                    }
                    None => {
                        tokio::select! {
                            _ = cancel.cancelled() => return Err(Failure::Cancelled),
                            res = stream.next() => res,
                        }
                    }
                };
                match next_chunk {
                    Some(Ok(chunk)) => {
                        if !chunk.is_empty() && self.sample.first_byte_ms.is_none() {
                            first_byte_deadline = None;
                            self.first_byte();
                            self.sample.state = SampleState::Streaming;
                            self.report(true);
                        }
                        if buffer.len().saturating_add(chunk.len()) > MAX_SSE_RAW_BYTES {
                            return Err("SSE stream buffer exceeded limit.".into());
                        }
                        buffer.extend_from_slice(&chunk);
                        let mut start = 0;
                        while self.reading() {
                            let Some((at, length)) = frame_end(&buffer[start..]) else {
                                break;
                            };
                            self.event(&String::from_utf8_lossy(&buffer[start..start + at]))?;
                            start += at + length;
                        }
                        buffer.drain(..start);
                    }
                    Some(Err(err)) => return Err(Failure::Message(err.to_string())),
                    None => {
                        let rest = String::from_utf8_lossy(&buffer);
                        if !rest.trim().is_empty() {
                            self.event(&rest)?;
                        }
                        break;
                    }
                }
            }
        } else {
            let bytes = read_body_capped(response, MAX_JSON_BODY_BYTES, deadline, cancel).await?;
            self.read_json(&bytes)?;
        }

        if !self.truncated && !self.finished() {
            return Err(self.incomplete());
        }
        if !self.truncated {
            self.accept_text(self.sample.raw_text.clone(), true);
        }
        let minimum = minimum_numbers(self.sample.expected_count);
        if self.sample.count < minimum {
            return Err(format!(
                "Too few valid numbers: {}; need at least {minimum}.",
                self.sample.count
            )
            .into());
        }
        Ok(if self.truncated {
            SampleState::Truncated
        } else {
            SampleState::Complete
        })
    }
}

async fn read_body_capped(
    response: reqwest::Response,
    max_bytes: usize,
    deadline: Option<Instant>,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, Failure> {
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    loop {
        let next = match deadline {
            Some(end) => {
                let left = end.saturating_duration_since(Instant::now());
                tokio::select! {
                    _ = cancel.cancelled() => return Err(Failure::Cancelled),
                    res = tokio::time::timeout(left, stream.next()) => {
                        res.map_err(|_| Failure::Timeout)?
                    }
                }
            }
            None => {
                tokio::select! {
                    _ = cancel.cancelled() => return Err(Failure::Cancelled),
                    res = stream.next() => res,
                }
            }
        };
        match next {
            Some(Ok(chunk)) => {
                if out.len().saturating_add(chunk.len()) > max_bytes {
                    return Err("Response body exceeded maximum allowed size.".into());
                }
                out.extend_from_slice(&chunk);
            }
            Some(Err(err)) => return Err(Failure::Message(err.to_string())),
            None => break,
        }
    }
    Ok(out)
}

async fn run_one_sample(
    options: Arc<Options>,
    challenge: Challenge,
    cancel: CancellationToken,
    mut update: impl FnMut(&Sample) + Send,
) -> Sample {
    let mut sampler = Sampler {
        options: &options,
        update: &mut update,
        sample: Sample::empty(SampleState::Waiting, challenge.expected_count),
        started: Instant::now(),
        last_emit: Instant::now(),
        last_emitted_state: None,
        raw: String::new(),
        finish: String::new(),
        terminal: false,
        truncated: false,
    };
    sampler.report(true);
    let (state, error) = match sampler.exchange(&challenge.prompt, &cancel).await {
        Ok(state) => (state, None),
        Err(Failure::Cancelled) => (SampleState::Failed, Some("Cancelled.".into())),
        Err(Failure::Timeout) => {
            sampler.sample.first_byte_ms = None;
            let waiting = if options.stream {
                "the first SSE byte"
            } else {
                "the JSON response"
            };
            let seconds = options.timeout_ms as f64 / 1000.0;
            (
                SampleState::Failed,
                Some(format!("Timed out after {seconds}s waiting for {waiting}.")),
            )
        }
        Err(Failure::Message(message)) => (
            SampleState::Failed,
            Some(clean_error(&message, &options.api_key)),
        ),
    };
    sampler.sample.state = state;
    sampler.sample.error = error;
    sampler.report(true);
    sampler.sample
}

/// Runs one live detection round asynchronously, emitting throttled sample
/// updates via `on_progress`.
pub async fn detect_live<F>(
    detector: Arc<Detector>,
    config: &DetectConfig,
    run_id: String,
    on_progress: F,
) -> Result<DetectResult, Error>
where
    F: Fn(usize, &Challenge, &Sample) + Send + Sync + 'static,
{
    let cancel = register_run(&run_id);
    let _guard = RunGuard::new(run_id.clone(), cancel.clone());
    detect_live_with_cancel(detector, config, run_id, cancel, on_progress).await
}

/// Runs one live detection round using a pre-registered cancellation token so
/// callers can cancel during cold reference-bank initialization as well.
pub async fn detect_live_with_cancel<F>(
    detector: Arc<Detector>,
    config: &DetectConfig,
    run_id: String,
    cancel: CancellationToken,
    on_progress: F,
) -> Result<DetectResult, Error>
where
    F: Fn(usize, &Challenge, &Sample) + Send + Sync + 'static,
{
    let options = Arc::new(Options::new(config)?);
    let challenges = generate_challenges(options.count)?;
    if cancel.is_cancelled() {
        return Ok(DetectResult {
            run_id,
            challenges,
            samples: Vec::new(),
            analysis: None,
            error: Some("Cancelled.".into()),
        });
    }
    let on_progress = Arc::new(on_progress);

    for (index, challenge) in challenges.iter().enumerate() {
        let queued = Sample::empty(SampleState::Queued, challenge.expected_count);
        on_progress(index, challenge, &queued);
    }

    let semaphore = Arc::new(Semaphore::new(options.parallel));
    let mut handles = Vec::with_capacity(challenges.len());
    for (index, challenge) in challenges.iter().cloned().enumerate() {
        let opts = Arc::clone(&options);
        let sem = Arc::clone(&semaphore);
        let token = cancel.clone();
        let cb = Arc::clone(&on_progress);
        handles.push(tokio::spawn(async move {
            let _permit = tokio::select! {
                _ = token.cancelled() => {
                    let cancelled = Sample {
                        error: Some("Cancelled.".into()),
                        ..Sample::empty(SampleState::Failed, challenge.expected_count)
                    };
                    cb(index, &challenge, &cancelled);
                    return (index, cancelled);
                }
                permit = sem.acquire_owned() => match permit {
                    Ok(p) => p,
                    Err(_) => {
                        let failed = Sample {
                            error: Some("Semaphore closed.".into()),
                            ..Sample::empty(SampleState::Failed, challenge.expected_count)
                        };
                        cb(index, &challenge, &failed);
                        return (index, failed);
                    }
                },
            };
            let challenge_for_cb = challenge.clone();
            let sample = run_one_sample(opts, challenge, token, move |s| {
                cb(index, &challenge_for_cb, s);
            })
            .await;
            (index, sample)
        }));
    }

    let mut slots: Vec<Option<Sample>> = vec![None; challenges.len()];
    for handle in handles {
        match handle.await {
            Ok((index, sample)) => slots[index] = Some(sample),
            Err(err) => {
                return Err(Error::new(format!("Sampling task failed: {err}")));
            }
        }
    }
    let samples: Vec<Sample> = slots
        .into_iter()
        .enumerate()
        .map(|(i, slot)| slot.unwrap_or_else(|| Sample::empty(SampleState::Failed, challenges[i].expected_count)))
        .collect();

    let (analysis, error) = if cancel.is_cancelled() {
        (None, Some("Cancelled.".into()))
    } else {
        let strict = options.strict;
        let samples_for_score = samples.clone();
        tokio::task::spawn_blocking(move || detector.score_round(&samples_for_score, strict))
            .await
            .map_err(|err| Error::new(format!("Scoring task failed: {err}")))?
    };

    Ok(DetectResult {
        run_id,
        challenges,
        samples,
        analysis,
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_error_redacts_key_and_strips_ansi() {
        let raw = "\x1b[31mError with sk-secret-123\nnext\x1b[0m";
        let cleaned = clean_error(raw, "sk-secret-123");
        assert!(!cleaned.contains("sk-secret-123"));
        assert!(cleaned.contains("[REDACTED]"));
        assert!(!cleaned.contains('\x1b'));
    }

    #[tokio::test]
    async fn detect_live_with_cancel_returns_cancelled_without_spawning_requests() {
        let detector = Arc::new(Detector {
            data: crate::model_fingerprint::data::ReferenceData {
                built_at: String::new(),
                models: Vec::new(),
                base_sha256: String::new(),
                ranker: crate::model_fingerprint::ranker::Ranker {
                    head_params: Vec::new(),
                    full_params: Vec::new(),
                    lda_weights: Vec::new(),
                    lda_bias: Vec::new(),
                    references: Vec::new(),
                    hellinger: crate::model_fingerprint::ranker::FeatureBank {
                        feature_mean: Vec::new(),
                        feature_scale: Vec::new(),
                        nuisance_basis: Vec::new(),
                        centroids: Vec::new(),
                    },
                    ordered: crate::model_fingerprint::ranker::FeatureBank {
                        feature_mean: Vec::new(),
                        feature_scale: Vec::new(),
                        nuisance_basis: Vec::new(),
                        centroids: Vec::new(),
                    },
                    environment_centroids: Vec::new(),
                    blend_frequency: 0.0,
                    blend_positional: 0.0,
                    positional: crate::model_fingerprint::ranker::PositionalHead {
                        params: Vec::new(),
                        weights: Vec::new(),
                        bias: Vec::new(),
                    },
                },
                rerank: None,
                calibration: None,
            },
        });
        let config = DetectConfig {
            base_url: "https://example.invalid/v1".into(),
            api_key: "sk-test".into(),
            model: "test-model".into(),
            ..DetectConfig::default()
        };
        let cancel = CancellationToken::new();
        cancel.cancel();
        let result = detect_live_with_cancel(detector, &config, "run-1".into(), cancel, |_, _, _| {})
            .await
            .unwrap();
        assert_eq!(result.error.as_deref(), Some("Cancelled."));
        assert!(result.samples.is_empty());
        assert!(result.analysis.is_none());
    }
}
