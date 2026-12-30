//! A request waits in memory for the person at the computer. The model
//! supplies only a window id, desired level, whole-app flag and explanation.
//! No decision, scope or caller id from the MCP wire is trusted.

use std::collections::BTreeMap;
use std::sync::Mutex;

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
use tokio::time::Instant;

use super::{
    grantable, now_ms, AppChange, AppCommandError, AppTarget, ComputerAccessOutcome,
    ComputerAccessRequest, ComputerCaller, ComputerService, GrantAudience, GrantLevel, GrantScope,
    Refusal, WindowIdentity, ERROR_UNAVAILABLE,
};
use crate::acp::manager::ConnectionManager;
use crate::acp::types::ConnectionStatus;
use crate::computer::agent::GrantAccess;
use crate::computer::backend::ComputerBackend;
use crate::db::{entities::folder::FolderKind, service::folder_service};

const WAIT: std::time::Duration = std::time::Duration::from_secs(300);
const INACTIVE: &str = "The requesting session is no longer active.";
const STALE: &str = "This computer access request expired or is no longer pending.";
const CHANGED: &str = "The window or its sharing changed. No access was granted.";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessPrompt {
    id: String,
    connection_id: String,
    conversation_id: Option<i32>,
    folder_id: Option<i32>,
    folder_name: Option<String>,
    agent: String,
    app_name: String,
    title: String,
    target_id: String,
    whole_app: bool,
    level: GrantLevel,
    reason: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudienceChoice {
    Session,
    Project,
    Global,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessDecision {
    pub id: String,
    pub level: GrantLevel,
    pub audience: AudienceChoice,
    pub expires_minutes: Option<u32>,
}

impl AccessDecision {
    fn access(
        &self,
        prompt: &AccessPrompt,
        session_key: &str,
        now: i64,
    ) -> Result<GrantAccess, &'static str> {
        if self.level == GrantLevel::None || !prompt.level.allows(self.level) {
            return Err("The decision exceeds the requested permission.");
        }
        let audience = match self.audience {
            AudienceChoice::Session => GrantAudience::Session(session_key.to_owned()),
            AudienceChoice::Project => GrantAudience::Project(
                prompt.folder_id.ok_or("This request has no project.")?,
            ),
            AudienceChoice::Global => GrantAudience::Global,
        };
        let expires_at = match self.expires_minutes {
            None => None,
            Some(minutes @ (15 | 60)) => Some(now.saturating_add(i64::from(minutes) * 60_000)),
            _ => return Err("Unsupported access duration."),
        };
        Ok(GrantAccess { audience, expires_at })
    }
}

/// The broker authenticates the connection. Bind its session grant to the
/// linked conversation and the CLI session generation as well, since an ACP
/// process can load a different conversation. Never expose a CLI session id.
#[derive(Clone, PartialEq, Eq)]
struct Origin {
    caller: ComputerCaller,
    conversation_id: Option<i32>,
    turn: u64,
    active_turn: bool,
    agent: String,
}

fn session_key(
    id: &str,
    conversation: Option<i32>,
    changed: Option<std::time::SystemTime>,
) -> String {
    let generation = changed
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!("{}:{generation}:{id}", conversation.unwrap_or_default())
}

fn connection_of(key: &str) -> Option<&str> {
    key.splitn(3, ':').nth(2)
}

#[derive(Clone)]
struct BoundRequest {
    prompt: AccessPrompt,
    origin: Origin,
    identity: WindowIdentity,
    epoch: u64,
    deadline: Instant,
}

struct Pending {
    request: BoundRequest,
    reply: oneshot::Sender<ComputerAccessOutcome>,
}

/// Entries exist only for active, waiting MCP calls. All decisions identify
/// an existing prompt by a one-use id and carry no target or caller.
#[derive(Default)]
struct Inbox(Mutex<BTreeMap<String, Pending>>);

impl Inbox {
    fn insert(&self, pending: Pending) -> Result<(), &'static str> {
        let mut queue = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let prompt = &pending.request.prompt;
        if queue.values().any(|p| p.request.prompt.connection_id == prompt.connection_id) {
            return Err("This session already has a pending computer access request.");
        }
        queue.insert(prompt.id.clone(), pending);
        Ok(())
    }

    fn remove(&self, id: &str) -> Option<Pending> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).remove(id)
    }

    fn get(&self, id: &str) -> Option<BoundRequest> {
        let queue = self.0.lock().unwrap_or_else(|p| p.into_inner());
        queue.get(id).map(|p| p.request.clone())
    }

    fn clear(&self) -> bool {
        let mut queue = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let changed = !queue.is_empty();
        queue.clear();
        changed
    }
}

