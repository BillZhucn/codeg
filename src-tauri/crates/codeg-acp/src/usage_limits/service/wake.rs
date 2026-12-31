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
    CodexWakeFailure as Failure, CodexWakeRule as Rule, CodexWakeStatus as Status,
    UsageLimitsSettings, UsageState,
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

pub(super) fn notify_if_enabled() {
    if lock().settings.as_ref().is_some_and(|settings| !rules(settings).is_empty()) {
        CHANGED.notify_one();
    }
}

fn same_source(plan: &Plan, location: &CodexLocation) -> bool {
    location.instance.kind() == AgentType::Codex && plan.instance.as_ref().map_or_else(
        || location.instance.is_default(),
        |source| source == &location.instance,
    )
}

pub(super) fn status(state: &State, entry: &Entry) -> Option<Status> {
    let Target::Codex(location) = &entry.target else { return None };
    let Some(fp) = entry.fingerprint.as_deref() else {
        return Some(Status::Blocked);
    };
    let id = &entry.report.id;
    let configured = state.settings.as_ref().is_some_and(|s| {
        s.codex_wake.iter().any(|rule| &rule.report_id == id)
    });
    Some(if configured {
        state.wake.get(id).filter(|plan| plan.fingerprint == fp && same_source(plan, location))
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
    let no_rules = old.codex_wake.is_empty() && next.codex_wake.is_empty();
    let before = if no_rules { Book::new() } else { read_book(conn).await? };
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
                    || location.report_id() != *id
                    || existing.as_ref().is_some_and(|p| &p.fingerprint != fp || !same_source(p, location))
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
                let mut plan = Plan::new(fp, &figures, now);
                plan.instance = Some(location.instance);
                existing = Some(plan);
            }
        } else if let (Some(plan), Some(prior)) = (&mut existing, prev) {
            plan.edit(prior, rule, &Default::default(), now);
        }
        if let Some(plan) = existing {
            book.insert(id.clone(), plan);
        }
    }
    let txn = crate::db::begin_write(conn).await?;
    let current = settings::read(&txn).await?;
    if current.codex_wake != old.codex_wake
        || (!no_rules && (rules(&current) != rules(&old) || read_book(&txn).await? != before))
    {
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
    retrying: [bool; 2],
    aliases: Vec<(Rule, Plan, [bool; 2])>,
    requested: [bool; 2],
    rule: Rule,
}

#[derive(Default)]
struct Actions {
    read: Vec<String>,
    send: Option<Dispatch>,
    next: Option<DateTime<Utc>>,
}

