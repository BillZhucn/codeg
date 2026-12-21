//! Config validation, endpoint resolution, and request builder (MIT, `Ikaleio/dubias`).

use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::model_fingerprint::{Api, DetectConfig, Error};

const SERVICE_TIERS: [&str; 4] = ["flex", "default", "fast", "ultrafast"];
const SPEED_BETA: &str = "fast-mode-2026-02-01";
const GEMINI_METHODS: [&str; 2] = [":generateContent", ":streamGenerateContent"];

static GEMINI_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.*/models/)([^/]+):(generateContent|streamGenerateContent)$").unwrap()
});
static GEMINI_MODEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$").unwrap());

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Request {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

pub(crate) struct Options {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api: Api,
    pub effort: String,
    pub service_tier: String,
    pub stream: bool,
    pub strict: bool,
    pub count: usize,
    pub parallel: usize,
    pub timeout_ms: u64,
}

impl Options {
    pub fn new(config: &DetectConfig) -> Result<Self, Error> {
        let (base_url, api_key, model) = (
            config.base_url.trim(),
            config.api_key.trim(),
            config.model.trim(),
        );
        if base_url.is_empty() || api_key.is_empty() || model.is_empty() {
            return Err(Error::new("base_url, api_key, and model are required."));
        }
        if !SERVICE_TIERS.contains(&config.service_tier.as_str()) {
            return Err(Error::new(
                "service_tier must be flex, default, fast, or ultrafast.",
            ));
        }
        if !(1..=3).contains(&config.count) {
            return Err(Error::new("count must be an integer from 1 to 3."));
        }
        if !(1..=3).contains(&config.parallel) {
            return Err(Error::new("parallel must be an integer from 1 to 3."));
        }
        if !config.timeout.is_finite()
            || (config.timeout != 0.0 && !(0.001..=2_147_483.647).contains(&config.timeout))
        {
            return Err(Error::new(
                "timeout must be 0 (no timeout) or between 0.001 and 2147483.647 seconds.",
            ));
        }
        if config.strict && config.count != 3 {
            return Err(Error::new("strict requires count 3."));
        }
        let options = Self {
            base_url: base_url.into(),
            api_key: api_key.into(),
            model: model.into(),
            api: config.api,
            effort: config.effort.clone(),
            service_tier: config.service_tier.clone(),
            stream: config.stream,
            strict: config.strict,
            count: config.count,
            parallel: config.parallel.min(config.count),
            timeout_ms: (config.timeout * 1000.0).round() as u64,
        };
        options.endpoint()?;
        Ok(options)
    }

    pub fn endpoint(&self) -> Result<String, Error> {
        let mut url = url::Url::parse(&self.base_url)
            .map_err(|_| Error::new("Base URL must be a valid HTTP or HTTPS URL."))?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || (self.api != Api::Gemini && url.query().is_some_and(|q| !q.is_empty()))
            || url.fragment().is_some_and(|f| !f.is_empty())
        {
            return Err(Error::new(
                "Base URL must use HTTP or HTTPS without credentials, a query, or a fragment.",
            ));
        }
        let suffix = match self.api {
            Api::Responses => "/responses",
            Api::Messages => "/messages",
            Api::ChatCompletions => "/chat/completions",
            Api::Gemini => return self.gemini_endpoint(url),
        };
        let path = url.path().trim_end_matches('/').to_string();
        let names_endpoint = ["/responses", "/messages", "/chat/completions"]
            .iter()
            .any(|s| path.ends_with(s));
        if GEMINI_METHODS.iter().any(|method| path.ends_with(method))
            || (names_endpoint && !path.ends_with(suffix))
        {
            return Err(Error::new("The endpoint URL does not match the selected API."));
        }
        if !path.ends_with(suffix) {
            // Codeg stores Anthropic presets without `/v1` (e.g.
            // `https://api.deepseek.com/anthropic`, `https://openrouter.ai/api`).
            let next_path = if self.api == Api::Messages {
                if path.is_empty() {
                    "/v1/messages".to_string()
                } else if path.ends_with("/v1") {
                    format!("{path}/messages")
                } else {
                    format!("{path}/v1/messages")
                }
            } else {
                let base = if path.is_empty() { "/v1" } else { &path };
                format!("{base}{suffix}")
            };
            url.set_path(&next_path);
        } else {
            url.set_path(&path);
        }
        Ok(url.into())
    }

    fn gemini_endpoint(&self, mut url: url::Url) -> Result<String, Error> {
        let model = self.model.strip_prefix("models/").unwrap_or(&self.model);
        if !GEMINI_MODEL.is_match(model) {
            return Err(Error::new(
                "Use a Gemini model ID, optionally prefixed with models/.",
            ));
        }
        let path = url.path().trim_end_matches('/');
        let full = GEMINI_URL.captures(path);
        if url.query().is_some_and(|query| {
            !query.is_empty()
                && !(query == "alt=sse"
                    && full
                        .as_ref()
                        .is_some_and(|m| &m[3] == "streamGenerateContent"))
        }) {
            return Err(Error::new(
                "Gemini streaming endpoints only accept the query ?alt=sse.",
            ));
        }
        let models = if let Some(full) = full {
            if &full[2] != model {
                return Err(Error::new(
                    "The Gemini endpoint model does not match the configured model.",
                ));
            }
            full[1].to_owned()
        } else {
            let other_methods = ["/responses", "/messages", "/chat/completions"];
            if GEMINI_METHODS
                .iter()
                .chain(&other_methods)
                .any(|s| path.ends_with(s))
            {
                return Err(Error::new("The endpoint does not match the Gemini API."));
            }
            let base = if path.is_empty() { "/v1beta" } else { path };
            if base.ends_with("/models") {
                format!("{base}/")
            } else {
                format!("{base}/models/")
            }
        };
        let method = if self.stream {
            ":streamGenerateContent"
        } else {
            ":generateContent"
        };
        url.set_path(&format!("{models}{model}{method}"));
        url.set_query(self.stream.then_some("alt=sse"));
        Ok(url.into())
    }

    fn gemini_body(&self, prompt: &str) -> Result<Value, Error> {
        let mut body = json!({ "contents": [{ "role": "user", "parts": [{ "text": prompt }] }] });
        let effort = self.effort.trim().to_ascii_lowercase();
        let thinking = match effort.as_str() {
            "" | "default" => None,
            "minimal" | "low" | "medium" | "high" | "xhigh" => {
                Some(json!({ "thinkingLevel": effort.to_ascii_uppercase() }))
            }
            "none" => Some(json!({ "thinkingBudget": 0 })),
            _ => {
                let budget = effort
                    .parse::<i32>()
                    .ok()
                    .filter(|_| effort == "-1" || effort.bytes().all(|b| b.is_ascii_digit()))
                    .ok_or_else(|| {
                        Error::new(
                            "Use a Gemini thinking level (minimal, low, medium, high, xhigh) or a numeric thinking budget.",
                        )
                    })?;
                Some(json!({ "thinkingBudget": budget }))
            }
        };
        if let Some(thinking) = thinking {
            body["generationConfig"] = json!({ "thinkingConfig": thinking });
        }
        match self.service_tier.as_str() {
            "flex" => body["service_tier"] = json!("flex"),
            "fast" => body["service_tier"] = json!("priority"),
            "ultrafast" => {
                return Err(Error::new(
                    "Gemini API service tiers are default, flex, and priority (fast).",
                ))
            }
            _ => {}
        }
        Ok(body)
    }

    pub fn request(&self, prompt: &str) -> Result<Request, Error> {
        let url = self.endpoint()?;
        let mut headers = BTreeMap::new();
        headers.insert("Content-Type".into(), "application/json".into());
        let accept = if self.stream {
            "text/event-stream"
        } else {
            "application/json"
        };
        headers.insert("Accept".into(), accept.into());
        let tier = (self.service_tier != "default").then_some(self.service_tier.as_str());
        let effort = (!self.effort.is_empty() && self.effort != "default")
            .then_some(self.effort.as_str());
        let messages = json!([{ "role": "user", "content": prompt }]);
        let mut body = Map::new();
        body.insert("model".into(), json!(self.model));
        match self.api {
            Api::Gemini => {
                headers.insert("x-goog-api-key".into(), self.api_key.clone());
                return Ok(Request {
                    url,
                    headers,
                    body: self.gemini_body(prompt)?,
                });
            }
            Api::Messages => {
                headers.insert("x-api-key".into(), self.api_key.clone());
                headers.insert("anthropic-version".into(), "2023-06-01".into());
                body.insert("messages".into(), messages);
                body.insert("max_tokens".into(), json!(8192));
                body.insert("stream".into(), json!(self.stream));
                if self.effort == "none" {
                    body.insert("thinking".into(), json!({ "type": "disabled" }));
                } else if let Some(effort) = effort {
                    body.insert("thinking".into(), json!({ "type": "adaptive" }));
                    body.insert("output_config".into(), json!({ "effort": effort }));
                }
                if let Some(tier) = tier {
                    headers.insert("anthropic-beta".into(), SPEED_BETA.into());
                    body.insert("speed".into(), json!(tier));
                }
            }
            Api::Responses => {
                headers.insert("Authorization".into(), format!("Bearer {}", self.api_key));
                body.insert("input".into(), messages);
                body.insert("stream".into(), json!(self.stream));
                body.insert("store".into(), json!(false));
                if let Some(effort) = effort {
                    body.insert("reasoning".into(), json!({ "effort": effort }));
                }
                if let Some(tier) = tier {
                    body.insert("service_tier".into(), json!(tier));
                }
            }
            Api::ChatCompletions => {
                headers.insert("Authorization".into(), format!("Bearer {}", self.api_key));
                body.insert("messages".into(), messages);
                body.insert("stream".into(), json!(self.stream));
                if let Some(effort) = effort {
                    body.insert("reasoning_effort".into(), json!(effort));
                }
                if let Some(tier) = tier {
                    body.insert("service_tier".into(), json!(tier));
                }
                if self.stream {
                    body.insert("stream_options".into(), json!({ "include_usage": true }));
                }
            }
        }
        Ok(Request {
            url,
            headers,
            body: Value::Object(body),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(base_url: &str, api: Api, model: &str) -> DetectConfig {
        DetectConfig {
            base_url: base_url.into(),
            api_key: "test-key".into(),
            model: model.into(),
            api,
            ..DetectConfig::default()
        }
    }

    #[test]
    fn resolves_codeg_anthropic_presets_with_v1_messages() {
        assert_eq!(
            Options::new(&cfg("https://api.deepseek.com/anthropic", Api::Messages, "claude-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://api.deepseek.com/anthropic/v1/messages"
        );
        assert_eq!(
            Options::new(&cfg("https://openrouter.ai/api", Api::Messages, "claude-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://openrouter.ai/api/v1/messages"
        );
        assert_eq!(
            Options::new(&cfg("https://api.anthropic.com", Api::Messages, "claude-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            Options::new(&cfg("https://api.anthropic.com/v1", Api::Messages, "claude-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            Options::new(&cfg("https://api.example.com/v1/messages", Api::Messages, "claude-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://api.example.com/v1/messages"
        );
    }

    #[test]
    fn resolves_openai_and_gemini_endpoints() {
        assert_eq!(
            Options::new(&cfg("https://api.openai.com", Api::Responses, "gpt-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://api.openai.com/v1/responses"
        );
        assert_eq!(
            Options::new(&cfg("https://openrouter.ai/api/v1", Api::ChatCompletions, "gpt-test"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            Options::new(&cfg("https://generativelanguage.googleapis.com", Api::Gemini, "gemini-2.5-pro"))
                .unwrap()
                .endpoint()
                .unwrap(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
        );
    }
}