/// If the MCP transport disappears (including cancellation by the agent),
/// the corresponding card disappears too. No UI response can resurrect it.
struct Waiting<'a> {
    service: &'a ComputerService,
    id: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if self.service.access.inbox.remove(&self.id).is_some() {
            self.service.events.access_changed();
        }
    }
}

pub(super) struct AccessDesk {
    connections: ConnectionManager,
    db: DatabaseConnection,
    inbox: Inbox,
}

impl AccessDesk {
    pub(super) fn new(connections: ConnectionManager, db: DatabaseConnection) -> Self {
        Self {
            connections,
            db,
            inbox: Inbox::default(),
        }
    }

    async fn origin(&self, id: &str) -> Option<Origin> {
        let state = self.connections.get_state(id).await?;
        let state = state.read().await;
        if matches!(state.status, ConnectionStatus::Disconnected | ConnectionStatus::Error) {
            return None;
        }
        let conversation = state.conversation_id.filter(|v| *v > 0);
        Some(Origin {
            caller: ComputerCaller {
                connection_id: session_key(id, conversation, state.external_id_changed_at),
                // Only a linked conversation can carry a project grant.
                folder_id: conversation.and(state.folder_id).filter(|v| *v > 0),
            },
            conversation_id: conversation,
            turn: state.turns_completed,
            active_turn: (state.turn_in_flight || state.agent_initiated_turn
                || state.status == ConnectionStatus::Prompting)
                && state.cancel_applied_for_turn != Some(state.turns_completed),
            agent: state.agent_type.as_wire().into_owned(),
        })
    }

    pub(super) async fn caller(&self, id: &str) -> Result<ComputerCaller, Refusal> {
        self.origin(id).await.map(|s| s.caller)
            .ok_or_else(|| Refusal::refused(ERROR_UNAVAILABLE, INACTIVE.to_owned()))
    }

    pub(super) async fn still_current(&self, caller: &ComputerCaller) -> bool {
        let Some(id) = connection_of(&caller.connection_id) else {
            return false;
        };
        self.origin(id).await.is_some_and(|s| s.caller == *caller)
    }

    // Chat and personal folders are implementation details, not projects.
    // This lookup runs when proposing/approving a share, not on every frame.
    async fn project(&self, origin: &Origin) -> Option<(i32, String)> {
        let id = origin.caller.folder_id?;
        let folder = folder_service::get_folder_by_id(&self.db, id).await.ok()??;
        (folder.kind == FolderKind::Regular).then_some((id, folder.alias.unwrap_or(folder.name)))
    }
}

impl ComputerService {
    pub(super) fn install_access_wait(self: &std::sync::Arc<Self>) {
        let weak = std::sync::Arc::downgrade(self);
        self.access.connections.install_computer_wait(move |connection_id| {
            let Some(service) = weak.upgrade() else { return false; };
            let queue = service.access.inbox.0.lock().unwrap_or_else(|p| p.into_inner());
            queue.values().any(|p| p.request.prompt.connection_id == connection_id)
        });
    }

    pub fn access_requests(&self) -> Vec<AccessPrompt> {
        let queue = self.access.inbox.0.lock().unwrap_or_else(|p| p.into_inner());
        queue.values().map(|p| p.request.prompt.clone()).collect()
    }

    /// Called under the same gate as Stop, disable and revoke-all.
    pub(super) fn cancel_requests(&self) {
        if self.access.inbox.clear() {
            self.events.access_changed();
        }
    }

