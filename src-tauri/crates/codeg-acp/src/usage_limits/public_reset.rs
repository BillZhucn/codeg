//! Public reset announcements. Only the language goes to the selected site,
//! never credentials, cookies or local usage data.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::agent::AgentType;
use crate::usage_limits::http;
use crate::usage_limits::model::UsageProblem;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResetSite {
    Codex,
    Antigravity,
}

impl ResetSite {
    fn host(self) -> &'static str {
        match self {
            Self::Codex => "didcodexreset.com",
            Self::Antigravity => "agyreset.com",
        }
    }

    fn enabled(self, settings: &super::model::UsageLimitsSettings) -> bool {
        let (enabled, agent) = match self {
            Self::Codex => (settings.codex_reset_tracker, AgentType::Codex),
            Self::Antigravity => (settings.agy_reset_tracker, AgentType::Antigravity),
        };
        settings.enabled && enabled && !settings.disabled_agents.contains(&agent)
    }

    // Hold a separate lock per site so an outage cannot block the other tracker.
    fn cache(self) -> &'static SiteCache {
        static CODEX: LazyLock<SiteCache> = LazyLock::new(SiteCache::default);
        static AGY: LazyLock<SiteCache> = LazyLock::new(SiteCache::default);
        match self {
            Self::Codex => &CODEX,
            Self::Antigravity => &AGY,
        }
    }
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const AUTO_TTL_SECS: i64 = 15 * 60;
const MIN_INTERVAL_SECS: i64 = 60;
const ERROR_RETRY_SECS: i64 = 5 * 60;
const MAX_RETRY_AFTER_SECS: u64 = 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicResetRecord {
    pub id: String,
    pub kind: String,
    pub reset_type: Option<String>,
    pub model_scope: Option<String>,
    pub announced_at: Option<DateTime<Utc>>,
    pub effective_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub text: String,
    pub translated_text: Option<String>,
    pub author_name: Option<String>,
    pub author_handle: Option<String>,
    pub source_url: Option<String>,
    pub detail_url: Option<String>,
    pub schedule_state: Option<String>,
    pub schedule_start_at: Option<DateTime<Utc>>,
    pub schedule_end_at: Option<DateTime<Utc>>,
    pub schedule_precision: Option<String>,
    pub schedule_constraint: Option<String>,
    pub schedule_timezone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicResetSnapshotData {
    pub latest_global: Option<PublicResetRecord>,
    pub latest_banked: Option<PublicResetRecord>,
    pub next_scheduled: Option<PublicResetRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PublicResetState {
    Available(PublicResetSnapshotData),
    Unavailable {
        message: String,
        last: Option<PublicResetSnapshotData>,
    },
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicResetStatus {
    pub state: PublicResetState,
    pub fetched_at: Option<DateTime<Utc>>,
    pub next_read_at: Option<DateTime<Utc>>,
    pub retry_at: Option<DateTime<Utc>>,
}

impl PublicResetStatus {
    pub fn disabled() -> Self {
        Self {
            state: PublicResetState::Disabled,
            fetched_at: None,
            next_read_at: None,
            retry_at: None,
        }
    }
}

#[derive(Debug, Clone)]
struct CacheSlot {
    status: PublicResetStatus,
    last_attempt: DateTime<Utc>,
    last_data: Option<PublicResetSnapshotData>,
}

type SiteCache = tokio::sync::Mutex<HashMap<Option<&'static str>, CacheSlot>>;

/// Maps app locales onto the language tags both trackers accept.
/// Unrecognized values become `None` so unknown params never trigger HTTP 422.
pub fn normalize_lang(raw: Option<&str>) -> Option<&'static str> {
    let lower = raw?.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    match lower.as_str() {
        "zh-cn" | "zh_cn" | "zh-hans" | "zh_hans" => Some("zh-CN"),
        "zh-tw" | "zh_tw" | "zh-hk" | "zh_hk" | "zh-hant" | "zh_hant" => Some("zh-HK"),
        _ if lower == "ja" || lower.starts_with("ja-") || lower.starts_with("ja_") => Some("ja"),
        _ if lower == "ko" || lower.starts_with("ko-") || lower.starts_with("ko_") => Some("ko"),
        _ if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") => Some("en"),
        _ => None,
    }
}

fn status_url(site: ResetSite, lang: Option<&'static str>) -> String {
    let base = format!("https://{}/openapi/v1/status", site.host());
    match lang {
        Some(tag) => format!("{base}?lang={tag}"),
        None => base,
    }
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_rfc3339(value: Option<&Value>) -> Option<DateTime<Utc>> {
    let raw = value.and_then(Value::as_str)?.trim();
    if raw.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn validate_detail_url(site: ResetSite, raw: Option<String>) -> Option<String> {
    let candidate = raw?;
    let parsed = url::Url::parse(&candidate).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    if !host.eq_ignore_ascii_case(site.host()) {
        return None;
    }
    if parsed.port().is_some() || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some(parsed.into())
}

fn validate_source_url(raw: Option<String>) -> Option<String> {
    let candidate = raw?;
    let parsed = url::Url::parse(&candidate).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    if host.is_empty() || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some(parsed.into())
}

fn parse_record(site: ResetSite, value: Option<&Value>) -> Option<PublicResetRecord> {
    let obj = value?.as_object()?;
    let id = non_empty_str(obj.get("id"))?;
    let kind = non_empty_str(obj.get("kind"))?;
    let text = obj
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let window = obj.get("scheduleWindow");
    let schedule_start_at = parse_rfc3339(window.and_then(|w| w.get("startAt")));
    let schedule_end_at = parse_rfc3339(window.and_then(|w| w.get("endAt")));
    let effective_at = parse_rfc3339(obj.get("effectiveAt"))
        .or(schedule_end_at)
        .or(schedule_start_at);
    let author = obj.get("author");
    let source = obj.get("source");
    Some(PublicResetRecord {
        id,
        kind,
        reset_type: non_empty_str(obj.get("resetType")),
        model_scope: non_empty_str(obj.get("scope").and_then(|s| s.get("modelScope"))),
        announced_at: parse_rfc3339(obj.get("announcedAt")),
        effective_at,
        completed_at: parse_rfc3339(obj.get("completedAt")),
        text,
        translated_text: non_empty_str(obj.get("translatedText")),
        author_name: non_empty_str(author.and_then(|a| a.get("displayName"))),
        author_handle: non_empty_str(author.and_then(|a| a.get("handle"))),
        source_url: validate_source_url(non_empty_str(source.and_then(|s| s.get("url")))),
        detail_url: validate_detail_url(site, non_empty_str(obj.get("detailUrl"))),
        schedule_state: non_empty_str(obj.get("scheduleState")),
        schedule_start_at,
        schedule_end_at,
        schedule_precision: non_empty_str(obj.get("schedulePrecision"))
            .or_else(|| non_empty_str(window.and_then(|w| w.get("precision")))),
        schedule_constraint: non_empty_str(obj.get("scheduleConstraint")),
        schedule_timezone: non_empty_str(obj.get("scheduleTimezone")),
    })
}

fn parse_status_response(
    site: ResetSite,
    body: &str,
) -> Result<PublicResetSnapshotData, String> {
    if body.trim_start().starts_with('<') {
        return Err("the reset tracker endpoint answered HTML".into());
    }
    let root: Value = serde_json::from_str(body)
        .map_err(|error| format!("invalid JSON from reset tracker: {error}"))?;
    if root.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err("reset tracker response returned ok=false".into());
    }
    let data = root
        .get("data")
        .filter(|value| value.is_object())
        .ok_or_else(|| "reset tracker response missing data object".to_string())?;
    Ok(PublicResetSnapshotData {
        latest_global: parse_record(site, data.get("latestGlobal")),
        latest_banked: parse_record(site, data.get("latestBanked")),
        next_scheduled: parse_record(site, data.get("nextScheduled")),
    })
}

enum FetchFailure {
    RateLimited {
        message: String,
        retry_after_secs: u64,
    },
    Other(String),
}

fn should_serve_cached(slot: &CacheSlot, now: DateTime<Utc>, manual: bool) -> bool {
    if slot.status.retry_at.is_some_and(|until| until > now) {
        return true;
    }
    let min_next = slot.last_attempt + chrono::Duration::seconds(MIN_INTERVAL_SECS);
    if min_next > now {
        return true;
    }
    if manual {
        return false;
    }
    matches!(slot.status.state, PublicResetState::Available(_))
        && slot
            .status
            .fetched_at
            .is_some_and(|at| at + chrono::Duration::seconds(AUTO_TTL_SECS) > now)
}

async fn fetch_with<F, Fut>(
    site: ResetSite,
    cache: &mut HashMap<Option<&'static str>, CacheSlot>,
    lang: Option<&'static str>,
    manual: bool,
    now: DateTime<Utc>,
    fetcher: F,
) -> PublicResetStatus
where
    F: FnOnce(String, DateTime<Utc>) -> Fut,
    Fut: std::future::Future<Output = Result<PublicResetSnapshotData, FetchFailure>>,
{
    if let Some(slot) = cache
        .get(&lang)
        .filter(|slot| should_serve_cached(slot, now, manual))
    {
        return slot.status.clone();
    }

    let previous = cache.get(&lang).cloned();
    let previous_data = previous.as_ref().and_then(|slot| slot.last_data.clone());
    let previous_fetched_at = previous.as_ref().and_then(|slot| slot.status.fetched_at);
    let next_read_at = Some(now + chrono::Duration::seconds(MIN_INTERVAL_SECS));

    let url = status_url(site, lang);
    let (status, last_data) = match fetcher(url, now).await {
        Ok(data) => (
            PublicResetStatus {
                state: PublicResetState::Available(data.clone()),
                fetched_at: Some(now),
                next_read_at,
                retry_at: None,
            },
            Some(data),
        ),
        Err(FetchFailure::RateLimited {
            message,
            retry_after_secs,
        }) => {
            let wait = retry_after_secs.clamp(MIN_INTERVAL_SECS as u64, MAX_RETRY_AFTER_SECS);
            let retry_at = Some(now + chrono::Duration::seconds(wait as i64));
            tracing::warn!(
                target: "codeg_lib::usage_limits::public_reset",
                retry_after_secs = wait,
                host = site.host(),
                "public reset tracker returned 429"
            );
            (
                PublicResetStatus {
                    state: PublicResetState::Unavailable {
                        message,
                        last: previous_data.clone(),
                    },
                    fetched_at: previous_fetched_at,
                    next_read_at,
                    retry_at,
                },
                previous_data,
            )
        }
        Err(FetchFailure::Other(message)) => {
            let retry_at = Some(now + chrono::Duration::seconds(ERROR_RETRY_SECS));
            tracing::warn!(
                target: "codeg_lib::usage_limits::public_reset",
                error = %message,
                host = site.host(),
                "failed to fetch public reset status"
            );
            (
                PublicResetStatus {
                    state: PublicResetState::Unavailable {
                        message,
                        last: previous_data.clone(),
                    },
                    fetched_at: previous_fetched_at,
                    next_read_at,
                    retry_at,
                },
                previous_data,
            )
        }
    };

    cache.insert(
        lang,
        CacheSlot {
            status: status.clone(),
            last_attempt: now,
            last_data,
        },
    );
    status
}

async fn fetch_remote(
    site: ResetSite,
    url: String,
    now: DateTime<Utc>,
) -> Result<PublicResetSnapshotData, FetchFailure> {
    let headers = [
        ("Accept", "application/json".to_string()),
        (
            "User-Agent",
            format!("codeg/{}", env!("CARGO_PKG_VERSION")),
        ),
    ];
    let answer = http::get(&url, &[site.host()], &headers, "", REQUEST_TIMEOUT)
        .await
        .map_err(|problem| match problem {
            UsageProblem::Failed { message } => FetchFailure::Other(message),
            other => FetchFailure::Other(format!("{other:?}")),
        })?;
    if answer.status == 429 {
        let retry_after_secs = http::retry_after_secs(answer.retry_after.as_deref(), now);
        return Err(FetchFailure::RateLimited {
            message: "rate limited".into(),
            retry_after_secs,
        });
    }
    if let Some(problem) = http::status_problem(&answer, "") {
        let message = match problem {
            UsageProblem::Failed { message } => message,
            other => format!("{other:?}"),
        };
        return Err(FetchFailure::Other(message));
    }
    parse_status_response(site, &answer.body).map_err(FetchFailure::Other)
}

/// Reads usage-limits settings and returns either `Disabled` or the cached
/// public reset status. Boxed once here so the root crate avoids
/// directly awaiting `settings::load`.
#[codeg_macros::boxed_async]
pub async fn status(
    db: &crate::db::AppDatabase,
    site: ResetSite,
    lang: Option<String>,
    manual: bool,
) -> PublicResetStatus {
    let settings = super::settings::load(&db.conn).await;
    if !site.enabled(&settings) {
        return PublicResetStatus::disabled();
    }
    let normalized = normalize_lang(lang.as_deref());
    let mut cache = site.cache().lock().await;
    fetch_with(site, &mut cache, normalized, manual, Utc::now(), |url, now| {
        fetch_remote(site, url, now)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    const SAMPLE_PAYLOAD: &str = r#"{
      "ok": true,
      "data": {
        "currentTime": "2026-12-19T16:21:53.069Z",
        "timeZone": "America/Los_Angeles",
        "latestGlobal": {
          "id": "2131602423676641488",
          "kind": "reset_completed",
          "resetType": "global",
          "announcedAt": "2026-12-12T04:09:55.000Z",
          "effectiveAt": null,
          "text": "Happy GPT-6.3 Astra day. Reset landed.",
          "translatedText": "GPT-6.3 Astra 日快乐。重置已生效。",
          "author": { "displayName": "Tibo", "handle": "thsottiaux" },
          "source": { "url": "https://x.com/thsottiaux/status/2131602423676641488" },
          "scheduleState": null,
          "scheduleConstraint": null,
          "scheduleTimezone": null,
          "completedAt": null,
          "detailUrl": "https://didcodexreset.com/zh/history/1797048595000.html?event=2131602423676641488"
        },
        "latestBanked": {
          "id": "2125853628250599730",
          "kind": "reset_completed",
          "resetType": "banked",
          "announcedAt": "2026-11-26T07:26:16.000Z",
          "effectiveAt": null,
          "text": "Banked reset is online",
          "translatedText": "预存的重置现已可用",
          "author": { "displayName": "Tibo", "handle": "thsottiaux" },
          "source": { "url": "https://x.com/thsottiaux/status/2125853628250599730" },
          "detailUrl": "https://didcodexreset.com/zh/history/1795677976000.html?event=2125853628250599730"
        },
        "nextScheduled": {
          "id": "2134162240869916889",
          "kind": "reset_scheduled",
          "resetType": "global",
          "announcedAt": "2026-12-19T05:41:43.000Z",
          "effectiveAt": null,
          "scheduleWindow": {
            "startAt": "2026-12-19T23:00:00.000Z",
            "endAt": "2026-12-20T00:00:00.000Z"
          },
          "text": "OK fine. Reset landing tomorrow by 4pm PST.",
          "translatedText": "好吧。最迟明天下午 4 点（PST）就会重置。",
          "author": { "displayName": "Tibo", "handle": "thsottiaux" },
          "source": { "url": "https://x.com/thsottiaux/status/2134162240869916889" },
          "scheduleState": "pending",
          "scheduleConstraint": "deadline",
          "scheduleTimezone": "PST",
          "detailUrl": "https://didcodexreset.com/zh/history/1797658903000.html?event=2134162240869916889"
        }
      }
    }"#;

    #[test]
    fn separates_sites_and_preserves_affected_models() {
        let agy = ResetSite::Antigravity;
        assert!(!std::ptr::eq(agy.cache(), ResetSite::Codex.cache()));
        assert_eq!(
            status_url(agy, normalize_lang(Some("zh-CN"))),
            "https://agyreset.com/openapi/v1/status?lang=zh-CN"
        );
        let body = r#"{"ok":true,"data":{
            "latestGlobal":{"id":"1","kind":"reset_completed","resetType":"global",
                "scope":{"modelScope":"gemini"},"translatedText":"Gemini 已重置",
                "detailUrl":"https://agyreset.com/zh/history/1"},
            "latestBanked":null,
            "nextScheduled":{"id":"2","kind":"reset_scheduled","scheduleState":"pending",
                "detailUrl":"https://didcodexreset.com/history/2"}
        }}"#;
        let parsed = parse_status_response(agy, body).unwrap();
        let latest = parsed.latest_global.unwrap();
        assert_eq!(latest.model_scope.as_deref(), Some("gemini"));
        assert_eq!(latest.translated_text.as_deref(), Some("Gemini 已重置"));
        assert_eq!(latest.detail_url.as_deref(), Some("https://agyreset.com/zh/history/1"));
        assert!(parsed.next_scheduled.unwrap().detail_url.is_none());
        let codex = parse_status_response(ResetSite::Codex, body).unwrap();
        assert!(codex.latest_global.unwrap().detail_url.is_none());
    }

    #[test]
    fn respects_independent_tracker_and_agent_settings() {
        let mut settings = crate::usage_limits::model::UsageLimitsSettings {
            enabled: true,
            codex_reset_tracker: false,
            ..Default::default()
        };
        assert!(ResetSite::Antigravity.enabled(&settings));
        assert!(!ResetSite::Codex.enabled(&settings));
        settings.agy_reset_tracker = false;
        assert!(!ResetSite::Antigravity.enabled(&settings));
        settings.agy_reset_tracker = true;
        settings.disabled_agents.push(AgentType::Antigravity);
        assert!(!ResetSite::Antigravity.enabled(&settings));
        settings.disabled_agents.clear();
        settings.enabled = false;
        assert!(!ResetSite::Antigravity.enabled(&settings));
    }

    #[test]
    fn normalizes_only_supported_languages() {
        assert_eq!(normalize_lang(Some("zh-CN")), Some("zh-CN"));
        assert_eq!(normalize_lang(Some("zh_hans")), Some("zh-CN"));
        assert_eq!(normalize_lang(Some("zh-TW")), Some("zh-HK"));
        assert_eq!(normalize_lang(Some("zh-hk")), Some("zh-HK"));
        assert_eq!(normalize_lang(Some("ja-JP")), Some("ja"));
        assert_eq!(normalize_lang(Some("ko")), Some("ko"));
        assert_eq!(normalize_lang(Some("en-US")), Some("en"));
        assert_eq!(normalize_lang(Some("de")), None);
        assert_eq!(normalize_lang(Some("fr-FR")), None);
        assert_eq!(normalize_lang(Some("en&evil=1")), None);
        assert_eq!(normalize_lang(Some("")), None);
        assert_eq!(normalize_lang(None), None);
    }

    #[test]
    fn parses_status_payload_and_schedule_window_fallback() {
        let parsed = parse_status_response(ResetSite::Codex, SAMPLE_PAYLOAD).expect("valid payload");
        let global = parsed.latest_global.expect("latestGlobal");
        assert_eq!(global.id, "2131602423676641488");
        assert_eq!(global.author_name.as_deref(), Some("Tibo"));
        assert_eq!(
            global.detail_url.as_deref(),
            Some("https://didcodexreset.com/zh/history/1797048595000.html?event=2131602423676641488")
        );

        let banked = parsed.latest_banked.expect("latestBanked");
        assert_eq!(banked.reset_type.as_deref(), Some("banked"));

        let next = parsed.next_scheduled.expect("nextScheduled");
        assert_eq!(next.schedule_state.as_deref(), Some("pending"));
        assert_eq!(next.schedule_end_at, next.effective_at);
        assert_eq!(next.schedule_constraint.as_deref(), Some("deadline"));
        assert_eq!(next.schedule_timezone.as_deref(), Some("PST"));
        assert_eq!(
            next.schedule_start_at.map(|d| d.to_rfc3339()),
            Some("2026-12-19T23:00:00+00:00".to_string())
        );
        assert_eq!(
            next.effective_at.map(|d| d.to_rfc3339()),
            Some("2026-12-20T00:00:00+00:00".to_string())
        );
    }

    #[test]
    fn preserves_date_window_when_effective_at_is_the_start() {
        let parsed = parse_status_response(
            ResetSite::Codex,
            r#"{"ok":true,"data":{"nextScheduled":{
                "id":"schedule","kind":"reset_scheduled","schedulePrecision":"date",
                "effectiveAt":"2026-12-29T08:00:00Z",
                "scheduleWindow":{"startAt":"2026-12-29T08:00:00Z","endAt":"2026-12-30T08:00:00Z"}
            }}}"#,
        )
        .unwrap();
        let next = parsed.next_scheduled.unwrap();
        assert_eq!(next.schedule_precision.as_deref(), Some("date"));
        assert_eq!(next.schedule_start_at, next.effective_at);
        assert_eq!(
            next.schedule_end_at.unwrap().to_rfc3339(),
            "2026-12-30T08:00:00+00:00"
        );
    }

    #[test]
    fn rejects_unsafe_urls_and_invalid_envelopes() {
        let unsafe_payload = r#"{
          "ok": true,
          "data": {
            "latestGlobal": {
              "id": "1",
              "kind": "reset_completed",
              "text": "test",
              "source": { "url": "javascript:alert(1)" },
              "detailUrl": "https://evil.example/phish"
            },
            "latestBanked": {
              "id": "2",
              "kind": "reset_completed",
              "text": "test2",
              "source": { "url": "http://x.com/foo" },
              "detailUrl": "https://didcodexreset.com:8443/x"
            }
          }
        }"#;
        let parsed = parse_status_response(ResetSite::Codex, unsafe_payload).expect("valid envelope");
        let first = parsed.latest_global.unwrap();
        assert_eq!(first.source_url, None);
        assert_eq!(first.detail_url, None);
        let second = parsed.latest_banked.unwrap();
        assert_eq!(second.source_url, None);
        assert_eq!(second.detail_url, None);

        assert!(parse_status_response(ResetSite::Codex, "<html>blocked</html>").is_err());
        assert!(parse_status_response(ResetSite::Codex, r#"{"ok":false,"data":{}}"#).is_err());
        assert!(parse_status_response(ResetSite::Codex, r#"{"ok":true}"#).is_err());
    }

    #[tokio::test]
    async fn caches_with_ttl_manual_cooldown_and_error_backoff() {
        let mut cache = HashMap::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let t0 = DateTime::parse_from_rfc3339("2026-12-19T16:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let sample = parse_status_response(ResetSite::Codex, SAMPLE_PAYLOAD).unwrap();

        // First call fetches.
        let calls_ref = Arc::clone(&calls);
        let sample_ref = sample.clone();
        let first = fetch_with(ResetSite::Codex, &mut cache, Some("zh-CN"), false, t0, move |_url, _now| async move {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            Ok(sample_ref)
        })
        .await;
        assert!(matches!(first.state, PublicResetState::Available(_)));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Auto call within TTL hits cache.
        let calls_ref = Arc::clone(&calls);
        let _ = fetch_with(
            ResetSite::Codex,
            &mut cache,
            Some("zh-CN"),
            false,
            t0 + chrono::Duration::minutes(5),
            move |_url, _now| async move {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Err(FetchFailure::Other("should not call".into()))
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Manual call within 60s cooldown hits cache.
        let calls_ref = Arc::clone(&calls);
        let _ = fetch_with(
            ResetSite::Codex,
            &mut cache,
            Some("zh-CN"),
            true,
            t0 + chrono::Duration::seconds(30),
            move |_url, _now| async move {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Err(FetchFailure::Other("should not call".into()))
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Manual call after 60s fetches; 429 preserves last data and sets backoff.
        let calls_ref = Arc::clone(&calls);
        let t_rl = t0 + chrono::Duration::seconds(90);
        let rate_limited = fetch_with(ResetSite::Codex, &mut cache, Some("zh-CN"), true, t_rl, move |_url, _now| async move {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            Err(FetchFailure::RateLimited {
                message: "rate limited".into(),
                retry_after_secs: 180,
            })
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        match rate_limited.state {
            PublicResetState::Unavailable { message, last } => {
                assert_eq!(message, "rate limited");
                assert_eq!(last, Some(sample.clone()));
            }
            other => panic!("expected Unavailable, got {other:?}"),
        }
        assert_eq!(
            rate_limited.retry_at,
            Some(t_rl + chrono::Duration::seconds(180))
        );
        assert_eq!(rate_limited.fetched_at, Some(t0));

        // Even manual call during 429 backoff stays cached.
        let calls_ref = Arc::clone(&calls);
        let sample_retry = sample.clone();
        let _ = fetch_with(
            ResetSite::Codex,
            &mut cache,
            Some("zh-CN"),
            true,
            t_rl + chrono::Duration::seconds(120),
            move |_url, _now| async move {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Ok(sample_retry)
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Once 429 backoff expires, even an auto call retries even though
        // `fetched_at` (t0) is still within the 15-minute success TTL.
        let calls_ref = Arc::clone(&calls);
        let t_after_backoff = t_rl + chrono::Duration::seconds(181);
        let recovered = fetch_with(
            ResetSite::Codex,
            &mut cache,
            Some("zh-CN"),
            false,
            t_after_backoff,
            move |_url, _now| async move {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Ok(sample)
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(matches!(recovered.state, PublicResetState::Available(_)));
        assert_eq!(recovered.fetched_at, Some(t_after_backoff));
    }
}
