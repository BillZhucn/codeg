//! When a credential location may be asked again (plan §7).
//!
//! Kept per location, not per token: a CLI renewing its own token must not end
//! a wait the endpoint imposed. Time is passed in, so the rules are testable.

use chrono::{DateTime, Duration, Utc};

/// Claude's OAuth usage endpoint answers 429 readily and often with
/// `Retry-After: 0` or nothing: each 429 in a row waits 15 / 30 / 60 / 120
/// minutes (capped at 2 hours) so automatic retries do not prolong the block.
const CLAUDE_429_FLOOR_MINS: [i64; 4] = [15, 30, 60, 120];
const CLAUDE_429_MAX_MINS: i64 = 120;
pub const CLAUDE_429_MAX_SECS: i64 = CLAUDE_429_MAX_MINS * 60;
const FIRST_FAILURE_WAIT_SECS: i64 = 30;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Gate {
    pub last_attempt: Option<DateTime<Utc>>,
    pub retry_at: Option<DateTime<Utc>>,
    failures: u32,
    claude_429_strikes: u32,
    last_failure_local: bool,
}

impl Gate {
    /// Whether a read may start now: past any wait, and at least
    /// `min_interval` after the last attempt — whoever asks, the user included.
    pub fn may_attempt(&self, now: DateTime<Utc>, min_interval: Duration) -> bool {
        if self.retry_at.is_some_and(|until| until > now) {
            return false;
        }
        !self.last_attempt.is_some_and(|last| {
            let elapsed = now - last;
            elapsed >= Duration::zero() && elapsed < min_interval
        })
    }

    /// Manual / post-turn retry gate: ignores a local-only failure wait (e.g.
    /// locally expired or missing credentials where no remote request was sent),
    /// while still enforcing `min_interval` after any real API attempt and any
    /// endpoint backoff / 429 wait.
    pub fn may_attempt_after_local_failure(
        &self,
        now: DateTime<Utc>,
        min_interval: Duration,
    ) -> bool {
        if self.last_failure_local {
            return !self.last_attempt.is_some_and(|last| {
                let elapsed = now - last;
                elapsed >= Duration::zero() && elapsed < min_interval
            });
        }
        self.may_attempt(now, min_interval)
    }

    pub fn started(&mut self, now: DateTime<Utc>) {
        self.last_attempt = Some(now);
    }

    pub fn succeeded(&mut self) {
        self.failures = 0;
        self.claude_429_strikes = 0;
        self.retry_at = None;
        self.last_failure_local = false;
    }

    /// A failed read: 30 s, doubling, never longer than the refresh interval,
    /// never shorter than the endpoint's `Retry-After`.
    pub fn failed(
        &mut self,
        now: DateTime<Utc>,
        interval: Duration,
        retry_after_secs: u64,
    ) -> DateTime<Utc> {
        self.last_failure_local = false;
        self.failures = self.failures.saturating_add(1);
        let doubling = FIRST_FAILURE_WAIT_SECS
            .saturating_mul(1i64 << (self.failures - 1).min(20))
            .min(interval.num_seconds().max(FIRST_FAILURE_WAIT_SECS));
        let wait = doubling.max(retry_after_secs.min(i64::MAX as u64) as i64);
        let until = now + Duration::seconds(wait);
        self.retry_at = Some(until);
        until
    }

    /// A local-only credential failure (`Expired`, `NotSignedIn`) that made no
    /// remote API call: backs off background polling just like [`Self::failed`],
    /// while allowing immediate manual or post-turn retries once credentials renew.
    pub fn local_failed(&mut self, now: DateTime<Utc>, interval: Duration) -> DateTime<Utc> {
        let until = self.failed(now, interval, 0);
        self.last_failure_local = true;
        until
    }

    /// Claude's usage endpoint said 429: 15 / 30 / 60 / 120 minutes for the
    /// first / second / third / later one in a row, or `Retry-After` when that
    /// is longer, capped at 2 hours.
    pub fn claude_rate_limited(
        &mut self,
        now: DateTime<Utc>,
        retry_after_secs: u64,
    ) -> DateTime<Utc> {
        self.last_failure_local = false;
        self.failures = self.failures.saturating_add(1);
        self.claude_429_strikes = self.claude_429_strikes.saturating_add(1);
        let index = (self.claude_429_strikes as usize).min(CLAUDE_429_FLOOR_MINS.len()) - 1;
        let floor = CLAUDE_429_FLOOR_MINS[index] * 60;
        let wait = floor
            .max(retry_after_secs.min(i64::MAX as u64) as i64)
            .min(CLAUDE_429_MAX_MINS * 60);
        let until = now + Duration::seconds(wait);
        self.retry_at = Some(until);
        until
    }

    pub fn claude_429_strikes(&self) -> u32 {
        self.claude_429_strikes
    }

    /// Restore persisted Claude gate timing and 429 strike count across
    /// restarts without resetting an active endpoint cooldown, clamping any
    /// future clock-skewed values against `now`.
    pub fn restore_claude_gate(
        &mut self,
        last_attempt: Option<DateTime<Utc>>,
        retry_at: Option<DateTime<Utc>>,
        claude_429_strikes: u32,
        now: DateTime<Utc>,
    ) {
        let max_until = now + Duration::seconds(CLAUDE_429_MAX_SECS);
        self.last_attempt = last_attempt.filter(|&at| at <= now);
        let active_retry = retry_at
            .filter(|&until| until > now)
            .map(|until| until.min(max_until));
        self.retry_at = active_retry;
        self.claude_429_strikes = if active_retry.is_some() {
            claude_429_strikes
        } else {
            0
        };
        self.last_failure_local = false;
    }

