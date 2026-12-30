//! Only active reads can confirm a reset. A passive session can replay its
//! old snapshot for minutes, and a successful read can still be stale.
use chrono::{DateTime, Duration, Utc};

use crate::usage_limits::model::{UsageFigures, UsageWindow};

pub(super) const GRACE: Duration = Duration::minutes(30);
pub(super) const JITTER: Duration = Duration::seconds(5);
pub(super) const IDS: [&str; 2] = ["five_hour", "weekly"];

pub(super) fn window<'a>(figures: &'a UsageFigures, id: &str) -> Option<&'a UsageWindow> {
    figures.windows.iter().find(|w| w.id == id && w.model_scope.is_empty())
}

#[derive(Default, Debug)]
struct Follow {
    expired: Option<DateTime<Utc>>,
    candidate: Option<DateTime<Utc>>,
}

impl Follow {
    fn observe(
        &mut self,
        before: Option<&UsageWindow>,
        after: Option<&UsageWindow>,
        now: DateTime<Utc>,
    ) {
        let expired = [before, after].into_iter().flatten()
            .filter_map(|w| w.resets_at)
            .filter(|t| *t <= now && *t + GRACE > now)
            .max();
        if self.expired.is_none() {
            self.expired = expired;
        }
        let Some(old) = self.expired else { return };
        if now >= old + GRACE {
            *self = Self::default();
            return;
        }
        let next = after.and_then(|w| w.resets_at).filter(|t| *t > now && *t > old + JITTER);
        if stable(self.candidate, next) {
            *self = Self::default();
        } else {
            self.candidate = next;
        }
    }
}

pub(super) fn stable(a: Option<DateTime<Utc>>, b: Option<DateTime<Utc>>) -> bool {
    a.zip(b).is_some_and(|(left, right)| (right - left).abs() <= JITTER)
}

#[derive(Default, Debug)]
pub(super) struct Reads {
    follow: [Follow; 2],
    /// Before the service folds in any in-flight session snapshots.
    pub(super) latest: Option<(DateTime<Utc>, UsageFigures)>,
}

impl Reads {
    pub(super) fn record(
        &mut self,
        before: Option<&UsageFigures>,
        after: &UsageFigures,
        started: DateTime<Utc>,
        now: DateTime<Utc>,
    ) {
        for (id, follow) in IDS.into_iter().zip(&mut self.follow) {
            follow.observe(before.and_then(|f| window(f, id)), window(after, id), now);
        }
        self.latest = Some((started, after.clone()));
    }

    pub(super) fn pending(&self, now: DateTime<Utc>) -> bool {
        self.follow.iter().any(|f| f.expired.is_some_and(|old| now < old + GRACE))
    }
}
