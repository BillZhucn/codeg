//! Bounded local history for quota windows and balance/credits points.
//!
//! Persisted as non-secret JSON in `app_metadata` under [`USAGE_HISTORY_KEY`].
//! Each report's series is isolated by its login fingerprint so account
//! switches never mix samples; fingerprints are never returned to the frontend.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use super::model::{
    UsageFigures, UsageHistoryBalancePoint, UsageHistoryPoint, UsageHistoryWindowPoint,
    UsageLimitsHistorySnapshot, UsageReportHistory, UsageSource,
};

pub const USAGE_HISTORY_KEY: &str = "usage_limits_history_v1";
const RETENTION_DAYS: i64 = 30;
const MAX_POINTS_PER_REPORT: usize = 400;
const MAX_REPORTS: usize = 24;
const HEARTBEAT_SECS: i64 = 900;
const COALESCE_SECS: i64 = 60;
const PERCENT_EPSILON: f64 = 0.1;
const BALANCE_EPSILON: f64 = 0.0001;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PersistedUsageHistory {
    pub entries: BTreeMap<String, PersistedReportHistory>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersistedReportHistory {
    #[serde(default)]
    pub fingerprint: Option<String>,
    pub source: UsageSource,
    #[serde(default)]
    pub provider_name: Option<String>,
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coalesce_anchor_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub points: Vec<UsageHistoryPoint>,
}

fn opt_float_close(a: Option<f64>, b: Option<f64>, eps: f64) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() <= eps,
        (None, None) => true,
        _ => false,
    }
}

fn windows_nearly_equal(a: &[UsageHistoryWindowPoint], b: &[UsageHistoryWindowPoint]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(x, y)| {
        x.id == y.id
            && x.kind == y.kind
            && (x.used_percent - y.used_percent).abs() <= PERCENT_EPSILON
            && x.resets_at == y.resets_at
            && x.duration_mins == y.duration_mins
    })
}

fn balances_nearly_equal(a: &[UsageHistoryBalancePoint], b: &[UsageHistoryBalancePoint]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(x, y)| {
        x.id == y.id
            && x.unit == y.unit
            && opt_float_close(x.used, y.used, BALANCE_EPSILON)
            && opt_float_close(x.remaining, y.remaining, BALANCE_EPSILON)
            && opt_float_close(x.limit, y.limit, BALANCE_EPSILON)
    })
}

fn points_nearly_equal(a: &UsageHistoryPoint, b: &UsageHistoryPoint) -> bool {
    a.reset_credits == b.reset_credits
        && windows_nearly_equal(&a.windows, &b.windows)
        && balances_nearly_equal(&a.balances, &b.balances)
}

fn is_reset_transition(prev: &UsageHistoryPoint, next: &UsageHistoryPoint) -> bool {
    for nw in &next.windows {
        if let Some(pw) = prev.windows.iter().find(|w| w.id == nw.id) {
            if let (Some(pr), Some(nr)) = (pw.resets_at, nw.resets_at) {
                if (nr - pr).num_seconds().abs() > 60 {
                    return true;
                }
            }
            if pw.used_percent - nw.used_percent > 5.0 {
                return true;
            }
        }
    }
    false
}