    /// This only tidies the panel. Enforcement always checks the live caller
    /// at the time of use, even between sweeps.
    pub(super) async fn reap_sessions(&self) {
        for key in self.targets.session_audiences() {
            let Some(id) = connection_of(&key) else {
                continue;
            };
            if self.access.origin(id).await.is_none_or(|s| s.caller.connection_id != key) {
                self.announce_change(self.targets.revoke_session(&key));
            }
        }
        for prompt in self.access_requests() {
            let origin = self.access.origin(&prompt.connection_id).await;
            if self.access.inbox.get(&prompt.id).is_some_and(|p| Some(p.origin) != origin)
                && self.access.inbox.remove(&prompt.id).is_some()
            {
                self.events.access_changed();
            }
        }
    }

    pub(super) async fn request_access(
        &self,
        connection_id: &str,
        request: ComputerAccessRequest,
    ) -> ComputerAccessOutcome {
        let stop = self.stop_count();
        if let Err(why) = request.validate() {
            return ComputerAccessOutcome::denied(why);
        }
        let Ok(config) = self.usable().await else {
            return ComputerAccessOutcome::denied("Computer use is disabled.");
        };
        let Some(origin) = self.access.origin(connection_id).await.filter(|s| s.active_turn) else {
            return ComputerAccessOutcome::denied(INACTIVE);
        };
        let (folder_id, folder_name) = self.access.project(&origin).await.unzip();
        self.sweep().await;
        let Some(entry) = self.targets.get(&request.target_id)
            .filter(|e| !e.gone && e.worth_listing_for(&origin.caller)) else {
            return ComputerAccessOutcome::denied("List the available windows first.");
        };
        if let Err(why) = grantable(&entry.app, &self.me, &super::blocklist_of(&config)) {
            return ComputerAccessOutcome::denied(why.note());
        }
        if self.check_identity(&entry.target_id, &entry.identity).is_err() {
            return ComputerAccessOutcome::denied(CHANGED);
        }
        if let Some(grant) = entry.grant_for(&origin.caller) {
            if grant.level.allows(request.level)
                && (!request.whole_app || grant.scope == GrantScope::App)
            {
                return ComputerAccessOutcome {
                    level: grant.level,
                    note: "Access is already available. Read the window before acting.".into(),
                };
            }
        }
        if self.targets.shared_screen().is_some() {
            return ComputerAccessOutcome::denied(
                "The entire screen is shared. Only the person can change it.",
            );
        }
        if !request.whole_app && entry.grant.as_ref().is_some_and(|g| g.scope == GrantScope::App) {
            return ComputerAccessOutcome::denied(
                "Window sharing cannot be changed separately here. Request the whole application only if needed.",
            );
        }

        let id = uuid::Uuid::new_v4().to_string();
        let prompt = AccessPrompt {
            id: id.clone(),
            connection_id: connection_id.to_owned(),
            conversation_id: origin.conversation_id,
            folder_id,
            folder_name,
            agent: origin.agent.clone(),
            app_name: entry.app.name.clone(),
            title: entry.title,
            target_id: entry.target_id,
            whole_app: request.whole_app,
            level: request.level,
            reason: request.reason,
        };
        let deadline = Instant::now() + WAIT;
        let (reply, receive) = oneshot::channel();
        {
            let _gate = self.grant_gate.lock().unwrap_or_else(|p| p.into_inner());
            let policy = self.policy.lock().unwrap_or_else(|p| p.into_inner());
            if !policy.enabled || self.stopped_since(stop)
                || grantable(&entry.app, &self.me, &policy.blocklist).is_err()
            {
                return ComputerAccessOutcome::denied(STALE);
            }
            let pending = Pending {
                request: BoundRequest {
                    prompt,
                    origin,
                    identity: entry.identity,
                    epoch: entry.epoch,
                    deadline,
                },
                reply,
            };
            if let Err(why) = self.access.inbox.insert(pending) {
                return ComputerAccessOutcome::denied(why);
            }
        }
        // Never hold the driver queue or grant gate waiting for a person.
        let _waiting = Waiting { service: self, id };
        self.events.access_changed();
        match tokio::time::timeout_at(deadline, receive).await {
            Ok(Ok(answer)) => answer,
            _ => ComputerAccessOutcome::denied(STALE),
        }
    }

