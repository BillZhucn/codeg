//! Opt-in Codex scheduling. Each process sleeps while disabled. A reservation
//! is durable before dispatch: a crash, a second process sharing the DB, or an
//! ambiguous transport failure must not cause another paid turn for that slot.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Duration, Utc};
use sea_orm::{ConnectionTrait, DatabaseConnection, TransactionTrait};
use tokio::sync::{Mutex, Notify};

use super::plan::{local_time, Plan};
use super::reset::{window, IDS};
use super::{emit, lock, min_interval, refresh, settings, Entry, State, Target};
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::usage_limits::model::{
    CodexWakeRule as Rule, CodexWakeStatus as Status, UsageLimitsSettings, UsageState,
};
use crate::usage_limits::sources::codex::{
    wake::{login_fingerprint, send, Outcome},
    CodexLocation,
};
use crate::web::event_bridge::EventEmitter;

pub(super) type Book = BTreeMap<String, Plan>;
pub(super) static WRITER: Mutex<()> = Mutex::const_new(());
pub(super) static CHANGED: Notify = Notify::const_new();
const KEY: &str = "usage_limits_codex_wake_v1";

fn rules(settings: &UsageLimitsSettings) -> &[Rule] {
    if settings.enabled && !settings.disabled_agents.contains(&AgentType::Codex) {
        &settings.codex_wake
    } else {
        &[]
    }
}

pub(super) fn status(state: &State, entry: &Entry) -> Option<Status> {
    if !matches!(entry.target, Target::Codex(_)) {
        return None;
    }
    let Some(fp) = entry.fingerprint.as_deref() else {
        return Some(Status::Blocked);
    };
    let id = &entry.report.id;
    let configured = state.settings.as_ref().is_some_and(|s| {
        s.codex_wake.iter().any(|rule| &rule.report_id == id)
    });
    Some(if configured {
        state.wake.get(id).filter(|plan| plan.fingerprint == fp)
            .map_or(Status::Blocked, |plan| plan.status)
    } else {
        Status::Ready
    })
}

async fn read_book(conn: &impl ConnectionTrait) -> Result<Book, DbError> {
    match app_metadata_service::get_value_conn(conn, KEY).await? {
        Some(raw) => serde_json::from_str(&raw)
            .map_err(|_| DbError::Validation("invalid Codex wake state".into())),
        None => Ok(Book::new()),
    }
}

pub(super) async fn load(conn: &DatabaseConnection) -> Book {
    read_book(conn).await.unwrap_or_default()
}

async fn write_book(conn: &impl ConnectionTrait, book: &Book) -> Result<(), DbError> {
    let raw = serde_json::to_string(book)
        .map_err(|_| DbError::Validation("invalid Codex wake state".into()))?;
    app_metadata_service::upsert_value(conn, KEY, &raw).await
}

fn invalid_rule() -> DbError {
    DbError::Validation("refresh the Codex account and check the selected usage windows".into())
}

/// Bind new permissions to the current member, not merely the path to their
/// login. Disabling an option must still work after sign-out or account switch.
pub(super) async fn save(
    conn: &DatabaseConnection,
    next: UsageLimitsSettings,
) -> Result<(UsageLimitsSettings, Book), DbError> {
    let old = lock().settings.clone().unwrap_or_default();
    let before = read_book(conn).await?;
    let mut book = Book::new();
    for rule in &next.codex_wake {
        let id = &rule.report_id;
        if (!rule.five_hour && !rule.weekly)
            || rule.daily_at.as_deref().is_some_and(|s| local_time(s).is_none())
            || book.contains_key(id)
        {
            return Err(invalid_rule());
        }
        let prev = old.codex_wake.iter().find(|r| &r.report_id == id);
        let grants = prev.is_none_or(|r| {
            (rule.five_hour && (!r.five_hour || rule.daily_at != r.daily_at))
                || (rule.weekly && !r.weekly)
        });
        let mut existing = before.get(id).cloned().filter(|_| prev.is_some());
        let now = Utc::now();
        if grants {
            let (location, fp, figures) = {
                let state = lock();
                let entry = state.entries.get(id).filter(|e| e.listed).ok_or_else(invalid_rule)?;
                let (Target::Codex(location), UsageState::Available(figures), Some(fp)) =
                    (&entry.target, &entry.report.state, &entry.fingerprint)
                else {
                    return Err(invalid_rule());
                };
                if rules(&next).is_empty()
                    || existing.as_ref().is_some_and(|p| &p.fingerprint != fp)
                    || (rule.five_hour && window(figures, IDS[0]).is_none())
                    || (rule.weekly && window(figures, IDS[1]).is_none())
                {
                    return Err(invalid_rule());
                }
                (location.clone(), fp.clone(), figures.clone())
            };
            if login_fingerprint(&location).await.as_ref() != Some(&fp) {
                return Err(invalid_rule());
            }
            if let (Some(plan), Some(prior)) = (&mut existing, prev) {
                plan.edit(prior, rule, &figures, now);
            } else {
                existing = Some(Plan::new(fp, &figures, now));
            }
        } else if let (Some(plan), Some(prior)) = (&mut existing, prev) {
            plan.edit(prior, rule, &Default::default(), now);
        }
        if let Some(plan) = existing {
            book.insert(id.clone(), plan);
        }
    }
    let txn = conn.begin().await?;
    if read_book(&txn).await? != before {
        return Err(DbError::Conflict("Codex wake state changed".into()));
    }
    let saved = settings::save(&txn, next).await?;
    if book != before {
        write_book(&txn, &book).await?;
    }
    txn.commit().await?;
    Ok((saved, book))
}