fn point_from_figures(figures: &UsageFigures, at: DateTime<Utc>) -> UsageHistoryPoint {
    let mut windows: Vec<UsageHistoryWindowPoint> = figures
        .windows
        .iter()
        .filter(|w| w.used_percent.is_finite())
        .map(|w| UsageHistoryWindowPoint {
            id: w.id.clone(),
            kind: w.kind,
            used_percent: w.used_percent,
            resets_at: w.resets_at,
            duration_mins: w.duration_mins,
        })
        .collect();
    windows.sort_by(|a, b| a.id.cmp(&b.id));

    let mut balances: Vec<UsageHistoryBalancePoint> = figures
        .balances
        .iter()
        .map(|b| UsageHistoryBalancePoint {
            id: b.id.clone(),
            label: b.label.clone(),
            unit: b.unit.clone(),
            used: b.used.filter(|v| v.is_finite()),
            remaining: b.remaining.filter(|v| v.is_finite()),
            limit: b.limit.filter(|v| v.is_finite()),
        })
        .collect();
    balances.sort_by(|a, b| a.id.cmp(&b.id));

    UsageHistoryPoint {
        at,
        windows,
        balances,
        reset_credits: figures.reset_credits,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn record_sample(
    history: &mut PersistedUsageHistory,
    report_id: &str,
    source: UsageSource,
    provider_name: Option<&str>,
    account_label: Option<&str>,
    fingerprint: Option<&str>,
    figures: &UsageFigures,
    now: DateTime<Utc>,
) -> bool {
    if figures.is_empty() {
        return false;
    }
    let next = point_from_figures(figures, now);
    if next.windows.is_empty() && next.balances.is_empty() && next.reset_credits.is_none() {
        return false;
    }
    let cutoff = now - Duration::days(RETENTION_DAYS);
    let mut changed = false;

    let entry = history
        .entries
        .entry(report_id.to_string())
        .or_insert_with(|| PersistedReportHistory {
            fingerprint: fingerprint.map(str::to_string),
            source,
            provider_name: provider_name.map(str::to_string),
            account_label: account_label.map(str::to_string),
            coalesce_anchor_at: None,
            points: Vec::new(),
        });

    if entry.fingerprint.as_deref() != fingerprint {
        entry.fingerprint = fingerprint.map(str::to_string);
        entry.points.clear();
        // A signal for the new account can arrive before its labels. Never
        // show it under the previous login's name.
        entry.account_label = None;
        entry.provider_name = None;
        entry.coalesce_anchor_at = None;
        changed = true;
    }
    if entry.source != source {
        entry.source = source;
        changed = true;
    }
    if provider_name.is_some() && entry.provider_name.as_deref() != provider_name {
        entry.provider_name = provider_name.map(str::to_string);
        changed = true;
    }
    if account_label.is_some() && entry.account_label.as_deref() != account_label {
        entry.account_label = account_label.map(str::to_string);
        changed = true;
    }

    let before_len = entry.points.len();
    entry.points.retain(|p| p.at >= cutoff);
    if entry.points.len() != before_len {
        changed = true;
    }
    if entry.points.is_empty() {
        entry.coalesce_anchor_at = None;
    }

    if let Some(last) = entry.points.last_mut() {
        let elapsed = (now - last.at).num_seconds();
        if elapsed < 0 {
            return changed;
        }
        if points_nearly_equal(last, &next) && elapsed < HEARTBEAT_SECS {
            return changed;
        }
        let anchor = entry.coalesce_anchor_at.unwrap_or(last.at);
        let since_anchor = (now - anchor).num_seconds();
        if (0..COALESCE_SECS).contains(&since_anchor) && !is_reset_transition(last, &next) {
            *last = next;
            entry.coalesce_anchor_at = Some(anchor);
            return true;
        }
    }

    entry.points.push(next);
    entry.coalesce_anchor_at = Some(now);
    if entry.points.len() > MAX_POINTS_PER_REPORT {
        let drop_count = entry.points.len() - MAX_POINTS_PER_REPORT;
        entry.points.drain(..drop_count);
    }

    if history.entries.len() > MAX_REPORTS {
        let mut ranked: Vec<(String, Option<DateTime<Utc>>)> = history
            .entries
            .iter()
            .map(|(id, item)| (id.clone(), item.points.last().map(|p| p.at)))
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        for (id, _) in ranked.into_iter().skip(MAX_REPORTS) {
            history.entries.remove(&id);
        }
    }

    true
}

/// Returns the non-secret history snapshot for the requested active reports
/// (matched by `(report_id, fingerprint)` so another login's points never leak).
pub fn snapshot_for(
    history: &PersistedUsageHistory,
    active_reports: &[(String, Option<String>)],
    range_secs: Option<i64>,
    now: DateTime<Utc>,
) -> UsageLimitsHistorySnapshot {
    let cutoff = range_secs.map(|s| now - Duration::seconds(s.max(0)));
    let mut reports = Vec::new();
    for (report_id, active_fp) in active_reports {
        let Some(entry) = history.entries.get(report_id) else {
            continue;
        };
        if entry.fingerprint.as_deref() != active_fp.as_deref() {
            continue;
        }
        let points: Vec<UsageHistoryPoint> = entry
            .points
            .iter()
            .filter(|p| cutoff.is_none_or(|c| p.at >= c))
            .cloned()
            .collect();
        if points.is_empty() {
            continue;
        }
        reports.push(UsageReportHistory {
            report_id: report_id.clone(),
            source: entry.source,
            provider_name: entry.provider_name.clone(),
            account_label: entry.account_label.clone(),
            points,
        });
    }
    UsageLimitsHistorySnapshot { reports }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_limits::model::{BalanceUnit, UsageBalance, UsageWindow, WindowKind};

    fn at(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + secs, 0).unwrap()
    }

    fn figures(pct: f64, reset_secs: i64, balance_remaining: Option<f64>) -> UsageFigures {
        let balances = balance_remaining
            .map(|r| {
                let mut b = UsageBalance::new("credits", "Credits", BalanceUnit::Credits);
                b.remaining = Some(r);
                b
            })
            .into_iter()
            .collect();
        UsageFigures {
            windows: vec![UsageWindow {
                id: "five_hour".into(),
                kind: WindowKind::Session,
                label: "Session".into(),
                scope_label: None,
                used_percent: pct,
                resets_at: Some(at(reset_secs)),
                duration_mins: Some(300),
                model_scope: Vec::new(),
            }],
            balances,
            reset_credits: None,
        }
    }

    #[test]
    fn dedupes_unchanged_coalesces_bursts_and_keeps_heartbeat_and_resets() {
        let mut h = PersistedUsageHistory::default();
        assert!(record_sample(
            &mut h,
            "claude:1",
            UsageSource::Claude,
            None,
            Some("a@example.com"),
            Some("fp-1"),
            &figures(10.0, 18_000, None),
            at(0),
        ));
        // Unchanged inside heartbeat -> skipped.
        assert!(!record_sample(
            &mut h,
            "claude:1",
            UsageSource::Claude,
            None,
            Some("a@example.com"),
            Some("fp-1"),
            &figures(10.05, 18_000, None),
            at(300),
        ));
        assert_eq!(h.entries["claude:1"].points.len(), 1);

        // Changed burst within 60s -> coalesced in place.
        assert!(record_sample(
            &mut h,
            "claude:1",
            UsageSource::Claude,
            None,
            Some("a@example.com"),
            Some("fp-1"),
            &figures(14.0, 18_000, None),
            at(30),
        ));
        assert_eq!(h.entries["claude:1"].points.len(), 1);
        assert_eq!(h.entries["claude:1"].points[0].windows[0].used_percent, 14.0);

        // Window reset within 60s -> preserved as new point.
        assert!(record_sample(
            &mut h,
            "claude:1",
            UsageSource::Claude,
            None,
            Some("a@example.com"),
            Some("fp-1"),
            &figures(1.0, 36_000, None),
            at(45),
        ));
        assert_eq!(h.entries["claude:1"].points.len(), 2);

        // Unchanged past heartbeat -> appended.
        assert!(record_sample(
            &mut h,
            "claude:1",
            UsageSource::Claude,
            None,
            Some("a@example.com"),
            Some("fp-1"),
            &figures(1.0, 36_000, None),
            at(45 + HEARTBEAT_SECS),
        ));
        assert_eq!(h.entries["claude:1"].points.len(), 3);
    }

    #[test]
    fn coalescing_anchor_prevents_indefinite_overwrite_on_steady_updates() {
        let mut h = PersistedUsageHistory::default();
        for (step, remaining) in [100.0, 99.0, 98.0, 97.0, 96.0, 95.0].into_iter().enumerate() {
            assert!(record_sample(
                &mut h,
                "codex:1",
                UsageSource::Codex,
                None,
                Some("u@example.com"),
                Some("fp-1"),
                &figures(10.0 + step as f64, 18_000, Some(remaining)),
                at(step as i64 * 30),
            ));
        }
        let points = &h.entries["codex:1"].points;
        assert_eq!(points.len(), 3);
        assert_eq!(points[0].balances[0].remaining, Some(99.0));
        assert_eq!(points[1].balances[0].remaining, Some(97.0));
        assert_eq!(points[2].balances[0].remaining, Some(95.0));
    }

    #[test]
    fn isolates_by_fingerprint_prunes_retention_and_caps_points() {
        let mut h = PersistedUsageHistory::default();
        for i in 0..(MAX_POINTS_PER_REPORT + 20) {
            record_sample(
                &mut h,
                "codex:1",
                UsageSource::Codex,
                None,
                Some("u@example.com"),
                Some("fp-a"),
                &figures((i % 90) as f64, 18_000 + i as i64 * 600, Some(100.0 - i as f64 * 0.1)),
                at(i as i64 * 120),
            );
        }
        assert_eq!(h.entries["codex:1"].points.len(), MAX_POINTS_PER_REPORT);

        let now = at((MAX_POINTS_PER_REPORT as i64 + 20) * 120);
        let snap = snapshot_for(
            &h,
            &[("codex:1".into(), Some("fp-a".into()))],
            Some(3600),
            now,
        );
        assert_eq!(snap.reports.len(), 1);
        let json = serde_json::to_string(&snap).unwrap();
        assert!(!json.contains("fp-a"));

        // Mismatched fingerprint returns nothing.
        assert!(snapshot_for(
            &h,
            &[("codex:1".into(), Some("fp-b".into()))],
            Some(3600),
            now,
        )
        .reports
        .is_empty());

        // Switching login resets points for that report.
        assert!(record_sample(
            &mut h,
            "codex:1",
            UsageSource::Codex,
            None,
            Some("b@example.com"),
            Some("fp-b"),
            &figures(5.0, 18_000, Some(20.0)),
            now + Duration::seconds(60),
        ));
        assert_eq!(h.entries["codex:1"].points.len(), 1);

        // Old points beyond retention window are dropped.
        let far = now + Duration::days(RETENTION_DAYS + 2);
        assert!(record_sample(
            &mut h,
            "codex:1",
            UsageSource::Codex,
            None,
            Some("b@example.com"),
            Some("fp-b"),
            &figures(8.0, 18_000, Some(19.0)),
            far,
        ));
        assert_eq!(h.entries["codex:1"].points.len(), 1);
    }
}