    pub async fn resolve_access(&self, decision: AccessDecision) -> Result<(), AppCommandError> {
        let stale = || AppCommandError::configuration_invalid(STALE);
        if decision.level == GrantLevel::None {
            let pending = self.access.inbox.remove(&decision.id).ok_or_else(stale)?;
            let _ = pending.reply.send(ComputerAccessOutcome::denied(
                "The user denied access. Do not ask again for this task.",
            ));
            self.events.access_changed();
            return Ok(());
        }

        let bound = self.access.inbox.get(&decision.id).ok_or_else(stale)?;
        // Serialize approval against driver actions, but keep Stop and refusal
        // live even if the driver stalls. Consume the id only after the wait.
        let _turn = self.turn.lock().await;
        let check = self.check_request(&bound, &decision).await;
        let (pending, result) = {
            let _gate = self.grant_gate.lock().unwrap_or_else(|p| p.into_inner());
            let pending = self.access.inbox.remove(&decision.id).ok_or_else(stale)?;
            let result = check.and_then(|()| {
                if pending.reply.is_closed() || Instant::now() >= bound.deadline {
                    return Err(STALE);
                }
                self.approve(&bound, &decision)
            });
            (pending, result)
        };
        self.events.access_changed();
        match result {
            Ok(change) => {
                self.announce_change(change);
                let _ = pending.reply.send(ComputerAccessOutcome {
                    level: decision.level,
                    note: "The user granted access. Read the window before acting.".into(),
                });
                Ok(())
            }
            Err(why) => {
                let _ = pending.reply.send(ComputerAccessOutcome::denied(why));
                Err(AppCommandError::configuration_invalid(why))
            }
        }
    }