struct Dispatch {
    location: CodexLocation,
    id: String,
    reserved: Plan,
    retrying: bool,
    requested: [bool; 2],
    rule: Rule,
}

#[derive(Default)]
struct Actions {
    read: Vec<String>,
    send: Vec<Dispatch>,
    next: Option<DateTime<Utc>>,
}

fn evaluate(state: &State, book: &mut Book, now: DateTime<Utc>) -> Actions {
    let mut actions = Actions::default();
    let Some(settings) = &state.settings else { return actions };
    for rule in rules(settings) {
        let id = &rule.report_id;
        let Some(plan) = book.get_mut(id) else { continue };
        let entry = state.entries.get(id).filter(|e| e.listed && matches!(e.target, Target::Codex(_)));
        let matching = entry.filter(|e| e.fingerprint.as_ref() == Some(&plan.fingerprint));
        let active = matching.filter(|e| {
            !e.report.fetching && matches!(e.report.state, UsageState::Available(_))
                && e.report.retry_at.is_none_or(|t| t <= now)
        });
        let sample = active.and_then(|e| e.codex_reads.latest.as_ref())
            .map(|(t, figures)| (*t, figures));
        let live = matching.and_then(|e| e.report.state.figures());
        // A live session can prompt a fresh read, but does not authorize
        // a charge by itself. Ignore replayed or unchanged session data.
        let changed = matching.is_some_and(|e| {
            IDS.iter().enumerate().any(|(i, id)| {
                let enabled = if i == 0 { rule.five_hour && rule.daily_at.is_none() } else { rule.weekly };
                let reported = e.passive_window_updates.get(*id);
                let latest = live.and_then(|f| window(f, id)).and_then(|w| w.resets_at);
                let read = sample.and_then(|(_, f)| window(f, id)).and_then(|w| w.resets_at);
                enabled && reported.is_some_and(|t| e.report.succeeded_at.is_none_or(|s| *t > s))
                    && latest.is_some_and(|t| t > now && read.is_none_or(|r| t > r + Duration::minutes(1)))
            })
        });
        let retrying = plan.retrying();
        let decision = plan.step(rule, now, sample, live);
        if let Some(at) = decision.due {
            actions.next = Some(actions.next.map_or(at, |next| next.min(at)));
        }
        if decision.send.contains(&true) {
            if let Some(Entry { target: Target::Codex(location), .. }) = active {
                plan.reserve(decision.send, now);
                actions.send.push(Dispatch {
                    location: location.clone(),
                    id: id.clone(),
                    reserved: plan.clone(),
                    retrying,
                    requested: decision.send,
                    rule: rule.clone(),
                });
            }
        } else if (decision.read || changed) && entry.is_none_or(|e| {
            !e.report.fetching && e.gate.may_attempt(now, min_interval(&e.target))
        }) {
            actions.read.push(id.clone());
        }
    }
    actions
}

/// Compare inside the write transaction. If another instance changed the
/// settings or won the same slot, discard the proposed actions.
async fn commit(
    conn: &DatabaseConnection,
    settings: &UsageLimitsSettings,
    before: Book,
    book: Book,
) -> Result<(), DbError> {
    if before == book {
        return Ok(());
    }
    let txn = conn.begin().await?;
    if read_book(&txn).await? != before || settings::read(&txn).await? != *settings {
        return Err(DbError::Conflict("Codex wake state changed".into()));
    }
    write_book(&txn, &book).await?;
    txn.commit().await?;
    lock().wake = book;
    Ok(())
}

fn authorized(state: &State, job: &Dispatch) -> bool {
    state.wake.get(&job.id) == Some(&job.reserved)
        && state.settings.as_ref().is_some_and(|s| rules(s).contains(&job.rule))
        && state.entries.get(&job.id).is_some_and(|e| {
            e.listed && e.target == Target::Codex(job.location.clone())
                && e.fingerprint.as_ref() == Some(&job.reserved.fingerprint)
                && matches!(&e.report.state, UsageState::Available(figures) if
                    IDS.iter().enumerate().all(|(i, id)| {
                        let w = window(figures, id);
                        if job.requested[i] {
                            w.is_some_and(|w| w.used_percent == 0.0)
                        } else {
                            w.is_none_or(|w| w.used_percent < 100.0)
                        }
                    }))
        })
}