fn evaluate(state: &State, book: &mut Book, now: DateTime<Utc>) -> Actions {
    let mut actions = Actions::default();
    let Some(settings) = &state.settings else { return actions };
    // Different homes for the same workspace member use one paid turn per
    // due slot. Book all matching aliases in the same transaction, including
    // the ones whose independent full read landed in a later tick.
    let mut reserved: BTreeMap<String, Vec<DateTime<Utc>>> = BTreeMap::new();
    for plan in book.values() {
        reserved.entry(plan.fingerprint.clone()).or_default()
            .extend(plan.reserved_slots.iter().flatten().copied());
    }
    for rule in rules(settings) {
        let id = &rule.report_id;
        let Some(plan) = book.get_mut(id) else { continue };
        // Reserve only one paying member per tick. Another member's clocks
        // stay untouched until this call finishes, even across crashes.
        if actions.send.as_ref().is_some_and(|job| job.reserved.fingerprint != plan.fingerprint) {
            continue;
        }
        let entry = state.entries.get(id).filter(|e| e.listed && matches!(e.target, Target::Codex(_)));
        if entry.is_some_and(|e| !matches!(&e.target, Target::Codex(location)
            if same_source(plan, location) && location.report_id() == *id))
        {
            continue;
        }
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
                let slots = reserved.entry(plan.fingerprint.clone()).or_default();
                let duplicate = decision.slots.iter().flatten().all(|slot| {
                    slots.iter().any(|seen| super::reset::stable(Some(*seen), Some(*slot)))
                });
                for (index, slot) in decision.slots.into_iter().enumerate() {
                    if let Some(slot) = slot {
                        // A retry still belongs to its original reset. An
                        // alias with a late read must not spend that slot again.
                        let kept = &mut plan.reserved_slots[index];
                        if !retrying[index] || kept.is_none() {
                            *kept = Some(slot);
                        }
                        slots.push(slot);
                    }
                }
                plan.reserve(decision.send, now);
                if let Some(job) = actions.send.as_mut() {
                    job.aliases.push((rule.clone(), plan.clone(), decision.send));
                    continue;
                }
                if duplicate {
                    continue;
                }
                actions.send = Some(Dispatch {
                    aliases: Vec::new(),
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
    let txn = crate::db::begin_write(conn).await?;
    if read_book(&txn).await? != before || rules(&settings::read(&txn).await?) != rules(settings) {
        return Err(DbError::Conflict("Codex wake state changed".into()));
    }
    write_book(&txn, &book).await?;
    txn.commit().await?;
    lock().wake = book;
    Ok(())
}

fn authorized(state: &State, job: &Dispatch) -> bool {
    same_source(&job.reserved, &job.location)
        && job.location.report_id() == job.id
        && state.wake.get(&job.id) == Some(&job.reserved)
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

/// The launcher may have taken time to resolve. Recheck the source, account,
/// durable reservation and revocations in other processes immediately before
/// dispatch. Resolution errors do not authorize the default instance.
async fn still_authorized(db: &AppDatabase, data_dir: &Path, job: &Dispatch) -> bool {
    let instance = &job.location.instance;
    let Ok(accounts) = super::checked_accounts(db, data_dir, AgentType::Codex).await else {
        return false;
    };
    if !accounts.iter().any(|account| &account.account == instance) {
        return false;
    }
    let Ok(found) = crate::commands::acp::usage_account_of(db, instance, data_dir).await else {
        return false;
    };
    if found.id != job.id || found.target != Target::Codex(job.location.clone()) {
        return false;
    }
    let Ok(txn) = db.conn.begin().await else { return false };
    let Ok(saved) = settings::read(&txn).await else { return false };
    let Ok(book) = read_book(&txn).await else { return false };
    if txn.commit().await.is_err() {
        return false;
    }
    let state = lock();
    rules(&saved).contains(&job.rule)
        && book.get(&job.id) == Some(&job.reserved)
        && authorized(&state, job)
        && state.entries.get(&job.id).is_some_and(|entry| {
            !entry.report.fetching && entry.report.retry_at.is_none_or(|until| until <= Utc::now())
                && entry.codex_reads.latest.as_ref()
                    .is_some_and(|(read, _)| *read + Duration::seconds(90) > Utc::now())
        })
}

/// Read the *current* rules and ledger under the DB writer lock. A UI
/// preference changed during the network call does not own this result;
/// a revoked or superseded reservation does. Never restore an old grant.
async fn record_failure(
    conn: &DatabaseConnection,
    job: &Dispatch,
    failure: Failure,
    now: DateTime<Utc>,
) -> Result<Book, DbError> {
    let txn = crate::db::begin_write(conn).await?;
    let saved = settings::read(&txn).await?;
    let mut book = read_book(&txn).await?;
    let mut changed = false;
    let mut settle = |rule: &Rule, reserved: &Plan, requested, retrying| {
        if !rules(&saved).contains(rule) {
            return;
        }
        if let Some(plan) = book.get_mut(&rule.report_id).filter(|plan| **plan == *reserved) {
            plan.failed(requested, retrying, failure, now);
            changed = true;
        }
    };
    settle(&job.rule, &job.reserved, job.requested, job.retrying);
    for (rule, reserved, requested) in &job.aliases {
        // Only the source that actually sent may schedule the one retry.
        settle(rule, reserved, *requested, [true; 2]);
    }
    if changed {
        write_book(&txn, &book).await?;
    }
    txn.commit().await?;
    Ok(book)
}

fn failure_for(result: Outcome) -> Option<Failure> {
    match result {
        Outcome::Sent | Outcome::Unknown => None,
        Outcome::Proxy => Some(Failure::Proxy),
        Outcome::Launcher => Some(Failure::Launcher),
        Outcome::Authorization => Some(Failure::Authorization),
        Outcome::RateLimited => Some(Failure::RateLimited),
        Outcome::Failed => Some(Failure::Rejected),
    }
}

async fn tick(
    db: &AppDatabase,
    emitter: &EventEmitter,
    data_dir: &Path,
) -> Result<Option<DateTime<Utc>>, DbError> {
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
    if let Some(job) = actions.send {
        // The next tick evaluates every other account afresh. Even a write
        // error or a late veto can leave only this member's slot reserved.
        CHANGED.notify_one();
        let allowed = authorized(&lock(), &job);
        let result = if allowed {
            send(
                &job.location,
                &job.reserved.fingerprint,
                || still_authorized(db, data_dir, &job),
                || authorized(&lock(), &job),
            ).await
        } else {
            Outcome::Authorization
        };
        if let Some(failure) = failure_for(result) {
            let _guard = WRITER.lock().await;
            let book = record_failure(&db.conn, &job, failure, Utc::now()).await?;
            lock().wake = book;
            tracing::warn!(target: "codeg_lib::usage_limits::service",
                ?failure, "Codex wake could not be delivered");
            emit(emitter);
        }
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
    fn old_grants_belong_only_to_the_default_source() {
        let entry = Entry::new(super::super::test_codex_found());
        let Target::Codex(mut location) = entry.target else { unreachable!() };
        let mut plan = Plan::new("member".into(), &Default::default(), Utc::now());
        let raw = serde_json::to_string(&plan).unwrap();
        assert!(!raw.contains("instance"));
        plan = serde_json::from_str(&raw).unwrap();
        assert!(same_source(&plan, &location));
        let other = "codex@work".parse().unwrap();
        location.instance = other;
        assert!(!same_source(&plan, &location));
        plan.instance = Some(location.instance.clone());
        assert!(same_source(&plan, &location));
        location.instance = "codex@third".parse().unwrap();
        assert!(!same_source(&plan, &location));
    }

    fn at(second: i64) -> DateTime<Utc> {
        DateTime::<Utc>::from_timestamp(1_800_000_000 + second, 0).unwrap()
    }

    fn due_members() -> (State, Book) {
        let figures = |used: u32, reset| parse_rate_limits(&json!({"rateLimits":{
            "primary": {"windowDurationMins":300,"usedPercent":used,"resetsAt":at(reset).timestamp()},
            "secondary": {"windowDurationMins":10080,"usedPercent":used,"resetsAt":at(reset).timestamp()}
        }}));
        let mut settings = UsageLimitsSettings::default();
        let mut state = State::default();
        let mut book = Book::new();
        for (home, member) in [("one", "alice"), ("alias", "alice"), ("other", "bob")] {
            let mut entry = Entry::new(super::super::test_codex_found());
            let Target::Codex(location) = &mut entry.target else { unreachable!() };
            location.home.push(home);
            location.instance = format!("codex@{home}").parse().unwrap();
            let id = location.report_id();
            entry.report.id.clone_from(&id);
            entry.fingerprint = Some(member.to_owned());
            let new = figures(0, 18_105);
            entry.report.state = UsageState::Available(new.clone());
            entry.codex_reads.latest = Some((at(105), new));
            let mut plan = Plan::new(member.to_owned(), &figures(98, 100), at(0));
            plan.instance = Some(location.instance.clone());
            book.insert(id.clone(), plan);
            state.entries.insert(id.clone(), entry);
            settings.codex_wake.push(Rule {
                report_id: id, five_hour: true, weekly: true, daily_at: None,
            });
        }
        state.settings = Some(settings);
        (state, book)
    }

    #[test]
    fn coincident_rules_and_duplicate_homes_reserve_once_per_member() {
        let (state, mut book) = due_members();
        let alice = evaluate(&state, &mut book, at(105)).send.unwrap();
        assert_eq!(alice.requested, [true, true]);
        assert_eq!(alice.aliases.len(), 1);
        assert_eq!(alice.reserved.fingerprint, "alice");
        let bob = evaluate(&state, &mut book, at(105)).send.unwrap();
        assert_eq!(bob.requested, [true, true]);
        assert_eq!(bob.reserved.fingerprint, "bob");
        let mut restored = serde_json::from_str(&serde_json::to_string(&book).unwrap()).unwrap();
        assert!(evaluate(&state, &mut restored, at(106)).send.is_none());
    }


    #[tokio::test]
    async fn unrelated_settings_during_a_rejection_do_not_consume_the_next_account() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let (state, mut book) = due_members();
        let mut settings = state.settings.clone().unwrap();
        let bob_id = &settings.codex_wake[2].report_id;
        let untouched = book[bob_id].clone();
        let first = evaluate(&state, &mut book, at(105)).send.unwrap();
        assert!(book[bob_id] == untouched);
        write_book(&db.conn, &book).await.unwrap();

        // While the first CLI was running, someone changed the status bar.
        // A fresh writer must retain it and the other member's baseline.
        settings.status_bar = !settings.status_bar;
        settings::save(&db.conn, settings.clone()).await.unwrap();
        let mut current = record_failure(&db.conn, &first, Failure::RateLimited, at(106))
            .await.unwrap();
        assert_eq!(settings::read(&db.conn).await.unwrap(), settings);
        assert_eq!(current[&first.id].retrying(), [true, true]);
        assert_eq!(current[&first.id].failure, Some(Failure::RateLimited));
        let alias = &first.aliases[0].0.report_id;
        assert_eq!(current[alias].retrying(), [false; 2]);
        assert_eq!(current[alias].status, Status::Failed);
        assert!(current[bob_id] == untouched);

        let second = evaluate(&state, &mut current, at(107)).send.unwrap();
        assert_eq!(&second.id, bob_id);
        assert_eq!(second.requested, [true, true]);
        assert!(evaluate(&state, &mut current, at(108)).send.is_none());
    }

    #[tokio::test]
    async fn revocation_and_a_newer_reservation_win_over_a_late_result() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let (mut state, mut book) = due_members();
        let first = evaluate(&state, &mut book, at(105)).send.unwrap();
        let mut settings = state.settings.clone().unwrap();
        settings.codex_wake.drain(..2);
        book.remove(&first.id);
        book.remove(&first.aliases[0].0.report_id);
        settings::save(&db.conn, settings.clone()).await.unwrap();
        write_book(&db.conn, &book).await.unwrap();

        let current = record_failure(&db.conn, &first, Failure::RateLimited, at(106))
            .await.unwrap();
        assert!(current == book, "a late result cannot re-grant either alias");
        state.settings = Some(settings.clone());
        let second = evaluate(&state, &mut book, at(107)).send.unwrap();
        assert_eq!(second.reserved.fingerprint, "bob");
        // The same rule with a different login is a different reservation.
        let newer = book.get_mut(&second.id).unwrap();
        newer.fingerprint = "new member".to_owned();
        write_book(&db.conn, &book).await.unwrap();
        let current = record_failure(&db.conn, &second, Failure::Rejected, at(108))
            .await.unwrap();
        assert!(current == book);
        settings.enabled = false;
        settings::save(&db.conn, settings).await.unwrap();
        book.insert(second.id.clone(), second.reserved.clone());
        write_book(&db.conn, &book).await.unwrap();
        let current = record_failure(&db.conn, &second, Failure::RateLimited, at(109))
            .await.unwrap();
        assert!(current == book);
    }

    #[test]
    fn an_alias_with_a_late_read_does_not_repeat_a_retried_slot() {
        let (mut state, mut book) = due_members();
        let settings = state.settings.as_mut().unwrap();
        settings.codex_wake.truncate(2);
        let primary = settings.codex_wake[0].report_id.clone();
        let alias = settings.codex_wake[1].report_id.clone();
        state.entries.get_mut(&alias).unwrap().codex_reads.latest = None;
        let first = evaluate(&state, &mut book, at(105)).send.unwrap();
        book.get_mut(&primary).unwrap().failed(
            first.requested, first.retrying, Failure::RateLimited, at(105),
        );
        let current = state.entries.get_mut(&primary).unwrap();
        let sample = current.codex_reads.latest.as_mut().unwrap();
        sample.0 = at(165);
        let figures = sample.1.clone();
        let second = evaluate(&state, &mut book, at(165)).send.unwrap();
        assert_eq!(second.retrying, [true, true]);
        assert_eq!(second.reserved.reserved_slots, first.reserved.reserved_slots);

        state.entries.get_mut(&alias).unwrap().codex_reads.latest = Some((at(166), figures));
        assert!(evaluate(&state, &mut book, at(166)).send.is_none());
    }

    #[test]
    fn uncertain_delivery_never_retries_or_reserves_another_member() {
        let (state, mut book) = due_members();
        let first = evaluate(&state, &mut book, at(105)).send.unwrap();
        assert_eq!(failure_for(Outcome::Unknown), None);
        assert_eq!(failure_for(Outcome::Sent), None);
        assert_eq!(failure_for(Outcome::Failed), Some(Failure::Rejected));
        assert_eq!(failure_for(Outcome::Proxy), Some(Failure::Proxy));
        // Simulate losing the process before even collecting the result.
        let raw = serde_json::to_string(&book).unwrap();
        let mut recovered: Book = serde_json::from_str(&raw).unwrap();
        assert_eq!(recovered[&first.id].retrying(), [false; 2]);
        let next = evaluate(&state, &mut recovered, at(106)).send.unwrap();
        assert_eq!(next.reserved.fingerprint, "bob");
        assert!(evaluate(&state, &mut recovered, at(107)).send.is_none());
    }

    #[test]
    fn settings_default_off_and_revocation_vetoes_reserved_work() {
        let settings: UsageLimitsSettings = serde_json::from_str("{}").unwrap();
        assert!(rules(&settings).is_empty());
        let mut state = State::default();
        let mut entry = Entry::new(super::super::test_codex_found());
        let Target::Codex(location) = entry.target.clone() else { unreachable!() };
        let id = location.report_id();
        entry.report.id.clone_from(&id);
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
            retrying: [false; 2],
            aliases: Vec::new(),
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