    async fn check_request(
        &self,
        request: &BoundRequest,
        decision: &AccessDecision,
    ) -> Result<(), &'static str> {
        if Instant::now() >= request.deadline || self.access.inbox.get(&decision.id).is_none() {
            return Err(STALE);
        }
        // Refresh the OS window identity. An old thumbnail or a relaunched
        // application must never inherit a click on a stale prompt.
        let pid = request.identity.pid;
        let windows = self.backend.list_windows(Some(pid)).await.map_err(|_| CHANGED)?;
        let (_, ended) = self.targets.observe(&windows, Some(pid));
        self.announce(&ended);
        if matches!(decision.audience, AudienceChoice::Project)
            && self.access.project(&request.origin).await.map(|(id, _)| id)
                != request.prompt.folder_id
        {
            return Err(INACTIVE);
        }
        let current = self.access.origin(&request.prompt.connection_id).await;
        if current.as_ref() != Some(&request.origin) {
            return Err(INACTIVE);
        }
        Ok(())
    }

    /// No awaits between consuming the prompt, checking policy and granting.
    /// Caller holds grant_gate, as do manual sharing, Stop and switch-off.
    fn approve(
        &self,
        request: &BoundRequest,
        decision: &AccessDecision,
    ) -> Result<AppChange, &'static str> {
        let prompt = &request.prompt;
        let now = now_ms();
        let access = decision.access(prompt, &request.origin.caller.connection_id, now)?;
        let policy = self.policy.lock().unwrap_or_else(|p| p.into_inner());
        let target = &prompt.target_id;
        let entry = self.targets.get(target).ok_or(CHANGED)?;
        if !policy.enabled || entry.gone || entry.identity != request.identity
            || entry.epoch != request.epoch || entry.app.name != prompt.app_name
            || (!prompt.whole_app && entry.title != prompt.title)
            || self.check_identity(target, &request.identity).is_err()
        {
            return Err(CHANGED);
        }
        if prompt.whole_app {
            self.targets
                .share_app_for(
                    Some(access),
                    AppTarget::Window(target),
                    decision.level,
                    now,
                    &self.me,
                    &policy.blocklist,
                )
                .map_err(|_| CHANGED)
        } else {
            let change = self.targets
                .share_for(Some(access), target, decision.level, now, &self.me, &policy.blocklist)
                .map_err(|_| CHANGED)?;
            Ok(AppChange {
                windows: change.into_iter().collect(),
                app_changed: false,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt() -> AccessPrompt {
        AccessPrompt {
            id: "request".into(),
            connection_id: "conn".into(),
            conversation_id: Some(4),
            folder_id: Some(7),
            folder_name: Some("Editor project".into()),
            agent: "Codeg".into(),
            app_name: "Editor".into(),
            title: "Document".into(),
            target_id: "w5".into(),
            whole_app: false,
            level: GrantLevel::Control,
            reason: "Check layout".into(),
        }
    }

    #[test]
    fn decisions_are_bounded_by_the_request_and_the_linked_project() {
        let mut prompt = prompt();
        let mut decision: AccessDecision = serde_json::from_value(serde_json::json!({
            "id": "request", "level": "read", "audience": "session", "expiresMinutes": 15,
        })).unwrap();
        let access = decision.access(&prompt, "session-key", 500).unwrap();
        assert_eq!(access.audience, GrantAudience::Session("session-key".into()));
        assert_eq!(access.expires_at, Some(900_500));
        decision.audience = AudienceChoice::Project;
        assert_eq!(
            decision.access(&prompt, "session-key", 0).unwrap().audience,
            GrantAudience::Project(7),
        );
        prompt.folder_id = None;
        assert!(decision.access(&prompt, "session-key", 0).is_err());
        decision.audience = AudienceChoice::Global;
        decision.expires_minutes = None;
        assert_eq!(
            decision.access(&prompt, "session-key", 0).unwrap(),
            GrantAccess { audience: GrantAudience::Global, expires_at: None },
        );
        decision.expires_minutes = Some(0);
        assert!(decision.access(&prompt, "session-key", 0).is_err());
        decision.expires_minutes = Some(60);
        prompt.level = GrantLevel::Read;
        decision.level = GrantLevel::Control;
        assert!(decision.access(&prompt, "session-key", 0).is_err());
        decision.level = GrantLevel::None;
        assert!(decision.access(&prompt, "session-key", 0).is_err());
        assert!(serde_json::from_value::<AccessDecision>(serde_json::json!({
            "id": "request", "level": "read", "audience": "project", "folderId": 9
        })).is_err());
    }

    #[test]
    fn loading_another_conversation_invalidates_the_previous_session_key() {
        let id = "test:connection";
        let first = session_key(id, Some(1), None);
        assert_eq!(connection_of(&first), Some(id));
        assert_ne!(first, session_key(id, Some(2), None));
        assert_ne!(first, session_key("peer", Some(1), None));
        assert_ne!(first, session_key(id, Some(1), Some(std::time::SystemTime::now())));
    }

    fn pending(id: &str) -> (Pending, oneshot::Receiver<ComputerAccessOutcome>) {
        let (reply, receive) = oneshot::channel();
        let mut prompt = prompt();
        prompt.id = id.into();
        let origin = Origin {
            caller: ComputerCaller { connection_id: "conn".into(), folder_id: Some(7) },
            conversation_id: prompt.conversation_id,
            turn: 1,
            active_turn: true,
            agent: prompt.agent.clone(),
        };
        let identity = WindowIdentity {
            pid: 42, started_at: Some(1), window_id: 2, content: None,
        };
        let request = BoundRequest {
            prompt, origin, identity, epoch: 0, deadline: Instant::now() + WAIT,
        };
        (Pending { request, reply }, receive)
    }

    #[tokio::test]
    async fn answers_are_single_use_and_stop_drops_the_waiter() {
        let inbox = Inbox::default();
        let (first, answer) = pending("first");
        inbox.insert(first).unwrap();
        assert!(inbox.insert(pending("duplicate").0).is_err());
        let first = inbox.remove("first").unwrap();
        first.reply.send(ComputerAccessOutcome::denied("Declined")).unwrap();
        assert_eq!(answer.await.unwrap().level, GrantLevel::None);
        let (second, waiting) = pending("second");
        inbox.insert(second).unwrap();
        assert!(inbox.remove("first").is_none());
        assert!(inbox.clear());
        assert!(waiting.await.is_err());
        assert!(inbox.remove("second").is_none());
        assert!(!inbox.clear());
    }
}