async fn tick(db: &AppDatabase, emitter: &EventEmitter, data_dir: &Path) -> Result<Option<DateTime<Utc>>, DbError> {
    let guard = WRITER.lock().await;
    let (settings, before, book, actions) = {
        let state = lock();
        let mut book = state.wake.clone();
        let actions = evaluate(&state, &mut book, Utc::now());
        (state.settings.clone().unwrap_or_default(), state.wake.clone(), book, actions)
    };
    let changed = before != book;
    commit(&db.conn, &settings, before, book).await?;
    drop(guard);
    if changed {
        emit(emitter);
    }
    if !actions.read.is_empty() {
        // Shared discovery, backoff, in-flight exclusion and history accounting.
        refresh(db, emitter, data_dir, Some(actions.read), true).await;
    }
    for job in actions.send {
        if !rules(&settings::read(&db.conn).await?).contains(&job.rule)
            || read_book(&db.conn).await?.get(&job.id) != Some(&job.reserved)
        {
            continue;
        }
        let result = send(&job.location, &job.reserved.fingerprint, || {
            authorized(&lock(), &job)
        }).await;
        if matches!(result, Outcome::Failed | Outcome::RateLimited) {
            let _guard = WRITER.lock().await;
            let before = lock().wake.clone();
            let mut book = before.clone();
            if let Some(plan) = book.get_mut(&job.id).filter(|p| **p == job.reserved) {
                plan.failed(job.requested, matches!(result, Outcome::RateLimited) && !job.retrying, Utc::now());
                commit(&db.conn, &settings, before, book).await?;
                emit(emitter);
            }
        }
        CHANGED.notify_one();
    }
    Ok(actions.next)
}

/// One sleeper on each boot path. Disabled rules do no polling, credential
/// discovery or disk work. Re-evaluate wall time after sleep or clock changes.
#[codeg_macros::boxed_async]
pub async fn run_codex_wake(conn: DatabaseConnection, emitter: EventEmitter, data_dir: PathBuf) {
    let db = AppDatabase { conn };
    loop {
        if lock().settings.as_ref().is_none_or(|s| rules(s).is_empty()) {
            CHANGED.notified().await;
            continue;
        }
        let mut delay = Duration::minutes(1);
        match tick(&db, &emitter, &data_dir).await {
            Ok(Some(at)) => delay = delay.min(at - Utc::now()),
            Ok(None) => {}
            Err(_) => {
                tracing::warn!(target: "codeg_lib::usage_limits::service", "Codex wake state changed or unavailable; skipping dispatch");
                let _guard = WRITER.lock().await;
                let book = load(&db.conn).await;
                lock().wake = book;
                super::snapshot(&db, &data_dir).await;
            }
        }
        let wait = delay.max(Duration::seconds(1)).to_std().unwrap_or_default();
        tokio::select! {
            _ = CHANGED.notified() => {}
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_limits::sources::codex::parse_rate_limits;
    use serde_json::json;

    #[test]
    fn settings_default_off_and_revocation_vetoes_reserved_work() {
        let settings: UsageLimitsSettings = serde_json::from_str("{}").unwrap();
        assert!(rules(&settings).is_empty());
        let mut state = State::default();
        let mut entry = Entry::new(super::super::test_codex_found());
        let Target::Codex(location) = entry.target.clone() else { unreachable!() };
        let id = entry.report.id.clone();
        let rule = Rule { report_id: id.clone(), five_hour: false, weekly: true, daily_at: None };
        let now = Utc::now();
        let figures = parse_rate_limits(&json!({"rateLimits":{
            "primary": {"windowDurationMins":10080,"usedPercent":0}
        }}));
        let mut reserved = Plan::new("fp".into(), &figures, now);
        reserved.reserve([false, true], now);
        entry.fingerprint = Some("fp".into());
        entry.report.state = UsageState::Available(figures);
        state.entries.insert(id.clone(), entry);
        state.wake.insert(id.clone(), reserved.clone());
        state.settings = Some(UsageLimitsSettings {
            codex_wake: vec![rule.clone()],
            ..settings
        });
        let job = Dispatch {
            location,
            id: id.clone(),
            reserved,
            rule,
            requested: [false, true],
            retrying: false,
        };
        assert!(authorized(&state, &job));
        state.settings.as_mut().unwrap().enabled = false;
        assert!(!authorized(&state, &job));
        state.settings.as_mut().unwrap().enabled = true;
        state.settings.as_mut().unwrap().disabled_agents.push(AgentType::Codex);
        assert!(!authorized(&state, &job));
        state.settings.as_mut().unwrap().disabled_agents.clear();
        state.entries.get_mut(&id).unwrap().fingerprint = Some("switched".into());
        assert!(!authorized(&state, &job));
        assert_eq!(status(&state, &state.entries[&id]), Some(Status::Blocked));
    }
}
