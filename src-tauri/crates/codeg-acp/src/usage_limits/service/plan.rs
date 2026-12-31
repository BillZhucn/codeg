//! Pure scheduling decisions. Times are UTC except for a user's daily HH:MM
//! and its local calendar day. Each slot is consumed before any model call.
use chrono::{DateTime, Duration, Local, NaiveDate, NaiveTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use super::reset::{stable, window, GRACE, IDS, JITTER};
use crate::usage_limits::model::{
    CodexWakeFailure as Failure, CodexWakeRule as Rule, CodexWakeStatus as Status, UsageFigures,
};

type Time = DateTime<Utc>;

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Clock {
    reset: Option<Time>,
    used: bool,
    /// A rejected call gets one retry, after another fresh read.
    retry: Option<Time>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Verification {
    since: Time,
    sample_at: Option<Time>,
    candidate: Option<Time>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Plan {
    pub(super) fingerprint: String,
    // Old books predate named sources. Their grants were made for the
    // default account only, never for a later user of the same home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) instance: Option<codeg_protocol::agent::AgentInstanceId>,
    // Two homes can name the same member. Remember which actual reset
    // slots were reserved so their reads need not finish at the same instant.
    #[serde(default)]
    pub(super) reserved_slots: [Option<Time>; 2],
    clocks: [Clock; 2],
    daily_since: Time,
    last_daily: Option<NaiveDate>,
    checking: [Option<Verification>; 2],
    pub(super) status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) failure: Option<Failure>,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct Decision {
    pub(super) read: bool,
    pub(super) send: [bool; 2],
    pub(super) slots: [Option<Time>; 2],
    pub(super) due: Option<Time>,
}

impl Decision {
    fn wake_at(&mut self, time: Time) {
        self.due = Some(self.due.map_or(time, |t| t.min(time)));
    }
}

pub(super) fn local_time(value: &str) -> Option<NaiveTime> {
    let t = NaiveTime::parse_from_str(value, "%H:%M").ok()?;
    (t.format("%H:%M").to_string() == value).then_some(t)
}

/// Local calendar dates, not 24h offsets. Skip a missing spring hour, take
/// the first occurrence of a repeated hour. Include yesterday for 23:59.
fn daily_slot<T: TimeZone>(
    zone: &T,
    now: Time,
    time: NaiveTime,
    since: Time,
    last: Option<NaiveDate>,
) -> Option<(NaiveDate, Time)> {
    let today = now.with_timezone(zone).date_naive();
    [-1, 0, 1, 2].into_iter().find_map(|offset| {
        let day = today + Duration::days(offset);
        let at = zone.from_local_datetime(&day.and_time(time)).earliest()?.with_timezone(&Utc);
        (last.is_none_or(|d| day > d) && at >= since && at + GRACE > now).then_some((day, at))
    })
}

fn enabled(rule: &Rule) -> [bool; 2] {
    [rule.five_hour, rule.weekly]
}

fn baseline(figures: &UsageFigures, index: usize) -> Clock {
    let w = window(figures, IDS[index]);
    Clock {
        reset: w.and_then(|w| w.resets_at),
        used: w.is_some_and(|w| w.used_percent > 0.0),
        retry: None,
    }
}

impl Plan {
    pub(super) fn new(fingerprint: String, figures: &UsageFigures, now: Time) -> Self {
        Self {
            fingerprint,
            instance: None,
            reserved_slots: [None; 2],
            clocks: [baseline(figures, 0), baseline(figures, 1)],
            daily_since: now,
            last_daily: None,
            checking: [None, None],
            status: Status::Waiting,
            failure: None,
        }
    }

    pub(super) fn edit(&mut self, old: &Rule, new: &Rule, figures: &UsageFigures, now: Time) {
        for (i, on) in enabled(new).into_iter().enumerate() {
            if on != enabled(old)[i] || (i == 0 && old.daily_at != new.daily_at) {
                self.clocks[i] = baseline(figures, i);
                if i == 0 {
                    self.daily_since = now;
                }
                self.checking[i] = None;
            }
        }
        if self.checking.iter().all(Option::is_none) && self.status == Status::Checking {
            self.status = Status::Waiting;
        }
    }

    /// A successful or ambiguous submission can only lead to reads. A single
    /// sample, two views of one cached sample, or a past timestamp never suffice.
    fn verify(&mut self, i: usize, sample: Option<(Time, &UsageFigures)>, now: Time) -> bool {
        let Some(check) = &mut self.checking[i] else { return false };
        if now >= check.since + GRACE {
            self.checking[i] = None;
            self.status = Status::Unconfirmed;
            return false;
        }
        let Some((at, figures)) = sample else { return true };
        if at <= check.since || check.sample_at.is_some_and(|last| at <= last) {
            return true;
        }
        let reset = window(figures, IDS[i]).and_then(|w| w.resets_at)
            .filter(|t| *t > now && *t > check.since + JITTER);
        if stable(check.candidate, reset) {
            self.clocks[i].reset = reset;
            self.checking[i] = None;
            self.status = Status::Confirmed;
            return false;
        }
        if reset != check.candidate {
            check.sample_at = Some(at);
            check.candidate = reset;
        }
        true
    }

    /// `sample` must be the latest successful full read for the same account.
    /// Live snapshots can veto sending, but cannot authorize it.
    pub(super) fn step(
        &mut self,
        rule: &Rule,
        now: Time,
        sample: Option<(Time, &UsageFigures)>,
        live: Option<&UsageFigures>,
    ) -> Decision {
        let mut decision = Decision::default();
        let exhausted = |f: &UsageFigures| IDS.iter().any(|id|
            window(f, id).is_some_and(|w| w.used_percent >= 100.0));
        for (i, on) in enabled(rule).into_iter().enumerate() {
            if !on {
                continue;
            }
            if self.verify(i, sample, now) {
                decision.read = true;
                continue;
            }
            let clock = &mut self.clocks[i];
            let daily = if i == 0 { rule.daily_at.as_deref() } else { None };
            let slot = daily.and_then(local_time).and_then(|time| {
                daily_slot(&Local, now, time, self.daily_since, self.last_daily)
            });
            let row = sample.and_then(|(_, f)| window(f, IDS[i]));
            let next = row.and_then(|w| w.resets_at);
            let retry = clock.retry;
            let due = if let Some(at) = retry {
                at
            } else if daily.is_some() {
                let Some((_, at)) = slot else { continue };
                at
            } else {
                // Preserve a scheduled edge until a post-edge read resolves it.
                // Fresh evidence of an early reset also qualifies. An announcement
                // alone, or a few seconds of clock drift, cannot fire a wake.
                if clock.reset.is_none_or(|old| old > now) {
                    if let Some(w) = row {
                        let restored = clock.reset.is_some() && clock.used && w.used_percent == 0.0
                            && next.is_some_and(|t| t > now)
                            && !stable(clock.reset, next);
                        if restored {
                            clock.reset = Some(now);
                        } else if next.is_some_and(|t| t > now)
                            && (clock.reset.is_none() || w.used_percent > 0.0)
                            && !stable(clock.reset, next)
                        {
                            clock.reset = next;
                        }
                        clock.used |= w.used_percent > 0.0;
                    }
                }
                let Some(old) = clock.reset else {
                    // A login with no published timestamp or an overdue boot
                    // needs a new baseline, not a speculative paid request.
                    decision.read |= sample.is_none_or(|(t, _)| t + GRACE <= now);
                    continue;
                };
                old + JITTER
            };
            if now < due {
                decision.wake_at(due);
                continue;
            }
            if now >= due + GRACE {
                clock.retry = None;
                clock.reset = next.filter(|t| *t > now);
                clock.used = row.is_some_and(|w| w.used_percent > 0.0);
                self.status = Status::Unconfirmed;
                decision.read |= clock.reset.is_none() && sample.is_none();
                continue;
            }
            let Some((at, figures)) = sample.filter(|(t, _)| {
                *t >= due && *t + Duration::seconds(90) > now
            })
            else {
                decision.read = true;
                continue;
            };
            let Some(w) = row else {
                decision.read = true;
                continue;
            };
            if next.is_some_and(|t| t <= now) || (next.is_none() && w.used_percent > 0.0) {
                decision.read = true;
                continue;
            }
            if w.used_percent == 0.0 && exhausted(figures) {
                decision.read = true;
                continue;
            }
            // Both limits draw on the same request. An active period, even if
            // only reported by a concurrent session, needs no wake.
            // On a fixed-time check an already-running 5h clock may still
            // report 0% because the service rounds usage to whole percents.
            let running = daily.is_some() && next.is_some_and(|t| t < at + Duration::minutes(299));
            let already_used = running || w.used_percent > 0.0 || live.is_some_and(|f| {
                exhausted(f) || window(f, IDS[i]).is_some_and(|v| {
                    v.used_percent > 0.0 && v.resets_at.is_none_or(|t| t > at)
                })
            });
            if let Some((day, _)) = slot.filter(|(_, t)| *t <= now) {
                self.last_daily = Some(day);
            }
            *clock = baseline(figures, i);
            if !already_used {
                decision.send[i] = true;
                decision.slots[i] = Some(due);
            }
        }
        if self.checking.iter().any(Option::is_some) {
            self.status = Status::Checking;
        }
        decision
    }

    pub(super) fn reserve(&mut self, requested: [bool; 2], now: Time) {
        self.status = Status::Checking;
        self.failure = None;
        for (i, send) in requested.into_iter().enumerate() {
            if send {
                self.checking[i] = Some(Verification {
                    since: now,
                    sample_at: None,
                    candidate: None,
                });
            }
        }
    }

    pub(super) fn failed(
        &mut self,
        requested: [bool; 2],
        retrying: [bool; 2],
        failure: Failure,
        now: Time,
    ) {
        self.status = Status::Failed;
        self.failure = Some(failure);
        for (i, send) in requested.into_iter().enumerate() {
            if send {
                self.checking[i] = None;
                if failure == Failure::RateLimited && !retrying[i] {
                    self.clocks[i].retry = Some(now + Duration::minutes(1));
                }
            }
        }
    }

    pub(super) fn retrying(&self) -> [bool; 2] {
        self.clocks.map(|clock| clock.retry.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_limits::sources::codex::parse_rate_limits;
    use serde_json::json;

    fn time(s: i64) -> Time {
        DateTime::from_timestamp(1_800_000_000 + s, 0).unwrap()
    }

    fn figures(used: u32, reset: i64) -> UsageFigures {
        parse_rate_limits(&json!({"rateLimits":{
            "limitId":"codex",
            "primary":{"windowDurationMins":300,"usedPercent":used,"resetsAt":time(reset).timestamp()},
            "secondary":{"windowDurationMins":10080,"usedPercent":used,"resetsAt":time(reset).timestamp()}
        }}))
    }

    fn both() -> Rule {
        Rule { report_id: "codex:1".into(), five_hour: true, weekly: true, daily_at: None }
    }

    #[test]
    fn stale_success_requires_new_read_then_one_turn_survives_restart_and_jitter() {
        let old = figures(98, 100);
        let mut plan = Plan::new("account".into(), &old, time(0));
        let rule = both();
        assert_eq!(plan.step(&rule, time(0), None, None).due, Some(time(105)));
        for at in [105, 165, 225] {
            let d = plan.step(&rule, time(at), Some((time(at), &old)), None);
            assert!(d.read);
            assert_eq!(d.send, [false; 2]);
        }
        let new = figures(0, 18_285);
        let d = plan.step(&rule, time(285), Some((time(285), &new)), None);
        assert_eq!(d.send, [true; 2]);
        plan.reserve(d.send, time(285));
        let mut plan: Plan = serde_json::from_str(&serde_json::to_string(&plan).unwrap()).unwrap();
        let first = Some((time(345), &new));
        for now in [345, 360] {
            let d = plan.step(&rule, time(now), first, None);
            assert!(d.read);
            assert_eq!(d.send, [false; 2]);
            assert_eq!(plan.status, Status::Checking);
        }
        let jitter = figures(0, 18_286);
        let d = plan.step(&rule, time(405), Some((time(405), &jitter)), None);
        assert_eq!(d.send, [false; 2]);
        assert!(!d.read);
        assert_eq!(plan.status, Status::Confirmed);
    }

    #[test]
    fn daily_never_replays_and_skips_active_periods() {
        let now = time(0);
        let rule = Rule {
            weekly: false,
            daily_at: Some(now.with_timezone(&Local).format("%H:%M").to_string()),
            ..both()
        };
        for (used, reset, send) in [(0, 18_000, true), (0, 9_000, false), (1, 18_000, false)] {
            let f = figures(used, reset);
            let mut plan = Plan::new("fp".into(), &f, now - Duration::minutes(2));
            let d = plan.step(&rule, now, Some((now, &f)), None);
            assert_eq!(d.send, [send, false]);
            let again = plan.step(&rule, time(90), Some((time(90), &f)), None);
            assert_eq!(again.send, [false; 2]);
        }
    }

    #[test]
    fn midnight_catch_up_is_bounded_and_time_is_strict() {
        for bad in ["7:00", "07:60", "10:3", "24:00", "07:00:00"] {
            assert!(local_time(bad).is_none());
        }
        let t = local_time("23:55").unwrap();
        let now = Utc.with_ymd_and_hms(2026, 12, 30, 0, 10, 0).unwrap();
        let since = now - Duration::hours(2);
        let (day, due) = daily_slot(&Utc, now, t, since, None).unwrap();
        assert_eq!(due, now - Duration::minutes(15));
        assert!(daily_slot(&Utc, now, t, since, Some(day)).unwrap().1 > now);
        assert!(daily_slot(&Utc, now + GRACE, t, since, None).unwrap().1 > now);
        assert!(daily_slot(&Utc, now, t, now, None).unwrap().1 > now);
    }

    #[test]
    fn weekly_can_fire_while_five_hour_is_still_checking() {
        let mut old = figures(90, 100);
        old.windows[1].resets_at = Some(time(200));
        let mut plan = Plan::new("account".into(), &old, time(0));
        let mut new = figures(0, 18_105);
        new.windows[1] = old.windows[1].clone();
        let d = plan.step(&both(), time(105), Some((time(105), &new)), None);
        assert_eq!(d.send, [true, false]);
        plan.reserve(d.send, time(105));
        let new = figures(0, 604_805);
        let d = plan.step(&both(), time(205), Some((time(205), &new)), None);
        assert_eq!(d.send, [false, true]);
        plan.reserve(d.send, time(205));
        let d = plan.step(&both(), time(2200), None, None);
        assert_eq!(d.send, [false; 2]);
        assert_eq!(plan.status, Status::Unconfirmed);
    }

    #[test]
    fn missing_baseline_and_long_sleep_rearm_without_catch_up_turn() {
        let old = figures(100, 100);
        let mut plan = Plan::new("account".into(), &old, time(0));
        let rule = Rule { five_hour: false, ..both() };
        assert!(plan.step(&rule, time(2000), None, None).read);
        let new = figures(0, 600_000);
        let d = plan.step(&rule, time(2001), Some((time(2001), &new)), None);
        assert_eq!(d.send, [false; 2]);
        assert_eq!(d.due, Some(time(600_005)));
        let estimate = figures(0, 600_060);
        let d = plan.step(&rule, time(2061), Some((time(2061), &estimate)), None);
        assert_eq!(d.due, Some(time(600_005)));
    }

    #[test]
    fn limits_concurrent_usage_and_confirmed_rejection_are_distinct() {
        let old = figures(80, 100);
        let mut plan = Plan::new("account".into(), &old, time(0));
        let rule = Rule { five_hour: false, ..both() };
        let mut new = figures(0, 604_905);
        new.windows[0].used_percent = 100.0;
        let d = plan.step(&rule, time(105), Some((time(105), &new)), None);
        assert!(d.read);
        assert_eq!(d.send, [false; 2]);
        new.windows[0].used_percent = 1.0;
        let live = figures(2, 604_905);
        let d = plan.clone().step(&rule, time(165), Some((time(165), &new)), Some(&live));
        assert_eq!(d.send, [false; 2]);
        let d = plan.step(&rule, time(165), Some((time(165), &new)), None);
        assert_eq!(d.send, [false, true]);
        plan.reserve(d.send, time(165));
        plan.failed(d.send, [false; 2], Failure::RateLimited, time(165));
        assert_eq!(plan.retrying(), [false, true]);
        assert!(plan.step(&rule, time(225), Some((time(165), &new)), None).read);
        let retry = plan.step(&rule, time(226), Some((time(226), &new)), None);
        assert_eq!(retry.send, [false, true]);
        plan.reserve(retry.send, time(226));
        plan.failed(retry.send, [false, true], Failure::RateLimited, time(226));
        assert_eq!(plan.retrying(), [false; 2]);
        let once = plan.step(&rule, time(300), Some((time(300), &new)), None);
        assert_eq!(once.send, [false; 2]);
    }
}