    /// Enforce an endpoint-wide cooldown without escalating the target's own
    /// 429 strike counter.
    pub fn enforce_retry_at(&mut self, until: DateTime<Utc>) {
        if self.last_failure_local || self.retry_at.is_none_or(|cur| cur < until) {
            self.retry_at = Some(until);
            self.last_failure_local = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + secs, 0).unwrap()
    }

    #[test]
    fn the_minimum_interval_holds_for_every_caller() {
        let mut gate = Gate::default();
        assert!(gate.may_attempt(at(0), Duration::seconds(60)));
        gate.started(at(0));
        gate.succeeded();
        assert!(!gate.may_attempt(at(59), Duration::seconds(60)));
        assert!(gate.may_attempt(at(60), Duration::seconds(60)));
    }

    #[test]
    fn failures_double_from_thirty_seconds_up_to_the_interval() {
        let mut gate = Gate::default();
        let interval = Duration::minutes(10);
        assert_eq!(gate.failed(at(0), interval, 0), at(30));
        assert_eq!(gate.failed(at(0), interval, 0), at(60));
        assert_eq!(gate.failed(at(0), interval, 0), at(120));
        for _ in 0..10 {
            gate.failed(at(0), interval, 0);
        }
        assert_eq!(gate.retry_at, Some(at(600)));
        // A longer Retry-After wins.
        assert_eq!(gate.failed(at(0), interval, 900), at(900));
        gate.succeeded();
        assert_eq!(gate.failed(at(0), interval, 0), at(30));
    }

    #[test]
    fn claude_429s_climb_the_ladder_and_reset_on_success() {
        let mut gate = Gate::default();
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(15 * 60));
        assert!(!gate.may_attempt(at(15 * 60 - 1), Duration::zero()));
        assert!(gate.may_attempt(at(15 * 60), Duration::zero()));
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(30 * 60));
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(60 * 60));
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(120 * 60));
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(120 * 60));
        // Retry-After: 0 changes nothing; a long one is capped at 2 hours.
        assert_eq!(gate.claude_rate_limited(at(0), 10800), at(120 * 60));
        gate.succeeded();
        assert_eq!(gate.claude_rate_limited(at(0), 0), at(15 * 60));
        // A Retry-After above the floor wins below the cap.
        gate.succeeded();
        assert_eq!(gate.claude_rate_limited(at(0), 1800), at(1800));
    }

    #[test]
    fn local_failure_allows_manual_retry_while_backing_off_polling_and_preserving_429() {
        let mut gate = Gate::default();
        let interval = Duration::minutes(10);
        let min_interval = Duration::minutes(5);
        assert_eq!(gate.local_failed(at(0), interval), at(30));
        assert!(!gate.may_attempt(at(5), min_interval));
        assert!(gate.may_attempt_after_local_failure(at(5), min_interval));

        gate.started(at(5));
        assert_eq!(gate.claude_rate_limited(at(5), 0), at(5 + 15 * 60));
        assert!(!gate.may_attempt_after_local_failure(at(60), min_interval));
    }

    #[test]
    fn restore_claude_gate_and_enforce_retry_at_preserve_cooldowns() {
        let mut gate = Gate::default();
        gate.restore_claude_gate(Some(at(100)), Some(at(1000)), 2, at(200));
        assert_eq!(gate.last_attempt, Some(at(100)));
        assert_eq!(gate.retry_at, Some(at(1000)));
        assert_eq!(gate.claude_429_strikes(), 2);
        assert!(!gate.may_attempt(at(999), Duration::minutes(5)));
        assert!(gate.may_attempt(at(1000), Duration::minutes(5)));

        // enforce_retry_at advances shorter retry_at without incrementing strikes.
        gate.enforce_retry_at(at(1500));
        assert_eq!(gate.retry_at, Some(at(1500)));
        assert_eq!(gate.claude_429_strikes(), 2);
        // Does not shrink a longer existing remote retry_at.
        gate.enforce_retry_at(at(1200));
        assert_eq!(gate.retry_at, Some(at(1500)));

        // Replaces a local-failure-only wait even if its local timer was longer.
        let mut local_gate = Gate::default();
        local_gate.local_failed(at(0), Duration::minutes(30));
        local_gate.enforce_retry_at(at(900));
        assert_eq!(local_gate.retry_at, Some(at(900)));
        assert!(!local_gate.may_attempt_after_local_failure(at(899), Duration::zero()));
    }

    #[test]
    fn backward_clock_jump_and_clamped_restore_do_not_stall_retries() {
        let mut gate = Gate::default();
        gate.started(at(500));
        gate.succeeded();
        // If wall clock moved backward before last_attempt, min_interval must not lock out.
        assert!(gate.may_attempt(at(100), Duration::minutes(5)));
        assert!(gate.may_attempt_after_local_failure(at(100), Duration::minutes(5)));

        // Future last_attempt is dropped and retry_at is clamped to CLAUDE_429_MAX_SECS.
        let mut skewed = Gate::default();
        skewed.restore_claude_gate(Some(at(500)), Some(at(100_000)), 3, at(200));
        assert_eq!(skewed.last_attempt, None);
        assert_eq!(skewed.retry_at, Some(at(200 + CLAUDE_429_MAX_SECS)));
        assert_eq!(skewed.claude_429_strikes(), 3);

        // Expired retry_at clears stale 429 strikes on restore.
        let mut expired = Gate::default();
        expired.restore_claude_gate(Some(at(50)), Some(at(150)), 4, at(200));
        assert_eq!(expired.retry_at, None);
        assert_eq!(expired.claude_429_strikes(), 0);
    }
}
