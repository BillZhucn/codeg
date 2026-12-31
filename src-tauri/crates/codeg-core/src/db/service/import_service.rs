use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use codeg_protocol::agent::AgentInstanceId;

use crate::agents::history_group;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, Condition, DatabaseConnection,
    EntityTrait, QueryFilter, QuerySelect, Set,
};

use crate::db::entities::{agent_instance, conversation, conversation_instance_move};
use crate::db::error::DbError;
use crate::db::service::personal_agent_service::stored_instance;
use crate::db::service::{agent_setting_service, conversation_branch_service, conversation_service};
use crate::models::{AgentType, ConversationSummary, ImportResult};
use crate::parsers::{
    build_agent_parser, normalize_path_for_matching, path_eq_for_matching, AgentEnv, AgentEnvs,
    AgentParser,
};

/// Every locally-parsable agent, in the canonical parser order.
const ALL_PARSER_AGENTS: [AgentType; 21] = [
    AgentType::ClaudeCode,
    AgentType::Codex,
    AgentType::OpenCode,
    AgentType::Gemini,
    AgentType::OpenClaw,
    AgentType::Cline,
    AgentType::Hermes,
    AgentType::CodeBuddy,
    AgentType::KimiCode,
    AgentType::Pi,
    AgentType::Grok,
    AgentType::Cursor,
    AgentType::DeepSeek,
    AgentType::Qoder,
    AgentType::Antigravity,
    AgentType::Kiro,
    AgentType::ZCode,
    // Codeg-owned ACP message history, enriched with usage from TRAE's native
    // token_usage_record rows.
    AgentType::Trae,
    // Codeg-owned ACP history only; Command Code's own session trees are not
    // read.
    AgentType::CommandCode,
    // Codeg-owned ACP history only; no import of MiniMax Code CLI sessions.
    AgentType::MiniMaxCode,
    AgentType::Copilot,
];

fn build_parser(agent_type: AgentType, env: &AgentEnv) -> Box<dyn AgentParser> {
    build_agent_parser(agent_type, env)
}

/// List every local agent's sessions — one `spawn_blocking` per parser so the
/// filesystem walks run concurrently (each closure captures the Copy
/// `AgentType` and that agent's launch environment from `envs`, and constructs
/// its parser inside, since `dyn AgentParser` is not `Send`). The environment
/// is what finds a store the agent's settings relocated (`CLAUDE_CONFIG_DIR`,
/// `CODEX_HOME`, …). `on_agent_done(agent, done, total, session_count)` fires once
/// per parser (in fixed parser order) so callers can surface scan progress. A
/// parser error is logged and contributes zero sessions; the scan still
/// completes.
///
/// Delegation children (`parent_id.is_some()`) are filtered out here: they are
/// captured live by the delegation flow with their parent linkage, and
/// `import_one` inserts new rows with `parent_id: None` — importing one from a
/// parser listing would surface a sub-session as a root conversation.
/// So are the sessions codeg ran itself to generate text
/// ([`crate::acp::one_shot`]): they were never conversations, and are told
/// apart by the directory they ran in.
/// Duplicates are dropped by `(agent_type, id)`, matching
/// `list_conversations_sync`.
const LOCAL_SUMMARY_SCAN_CONCURRENCY: usize = 4;

fn local_summary_scan_semaphore() -> Arc<tokio::sync::Semaphore> {
    static SEM: LazyLock<Arc<tokio::sync::Semaphore>> =
        LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(LOCAL_SUMMARY_SCAN_CONCURRENCY)));
    Arc::clone(&SEM)
}

async fn spawn_blocking_with_permit<T, F>(
    semaphore: Arc<tokio::sync::Semaphore>,
    f: F,
) -> tokio::task::JoinHandle<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let permit = semaphore
        .acquire_owned()
        .await
        .expect("local summary scan semaphore must stay open");
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        f()
    })
}

pub async fn collect_local_summaries<F>(
    envs: &AgentEnvs,
    mut on_agent_done: F,
) -> Vec<(AgentType, ConversationSummary)>
where
    F: FnMut(AgentType, u32, u32, u32),
{
    let total = ALL_PARSER_AGENTS.len() as u32;
    let semaphore = local_summary_scan_semaphore();

    let mut tasks: Vec<(AgentType, tokio::task::JoinHandle<Vec<ConversationSummary>>)> =
        Vec::with_capacity(ALL_PARSER_AGENTS.len());
    for at in ALL_PARSER_AGENTS {
        let env = envs.get(at);
        let handle = spawn_blocking_with_permit(Arc::clone(&semaphore), move || {
            match build_parser(at, &env).list_conversations() {
                Ok(convs) => convs,
                Err(e) => {
                    tracing::error!(target: "codeg_lib::db::service::import_service", "Error listing {} conversations: {}", at, e);
                    Vec::new()
                }
            }
        })
        .await;
        tasks.push((at, handle));
    }

    let mut all: Vec<(AgentType, ConversationSummary)> = Vec::new();
    let mut seen: std::collections::HashSet<(AgentType, String)> = std::collections::HashSet::new();
    let generated = crate::acp::generation_paths::GenerationPaths::current();
    let mut done = 0u32;

    // Awaiting in parser order only affects callback ordering — all twelve
    // walks already run concurrently on the blocking pool.
    for (at, task) in tasks {
        let mut count = 0u32;
        match task.await {
            Ok(convs) => {
                for c in convs {
                    if c.parent_id.is_some() {
                        continue;
                    }
                    if c.folder_path
                        .as_deref()
                        .is_some_and(|p| generated.contains(p))
                    {
                        continue;
                    }
                    if seen.insert((at, c.id.clone())) {
                        all.push((at, c));
                        count += 1;
                    }
                }
            }
            Err(e) => {
                tracing::error!(target: "codeg_lib::db::service::import_service", "Session listing task for {} panicked: {}", at, e);
            }
        }
        done += 1;
        on_agent_done(at, done, total, count);
    }

    all
}

/// What an import does when a parsed session already has a SOFT-DELETED row.
///
/// Deleting a conversation in codeg only stamps `deleted_at`; neither the row
/// nor the agent's session file is destroyed. So "import" has a meaningful
/// answer for a deleted session — bring it back — but only when the user asked
/// for that specific session by name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeletedPolicy {
    /// Leave it deleted (and untouched). The default for every implicit pass:
    /// the whole-folder sweep and the scan's drive-by refresh both walk
    /// sessions the user never picked, and resurrecting a conversation they
    /// deliberately deleted is not a refresh.
    Skip,
    /// Un-delete the existing row in place — see
    /// [`conversation_service::restore_soft_deleted`]. Only the import picker
    /// passes this, where every item is a session the user explicitly checked
    /// while its row was badged as deleted.
    Restore,
}

/// Reconcile a batch of parsed summaries into `folder_id` via [`import_one_with_pass`].
/// Returns the tally plus the ids of already-imported conversations whose title
/// was refreshed, so the caller can broadcast a sidebar upsert without
/// re-querying. Strict: the first row error aborts and propagates — this is the
/// legacy per-folder import's contract, so its public command still surfaces DB
/// failures rather than silently returning `0/0/0`. The batch importer uses the
/// resilient [`import_summaries_resilient`] instead. `counted_elsewhere` is
/// [`sessions_counted_elsewhere`] for this import.
pub async fn import_summaries(
    conn: &DatabaseConnection,
    folder_id: i32,
    items: &[(AgentType, ConversationSummary)],
    deleted: DeletedPolicy,
    counted_elsewhere: &HashSet<(AgentType, String)>,
) -> Result<(ImportResult, Vec<i32>), DbError> {
    let hidden_branches = conversation_branch_service::load_all_hidden_branch_sessions(conn).await?;
    import_summaries_with_pass(
        conn, folder_id, items, deleted, counted_elsewhere, &hidden_branches,
        ImportPass::ExplicitSelection,
    ).await
}

/// Like [`import_summaries`] but resilient — a single row's DB error is logged
/// and counted in the returned `failed` count rather than aborting the group.
/// The batch importer wants this because each `import_one` insert autocommits:
/// a mid-loop `?`-abort would strand already-committed rows uncounted and leave
/// their (already-created) folder unbroadcast, and imports are idempotent so a
/// re-run finishes the rest — rolling good rows back would be worse. Callers
/// surface the `failed` count in their own structured result.
#[codeg_macros::boxed_async]
pub async fn import_summaries_resilient(
    conn: &DatabaseConnection,
    folder_id: i32,
    items: &[(AgentType, ConversationSummary)],
    deleted: DeletedPolicy,
    counted_elsewhere: &HashSet<(AgentType, String)>,
) -> (ImportResult, Vec<i32>, u32) {
    let rules = ImportRules::load_or_default(conn).await;
    let mut imported = 0u32;
    let mut updated = 0u32;
    let mut skipped = 0u32;
    let mut restored = 0u32;
    let mut failed = 0u32;
    let mut updated_ids: Vec<i32> = Vec::new();
    let hidden_branches = match conversation_branch_service::load_all_hidden_branch_sessions(conn).await {
        Ok(set) => set,
        Err(e) => {
            tracing::warn!(
                target: "codeg_lib::db::service::import_service",
                error = %e,
                "failed to load hidden branch sessions before resilient import"
            );
            HashSet::new()
        }
    };

    for (agent_type, summary) in items {
        match import_one_with_pass(
            conn,
            folder_id,
            agent_type,
            summary,
            deleted,
            counted_elsewhere,
            &hidden_branches,
            ImportPass::ExplicitSelection,
            &rules,
        )
        .await
        {
            Ok(ImportOutcome::Imported) => imported += 1,
            Ok(ImportOutcome::Updated(id)) => {
                updated += 1;
                updated_ids.push(id);
            }
            Ok(ImportOutcome::Restored) => restored += 1,
            Ok(ImportOutcome::Skipped) => skipped += 1,
            Err(e) => {
                failed += 1;
                tracing::error!(target: "codeg_lib::db::service::import_service", 
                    "Failed to import session {} ({}): {}",
                    summary.id,
                    agent_type,
                    e
                );
            }
        }
    }

    (
        ImportResult { imported, updated, skipped, restored },
        updated_ids,
        failed,
    )
}

/// Import (and refresh the titles of) the local agent sessions under
/// `folder_path`. Strict: a DB error surfaces to the caller (the legacy
/// command's back-compat contract).
///
/// A whole-folder sweep never restores: [`DeletedPolicy::Skip`], because the
/// user picked a FOLDER here, not the individual sessions, and every session
/// they ever deleted under it would come back.
#[codeg_macros::boxed_async]
pub async fn import_local_conversations(
    conn: &DatabaseConnection,
    folder_id: i32,
    folder_path: &str,
) -> Result<(ImportResult, Vec<i32>), DbError> {
    let envs = agent_setting_service::load_agent_envs(conn).await;
    let summaries = collect_local_summaries(&envs, |_, _, _, _| {}).await;
    let matched: Vec<(AgentType, ConversationSummary)> = summaries
        .into_iter()
        .filter(|(_, c)| {
            c.folder_path
                .as_deref()
                .map(|p| path_eq_for_matching(p, folder_path))
                .unwrap_or(false)
        })
        .collect();

    let counted_elsewhere =
        sessions_counted_elsewhere(conn, &crate::paths::codeg_acp_transcripts_root())
            .await?;
    let hidden_branches =
        conversation_branch_service::load_all_hidden_branch_sessions(conn).await?;
    let empty_live = HashSet::new();
    import_summaries_with_pass(
        conn,
        folder_id,
        &matched,
        DeletedPolicy::Skip,
        &counted_elsewhere,
        &hidden_branches,
        ImportPass::BackgroundSync {
            active_live_sessions: &empty_live,
        },
    )
    .await
}

/// Aggregated outcome of a single-pass background sync across multiple open
/// folders.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BatchAutoSyncResult {
    pub imported: u32,
    pub updated: u32,
    pub skipped: u32,
    pub failed: u32,
    pub touched_folder_ids: Vec<i32>,
    pub updated_conversation_ids: Vec<i32>,
}

/// Load every configured agent launch environment and run all local session
/// parsers ONCE concurrently.
#[codeg_macros::boxed_async]
pub async fn collect_all_local_summaries_once(
    conn: &DatabaseConnection,
) -> Vec<(AgentType, ConversationSummary)> {
    let envs = agent_setting_service::load_agent_envs(conn).await;
    collect_local_summaries(&envs, |_, _, _, _| {}).await
}

/// Reconcile an already-collected slice of local session summaries across all
/// `folders` (`(folder_id, folder_path)`) in a single pass.
///
/// Unlike per-folder loops that re-scan every agent's disk store once per open
/// folder, callers pass `summaries` from [`collect_all_local_summaries_once`]
/// (scanning disk once) and `active_live_sessions` from `ConnectionManager` so
/// brand-new or unlinked live ACP sessions — and 0-message placeholder files —
/// are never inserted as ghost rows. Converged existing rows execute zero
/// SQLite writes.
#[codeg_macros::boxed_async]
pub async fn auto_sync_summaries_for_folders(
    conn: &DatabaseConnection,
    folders: &[(i32, String)],
    summaries: &[(AgentType, ConversationSummary)],
    active_live_sessions: &HashSet<(AgentType, String)>,
) -> Result<BatchAutoSyncResult, DbError> {
    let mut folder_by_norm_path: HashMap<String, i32> = HashMap::with_capacity(folders.len());
    for (folder_id, path) in folders {
        let norm = normalize_path_for_matching(path);
        if !norm.is_empty() {
            folder_by_norm_path.entry(norm).or_insert(*folder_id);
        }
    }
    if folder_by_norm_path.is_empty() || summaries.is_empty() {
        return Ok(BatchAutoSyncResult::default());
    }

    let mut matched: Vec<(i32, &AgentType, &ConversationSummary)> = Vec::new();
    for (agent_type, summary) in summaries {
        let Some(raw_path) = summary.folder_path.as_deref() else {
            continue;
        };
        let norm = normalize_path_for_matching(raw_path);
        if let Some(&folder_id) = folder_by_norm_path.get(&norm) {
            matched.push((folder_id, agent_type, summary));
        }
    }
    if matched.is_empty() {
        return Ok(BatchAutoSyncResult::default());
    }

    let counted_elsewhere =
        sessions_counted_elsewhere(conn, &crate::paths::codeg_acp_transcripts_root())
            .await?;
    let hidden_branches =
        conversation_branch_service::load_all_hidden_branch_sessions(conn).await?;
    let rules = ImportRules::load(conn).await?;
    let pass = ImportPass::BackgroundSync {
        active_live_sessions,
    };

    let mut out = BatchAutoSyncResult::default();
    for (folder_id, agent_type, summary) in matched {
        match import_one_with_pass(
            conn,
            folder_id,
            agent_type,
            summary,
            DeletedPolicy::Skip,
            &counted_elsewhere,
            &hidden_branches,
            pass,
            &rules,
        )
        .await
        {
            Ok(ImportOutcome::Imported) => {
                out.imported = out.imported.saturating_add(1);
                if !out.touched_folder_ids.contains(&folder_id) {
                    out.touched_folder_ids.push(folder_id);
                }
            }
            Ok(ImportOutcome::Updated(id)) => {
                out.updated = out.updated.saturating_add(1);
                out.updated_conversation_ids.push(id);
                if !out.touched_folder_ids.contains(&folder_id) {
                    out.touched_folder_ids.push(folder_id);
                }
            }
            Ok(ImportOutcome::Restored) => {
                out.updated = out.updated.saturating_add(1);
                if !out.touched_folder_ids.contains(&folder_id) {
                    out.touched_folder_ids.push(folder_id);
                }
            }
            Ok(ImportOutcome::Skipped) => {
                out.skipped = out.skipped.saturating_add(1);
            }
            Err(e) => {
                out.failed = out.failed.saturating_add(1);
                tracing::warn!(target: "codeg_lib::db::service::import_service",
                    folder_id,
                    session_id = %summary.id,
                    agent = %agent_type,
                    error = %e,
                    "[auto_sync] failed to sync external session"
                );
            }
        }
    }

    Ok(out)
}

#[derive(Clone, Copy)]
enum ImportPass<'a> {
    /// Explicit user-selected sessions (the import picker): always invalidates
    /// the token-usage stamp on existing live rows and imports selected items
    /// regardless of message count.
    ExplicitSelection,
    /// Whole-folder sweep or periodic background sync: skips 0-message files
    /// and active live ACP sessions when inserting new rows, leaves
    /// `InProgress` rows untouched, and only invalidates `token_usage_sync`
    /// when the row actually changed so converged scans perform zero DB writes.
    BackgroundSync {
        active_live_sessions: &'a HashSet<(AgentType, String)>,
    },
}

async fn import_summaries_with_pass(
    conn: &DatabaseConnection,
    folder_id: i32,
    items: &[(AgentType, ConversationSummary)],
    deleted: DeletedPolicy,
    counted_elsewhere: &HashSet<(AgentType, String)>,
    hidden_branches: &HashSet<(String, String)>,
    pass: ImportPass<'_>,
) -> Result<(ImportResult, Vec<i32>), DbError> {
    let rules = ImportRules::load(conn).await?;
    let mut imported = 0u32;
    let mut updated = 0u32;
    let mut skipped = 0u32;
    let mut restored = 0u32;
    let mut updated_ids: Vec<i32> = Vec::new();

    for (agent_type, summary) in items {
        match import_one_with_pass(
            conn,
            folder_id,
            agent_type,
            summary,
            deleted,
            counted_elsewhere,
            hidden_branches,
            pass,
            &rules,
        )
        .await?
        {
            ImportOutcome::Imported => imported += 1,
            ImportOutcome::Updated(id) => {
                updated += 1;
                updated_ids.push(id);
            }
            ImportOutcome::Restored => restored += 1,
            ImportOutcome::Skipped => skipped += 1,
        }
    }

    Ok((
        ImportResult {
            imported,
            updated,
            skipped,
            restored,
        },
        updated_ids,
    ))
}

/// Outcome of reconciling a single parsed session against the DB.
#[derive(Debug, PartialEq, Eq)]
enum ImportOutcome {
    /// A new conversation row was inserted.
    Imported,
    /// An already-imported conversation was refreshed in place (title and/or
    /// transcript activity); carries the row id so the caller can broadcast a
    /// sidebar upsert.
    Updated(i32),
    /// A soft-deleted conversation was brought back (and then refreshed like
    /// any other existing row). Counted separately from `Updated` because the
    /// user is owed a distinct number: "3 restored" is a different fact from
    /// "3 titles refreshed".
    Restored,
    /// Already imported and nothing changed — or the row is one the sidebar
    /// never shows (a delegation child, or a soft-deleted row under
    /// [`DeletedPolicy::Skip`]), or another agent's conversation already counts
    /// the session's usage (see [`sessions_counted_elsewhere`]).
    Skipped,
}

/// The `conversation.agent_type` column's string form.
fn agent_type_db_str(agent_type: &AgentType) -> String {
    serde_json::to_value(agent_type)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// The built-in agent whose sessions `agent` runs, when `agent` is a custom one
/// whose usage is recorded (see [`crate::acp::reported_usage`]): Claude Code for
/// the official Claude adapter, GitHub Copilot for its CLI. Told from the
/// agent's current registration, the definition its next launch records under.
fn counted_as(agent: AgentType) -> Option<AgentType> {
    let meta = crate::acp::custom_registry::get(agent.custom_id()?)?;
    if crate::acp::reported_usage::is_official_claude_adapter(agent, &meta.distribution) {
        return Some(AgentType::ClaudeCode);
    }
    let family = crate::acp::agent_family::builtin_family(agent);
    (family == AgentType::Copilot).then_some(family)
}

/// The sessions of Claude Code and GitHub Copilot whose token usage a live
/// conversation of another agent counts, by the built-in agent and the id.
///
/// A custom agent on the official Claude adapter runs Claude Code itself. When
/// it shares Claude Code's config directory, each session it runs is also a
/// Claude Code session under the same id, and importing that session as a
/// Claude Code conversation too would count the same work twice. Its
/// conversation counts the session it holds, those it had on that agent before
/// it was moved, and every session their transcripts continue (see
/// [`crate::acp_transcript::TranscriptHeader::continues_from`]): when a
/// session cannot be loaded again — its config directory changed, say — codeg
/// carries the conversation on in a new one, and the earlier session stays on
/// disk under its own id. The same goes for a custom agent that is the Copilot
/// CLI, and the sessions in Copilot's directory.
///
/// Only the agent's current registration is consulted, so conversations
/// recorded under a definition the agent no longer has (removed, or moved to
/// another adapter) are not recognized. Nor is the work after a plan approval
/// that clears the context: the adapter carries on in a new Claude Code
/// session, under an id no conversation or transcript holds.
#[codeg_macros::boxed_async]
pub async fn sessions_counted_elsewhere(
    conn: &DatabaseConnection,
    transcripts_root: &Path,
) -> Result<HashSet<(AgentType, String)>, DbError> {
    let custom = crate::models::agent::CUSTOM_AGENT_WIRE_PREFIX;
    let left = conversation_instance_move::Entity::find()
        .select_only()
        .column(conversation_instance_move::Column::ConversationId)
        .column(conversation_instance_move::Column::FromInstance)
        .column(conversation_instance_move::Column::FromExternalId)
        .filter(conversation_instance_move::Column::FromInstance.starts_with(custom))
        .filter(conversation_instance_move::Column::FromExternalId.is_not_null())
        .into_tuple::<(i32, String, Option<String>)>()
        .all(conn)
        .await?;
    let live = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .column(conversation::Column::AgentType)
        .column(conversation::Column::ExternalId)
        .filter(
            Condition::any()
                .add(conversation::Column::AgentType.starts_with(custom))
                .add(conversation::Column::Id.is_in(left.iter().map(|row| row.0))),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .into_tuple::<(i32, String, Option<String>)>()
        .all(conn)
        .await?;

    let live_ids: HashSet<i32> = live.iter().map(|row| row.0).collect();
    let held = live
        .iter()
        .map(|(_, agent, session)| (AgentType::from_wire(agent), session));
    let held_before = left
        .iter()
        .filter(|(conversation, _, _)| live_ids.contains(conversation))
        .map(|(_, source, session)| {
            let instance = source.parse::<AgentInstanceId>().ok();
            (instance.map(|id| id.kind()), session)
        });
    let mut sessions = HashSet::new();
    for (agent, session) in held.chain(held_before) {
        let (Some(agent), Some(session)) = (agent, session) else {
            continue;
        };
        let Some(kind) = counted_as(agent) else {
            continue;
        };
        let continued = crate::acp_transcript::continuation_ancestors_in(
            transcripts_root,
            crate::acp::registry::registry_id_for(agent),
            session,
        );
        sessions.extend(continued.into_iter().map(|session| (kind, session)));
        sessions.insert((kind, session.clone()));
    }
    Ok(sessions)
}

/// The sessions `(agent_type, session id)` the moves of conversations name: a
/// part of a conversation codeg has, which an import never adds as one of its
/// own ([`ImportRules`], I3).
#[codeg_macros::boxed_async]
pub async fn sessions_of_moves(
    conn: &DatabaseConnection,
) -> Result<HashSet<(String, String)>, DbError> {
    Ok(ImportRules::load(conn).await?.moved)
}

/// Reconcile ONE already-imported conversation against a fresh parse of its
/// agent-side session file. Returns `true` when a row was written, so the
/// caller can count it and broadcast a sidebar upsert. Never inserts, never
/// moves the conversation between folders.
///
/// Two independent refreshes, because a re-scan can find either kind of drift
/// (or both) — a session titled after the fact, and a session the user kept
/// working on in the agent's own CLI:
///
/// * [`conversation_service::refresh_auto_title`] adopts a title that did not
///   exist at first import. A missing/empty parsed title leaves the existing
///   one intact rather than nulling it, a locked title is never clobbered, and
///   it deliberately does not bump `updated_at` (a title is metadata, not
///   activity).
/// * [`conversation_service::refresh_external_activity`] adopts the transcript's
///   own last-activity time into `updated_at` (plus the fresh `message_count`)
///   when it is strictly newer, so a conversation continued outside codeg sorts
///   and reads correctly in a recency-ordered sidebar.
///
/// Both are single conditional UPDATEs whose guards are re-evaluated by the
/// database at write time, so a concurrent manual rename or a live turn wins.
/// The `if` conditions here only mirror those guards in Rust to skip the
/// round-trip when nothing drifted — a converged conversation (the common case,
/// and every row on a re-scan) costs ZERO statements, which is what keeps a
/// whole-machine scan over thousands of imported sessions cheap.
async fn refresh_existing(
    conn: &DatabaseConnection,
    existing: &conversation::Model,
    summary: &ConversationSummary,
) -> Result<bool, DbError> {
    // Rows the sidebar never shows are left completely alone: a delegation
    // child is not a sidebar row (the upsert broadcast suppresses it too, which
    // would also desync the `updated` count), and a soft-deleted conversation
    // must stay deleted — a REFRESH never resurrects. (Restoring is a separate,
    // explicitly-requested step in `import_one`, which un-deletes the row and
    // updates this model before calling here, so the guard below sees a live
    // row and the restored conversation still gets its title/activity refresh.)
    if existing.parent_id.is_some() || existing.deleted_at.is_some() {
        return Ok(false);
    }

    let mut wrote = false;

    if !existing.title_locked {
        if let Some(title) = summary
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty() && existing.title.as_deref() != Some(*t))
        {
            wrote |= conversation_service::refresh_auto_title(conn, existing.id, title.to_string())
                .await?;
        }
    }

    if let Some(activity_at) = summary.ended_at.filter(|at| *at > existing.updated_at) {
        wrote |= conversation_service::refresh_external_activity(
            conn,
            existing.id,
            activity_at,
            summary.message_count,
        )
        .await?;
    }

    Ok(wrote)
}

/// Refresh every already-imported session in `items` in place — see
/// [`refresh_existing`]. Returns the ids actually written so the caller can
/// broadcast sidebar upserts.
///
/// Unlike [`import_one_with_pass`] this NEVER inserts: a session the user has not
/// imported yet stays untouched (and unimported) until they pick it. It rides
/// along with the import-picker scan, which already has to load `rows` — every
/// conversation carrying an `external_id` — to mark which sessions exist, so
/// the sync costs one index build plus one UPDATE per row that genuinely
/// drifted, with no per-session SELECT.
///
/// `rows` is matched, not `items`, so every row carrying an `external_id` is
/// visited directly rather than looked up per session: accounts sharing the
/// scanned store may each have a conversation of the same session. A row error
/// is logged and skipped: a best-effort refresh must never fail the scan it
/// rides along with.
#[codeg_macros::boxed_async]
pub async fn sync_imported_sessions(
    conn: &DatabaseConnection,
    rows: &[conversation::Model],
    items: &[(AgentType, ConversationSummary)],
) -> Vec<i32> {
    let parsed: std::collections::HashMap<(String, &str), &ConversationSummary> = items
        .iter()
        .map(|(at, s)| ((agent_type_db_str(at), s.id.as_str()), s))
        .collect();

    let rules = ImportRules::load_or_default(conn).await;
    let mut refreshed = Vec::new();
    for row in rows {
        if row.parent_id.is_some() || row.deleted_at.is_some() {
            continue;
        }
        // I1: a moved conversation's summary is in its own store, not the
        // scanned one.
        if !rules.may_refresh(row) {
            continue;
        }
        let Some(external_id) = row.external_id.as_deref() else {
            continue;
        };
        let Some(summary) = parsed.get(&(row.agent_type.clone(), external_id)) else {
            continue;
        };
        match refresh_existing(conn, row, summary).await {
            Ok(true) => refreshed.push(row.id),
            Ok(false) => {}
            Err(e) => tracing::error!(target: "codeg_lib::db::service::import_service", 
                "Failed to refresh imported session {} ({}): {}",
                external_id,
                row.agent_type,
                e
            ),
        }
    }
    refreshed
}

/// Insert a brand-new conversation, or — when it already exists — refresh it in
/// place from the freshly parsed session file (see [`refresh_existing`]). A
/// soft-deleted row is restored first when `deleted` says so (see
/// [`DeletedPolicy`]), and only then refreshed like any other existing row.
/// `counted_elsewhere` holds the Claude Code sessions other conversations
/// already count ([`sessions_counted_elsewhere`]).
#[cfg(test)]
async fn import_one(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: &AgentType,
    summary: &ConversationSummary,
    deleted: DeletedPolicy,
    counted_elsewhere: &HashSet<(AgentType, String)>,
) -> Result<ImportOutcome, DbError> {
    let rules = ImportRules::load(conn).await?;
    let empty_hidden = HashSet::new();
    import_one_with_pass(
        conn,
        folder_id,
        agent_type,
        summary,
        deleted,
        counted_elsewhere,
        &empty_hidden,
        ImportPass::ExplicitSelection,
        &rules,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn import_one_with_pass(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: &AgentType,
    summary: &ConversationSummary,
    deleted: DeletedPolicy,
    counted_elsewhere: &HashSet<(AgentType, String)>,
    hidden_branches: &HashSet<(String, String)>,
    pass: ImportPass<'_>,
    rules: &ImportRules,
) -> Result<ImportOutcome, DbError> {
    let at_str = agent_type_db_str(agent_type);

    let exists = conversation::Entity::find()
        .filter(conversation::Column::ExternalId.eq(&summary.id))
        .filter(conversation::Column::AgentType.eq(&at_str))
        .all(conn)
        .await?
        .into_iter()
        // Each account may hold the session: the scanned store's own
        // conversation comes before a copy in another one, a live one before a
        // deleted one.
        .min_by_key(|row| (!rules.may_refresh(row), row.deleted_at.is_some(), row.id));

    if exists.is_none() && hidden_branches.contains(&(at_str.clone(), summary.id.clone())) {
        return Ok(ImportOutcome::Skipped);
    }

    // A session another agent's live conversation already counts is not added
    // under this agent — neither as a new row nor by bringing back a deleted
    // one — or the same work would be counted twice. A live row of this agent
    // that holds the session already is refreshed below as before.
    if exists.as_ref().is_none_or(|row| row.deleted_at.is_some())
        && counted_elsewhere.contains(&(*agent_type, summary.id.clone()))
    {
        return Ok(ImportOutcome::Skipped);
    }

    if let Some(mut existing) = exists {
        // A delegation child is never a sidebar row, so it is left completely
        // alone whatever the policy — including no token-usage invalidation.
        if existing.parent_id.is_some() {
            return Ok(ImportOutcome::Skipped);
        }

        // Never race an in-progress live turn during background sync.
        if matches!(pass, ImportPass::BackgroundSync { .. })
            && existing.status == conversation::ConversationStatus::InProgress
        {
            return Ok(ImportOutcome::Skipped);
        }
        // I1: a conversation moved to an instance with another store reads
        // its summary there; this one is a stale copy. (I2: nothing here
        // writes an existing row's instance.)
        if !rules.may_refresh(&existing) {
            return Ok(ImportOutcome::Skipped);
        }

        // Deleted, and the caller did not ask to restore: leave it deleted and
        // untouched (mirrors the guard inside [`refresh_existing`], so it must
        // not pick up a token-usage invalidation either).
        let restoring = existing.deleted_at.is_some();
        if restoring && deleted == DeletedPolicy::Skip {
            return Ok(ImportOutcome::Skipped);
        }

        // Un-delete BEFORE refreshing: both refreshes are conditional UPDATEs
        // filtered on `deleted_at IS NULL`, so a title/activity refresh run
        // first would silently no-op and the restored row would come back
        // stale. A restore that loses the race (the row was un-deleted
        // concurrently) still falls through to the refresh below, and is
        // reported as `Updated`/`Skipped` rather than double-counted.
        let mut won_restore = false;
        if restoring {
            won_restore =
                conversation_service::restore_soft_deleted(conn, existing.id, folder_id).await?;
            // Bring the in-memory model in line with what the UPDATE just
            // wrote, so `refresh_existing`'s mirrored guards (which read this
            // model, not the DB) see a live row and let the title/activity
            // refresh through. `deleted_at` clears either way: losing the race
            // means somebody else un-deleted the row, so it is live regardless
            // — only the two columns THIS call would have written are
            // conditional on having won.
            existing.deleted_at = None;
            if won_restore {
                existing.folder_id = folder_id;
                existing.status = conversation::ConversationStatus::PendingReview;
                existing.turn_failed = false;
            }
        }

        let mut wrote = refresh_existing(conn, &existing, summary).await?;
        // When a parser reports no `ended_at`, `refresh_existing` cannot detect
        // new external turns via timestamp comparison; bump `message_count`
        // monotonically so background sync detects growth once and then
        // converges to zero writes on later scans.
        if !wrote
            && matches!(pass, ImportPass::BackgroundSync { .. })
            && summary.ended_at.is_none()
            && (summary.message_count as i32) > existing.message_count
        {
            use sea_orm::sea_query::Expr;
            let res = conversation::Entity::update_many()
                .col_expr(
                    conversation::Column::MessageCount,
                    Expr::value(summary.message_count as i32),
                )
                .filter(conversation::Column::Id.eq(existing.id))
                .filter(conversation::Column::DeletedAt.is_null())
                .filter(conversation::Column::ParentId.is_null())
                .filter(conversation::Column::MessageCount.lt(summary.message_count as i32))
                .exec(conn)
                .await?;
            wrote |= res.rows_affected > 0;
        }

        // Explicit picker re-imports always invalidate the token-usage stamp
        // because the user pointed directly at this session's file on disk.
        // Background syncs MUST NOT invalidate converged rows unconditionally,
        // or every 120s sweep writes one UPDATE per existing row across the
        // entire database.
        let should_invalidate_usage = match pass {
            ImportPass::ExplicitSelection => true,
            ImportPass::BackgroundSync { .. } => won_restore || wrote,
        };
        if should_invalidate_usage {
            use crate::db::service::token_usage_service;
            let invalidated = if won_restore || matches!(pass, ImportPass::ExplicitSelection) {
                token_usage_service::invalidate_imported_source(conn, existing.id).await
            } else {
                token_usage_service::mark_stale_for_reparse(conn, existing.id).await
            };
            if let Err(e) = invalidated {
                tracing::warn!(target: "codeg_lib::db::service::import_service",
                    conversation_id = existing.id,
                    error = %e,
                    "import: failed to invalidate the token-usage stamp"
                );
            }
            // The search reads it again too, for the same reason.
            if let Err(e) =
                crate::db::service::conversation_search_service::mark_stale(conn, Some(existing.id))
                    .await
            {
                tracing::warn!(target: "codeg_lib::db::service::import_service",
                    conversation_id = existing.id,
                    error = %e,
                    "import: the search keeps the conversation as it last read it"
                );
            }
        }
        // A restore subsumes whatever the refresh did: the row came back, which
        // is the outcome the user asked for and the one worth reporting.
        return Ok(if won_restore {
            ImportOutcome::Restored
        } else if wrote {
            ImportOutcome::Updated(existing.id)
        } else {
            ImportOutcome::Skipped
        });
    }

    if let ImportPass::BackgroundSync {
        active_live_sessions,
    } = pass
    {
        if summary.message_count == 0
            || summary.external_session_kind.is_some()
            || active_live_sessions.contains(&(*agent_type, summary.id.clone()))
        {
            return Ok(ImportOutcome::Skipped);
        }
    }
    // I3: a session a move names belongs to that conversation's history (a
    // fresh session's predecessor, an uncommitted move's session).
    if rules.skips_new(&at_str, &summary.id) {
        return Ok(ImportOutcome::Skipped);
    }

    let created_at = summary.started_at;
    let updated_at = summary.ended_at.unwrap_or(created_at);
    // I4: a source that reads the scanned store.
    let agent_instance = rules.owner_column(&at_str);
    let conv = conversation::ActiveModel {
        id: NotSet,
        folder_id: Set(folder_id),
        title: Set(summary.title.clone()),
        title_locked: Set(false),
        agent_type: Set(at_str),
        // Imported sessions land as `PendingReview` ("待审查"), not `Completed`:
        // they are surfaced for the user to review and stay visible even when
        // the sidebar's "show completed" filter is off (now its default).
        status: Set(conversation::ConversationStatus::PendingReview),
        // Imports scan regular folders' session files; chat scratch dirs and
        // loop runs are never import targets, so every imported row is regular.
        kind: Set(conversation::ConversationKind::Regular),
        model: Set(summary.model.clone()),
        git_branch: Set(summary.git_branch.clone()),
        external_id: Set(Some(summary.id.clone())),
        parent_id: Set(None),
        parent_tool_use_id: Set(None),
        delegation_call_id: Set(None),
        message_count: Set(summary.message_count as i32),
        created_at: Set(created_at),
        updated_at: Set(updated_at),
        deleted_at: Set(None),
        pinned_at: Set(None),
        origin_cwd: Set(None),
        assistant_id: Set(None),
        assistant_snapshot: Set(None),
        bot_uid: Set(None),
        source: Set(None),
        selector_state: Set(None),
        turn_ended_at: Set(None),
        read_through_at: Set(None),
        agent_instance: Set(agent_instance),
        instance_pinned: Set(false),
        cut_off_at: Set(None),
        background_work: Set(None),
        turn_failed: Set(false),
    };
    conv.insert(conn).await?;
    Ok(ImportOutcome::Imported)
}

/// One-time migration marker recorded in `app_metadata` once the Codex
/// activity-timestamp reconciliation has completed without error.
pub const CODEX_ACTIVITY_RECONCILE_KEY: &str = "fork.codex_activity_reconciled_v1";

/// Restore `updated_at` to each settled root Codex conversation's true
/// transcript activity time (`ended_at.unwrap_or(started_at)`) when the DB
/// row is more than 5 seconds ahead of disk history (inflated by passive tail
/// events like `thread_settings_applied` or read-time `bind_external_id`).
pub async fn reconcile_codex_inflated_timestamps_from_summaries(
    conn: &DatabaseConnection,
    summaries: &[ConversationSummary],
) -> Result<(u32, Vec<i32>), DbError> {
    use sea_orm::sea_query::Expr;

    let mut true_end_by_id: std::collections::HashMap<&str, chrono::DateTime<chrono::Utc>> =
        std::collections::HashMap::new();
    for summary in summaries {
        if summary.agent_type != AgentType::Codex || summary.parent_id.is_some() {
            continue;
        }
        let true_end = summary.ended_at.unwrap_or(summary.started_at);
        true_end_by_id
            .entry(summary.id.as_str())
            .and_modify(|existing| {
                if true_end > *existing {
                    *existing = true_end;
                }
            })
            .or_insert(true_end);
    }

    if true_end_by_id.is_empty() {
        return Ok((0, Vec::new()));
    }

    let rows = conversation::Entity::find()
        .filter(conversation::Column::AgentType.eq(agent_type_db_str(&AgentType::Codex)))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::Status.ne(conversation::ConversationStatus::InProgress))
        .filter(conversation::Column::ExternalId.is_not_null())
        .all(conn)
        .await?;

    let slack = chrono::Duration::seconds(5);
    let mut healed: u32 = 0;
    let mut touched_folder_ids: Vec<i32> = Vec::new();

    let rules = ImportRules::load(conn).await?;
    for row in rows {
        if !rules.may_refresh(&row) {
            continue;
        }
        let Some(external_id) = row.external_id.as_deref() else {
            continue;
        };
        let Some(&true_end) = true_end_by_id.get(external_id) else {
            continue;
        };
        if row.updated_at <= true_end + slack {
            continue;
        }
        if rules.skips_new(&row.agent_type, external_id) {
            continue;
        }
        let res = conversation::Entity::update_many()
            .col_expr(conversation::Column::UpdatedAt, Expr::value(true_end))
            .filter(conversation::Column::Id.eq(row.id))
            .filter(conversation_service::holds_session_on(
                external_id, &row.agent_type, row.agent_instance.as_deref(),
            ))
            .filter(conversation::Column::DeletedAt.is_null())
            .filter(conversation::Column::ParentId.is_null())
            .filter(conversation::Column::Status.ne(conversation::ConversationStatus::InProgress))
            .filter(conversation::Column::UpdatedAt.eq(row.updated_at))
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            healed = healed.saturating_add(1);
            if !touched_folder_ids.contains(&row.folder_id) {
                touched_folder_ids.push(row.folder_id);
            }
        }
    }

    Ok((healed, touched_folder_ids))
}

/// A readable but empty mount can pass the directory walk. Keep both startup
/// repairs retryable if there is existing Codex history but no root summary.
/// A fresh profile with no imported history can still converge immediately.
async fn codex_scan_can_finish(
    conn: &DatabaseConnection,
    summaries: &[ConversationSummary],
    scan_complete: bool,
) -> Result<bool, DbError> {
    if !scan_complete {
        return Ok(false);
    }
    if summaries
        .iter()
        .any(|summary| summary.agent_type == AgentType::Codex && summary.parent_id.is_none())
    {
        return Ok(true);
    }
    Ok(conversation::Entity::find()
        .filter(conversation::Column::AgentType.eq(agent_type_db_str(&AgentType::Codex)))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::ExternalId.is_not_null())
        .one(conn)
        .await?
        .is_none())
}

/// Run the Codex activity-timestamp reconciliation with an explicit
/// `scan_complete` flag. [`CODEX_ACTIVITY_RECONCILE_KEY`] is only recorded as
/// `"true"` when `scan_complete` is `true` so an unmounted/incomplete Codex
/// directory leaves reconciliation retryable on future startups while preserving
/// zero DB writes once marked complete.
pub async fn reconcile_codex_inflated_timestamps_with_scan(
    conn: &DatabaseConnection,
    summaries: &[ConversationSummary],
    scan_complete: bool,
) -> Result<Option<(u32, Vec<i32>)>, DbError> {
    if crate::db::service::app_metadata_service::get_value(conn, CODEX_ACTIVITY_RECONCILE_KEY)
        .await?
        .as_deref()
        == Some("true")
    {
        return Ok(None);
    }

    let result = reconcile_codex_inflated_timestamps_from_summaries(conn, summaries).await?;
    if codex_scan_can_finish(conn, summaries, scan_complete).await? {
        crate::db::service::app_metadata_service::upsert_value(
            conn,
            CODEX_ACTIVITY_RECONCILE_KEY,
            "true",
        )
        .await?;
    }

    Ok(Some(result))
}

/// Run the one-shot Codex activity-timestamp reconciliation unless
/// [`CODEX_ACTIVITY_RECONCILE_KEY`] is already marked `"true"` in `app_metadata`.
/// Returns `Ok(None)` when skipped because it already completed previously.
pub async fn reconcile_codex_inflated_timestamps_once(
    conn: &DatabaseConnection,
) -> Result<Option<(u32, Vec<i32>)>, DbError> {
    if crate::db::service::app_metadata_service::get_value(conn, CODEX_ACTIVITY_RECONCILE_KEY)
        .await?
        .as_deref()
        == Some("true")
    {
        return Ok(None);
    }

    let codex_env = agent_setting_service::load_agent_env(conn, AgentType::Codex).await;
    let (summaries, scan_complete) = tokio::task::spawn_blocking(move || {
        crate::parsers::codex::CodexParser::for_env(&codex_env)
            .list_conversations_with_completeness()
    })
    .await
    .map_err(|e| DbError::Io(std::io::Error::other(e.to_string())))?
    .map_err(|e| DbError::Io(std::io::Error::other(e.to_string())))?;

    reconcile_codex_inflated_timestamps_with_scan(conn, &summaries, scan_complete).await
}

/// One-time migration marker recorded in `app_metadata` once historical
/// Codex Companion (`codex-plugin-cc`) and headless `codex exec` root rows have
/// been soft-deleted.
pub const CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY: &str = "fork.codex_external_sessions_cleaned_v1";

/// Soft-delete already-imported root Codex rows matching a Companion or
/// `codex exec` rollout on disk. Preserves rows that are already deleted,
/// delegation children (`parent_id IS NOT NULL`), pinned rows
/// (`pinned_at IS NOT NULL`), and `InProgress` rows.
pub async fn reconcile_codex_external_sessions_from_summaries(
    conn: &DatabaseConnection,
    summaries: &[ConversationSummary],
) -> Result<(u32, Vec<i32>), DbError> {
    use sea_orm::sea_query::Expr;

    let external_ids: HashSet<&str> = summaries
        .iter()
        .filter(|s| {
            s.agent_type == AgentType::Codex
                && s.parent_id.is_none()
                && s.external_session_kind.is_some()
        })
        .map(|s| s.id.as_str())
        .collect();

    if external_ids.is_empty() {
        return Ok((0, Vec::new()));
    }

    let rows = conversation::Entity::find()
        .filter(conversation::Column::AgentType.eq(agent_type_db_str(&AgentType::Codex)))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::PinnedAt.is_null())
        .filter(conversation::Column::Status.ne(conversation::ConversationStatus::InProgress))
        .filter(conversation::Column::ExternalId.is_not_null())
        .all(conn)
        .await?;

    let now = chrono::Utc::now();
    let mut cleaned: u32 = 0;
    let mut touched_folder_ids: Vec<i32> = Vec::new();

    let rules = ImportRules::load(conn).await?;
    for row in rows {
        if !rules.may_refresh(&row) {
            continue;
        }
        let Some(external_id) = row.external_id.as_deref() else {
            continue;
        };
        if !external_ids.contains(external_id) {
            continue;
        }
        if rules.skips_new(&row.agent_type, external_id) {
            continue;
        }
        let res = conversation::Entity::update_many()
            .col_expr(conversation::Column::DeletedAt, Expr::value(Some(now)))
            .filter(conversation::Column::Id.eq(row.id))
            .filter(conversation_service::holds_session_on(
                external_id, &row.agent_type, row.agent_instance.as_deref(),
            ))
            .filter(conversation::Column::DeletedAt.is_null())
            .filter(conversation::Column::ParentId.is_null())
            .filter(conversation::Column::PinnedAt.is_null())
            .filter(conversation::Column::Status.ne(conversation::ConversationStatus::InProgress))
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            cleaned = cleaned.saturating_add(1);
            if !touched_folder_ids.contains(&row.folder_id) {
                touched_folder_ids.push(row.folder_id);
            }
        }
    }

    Ok((cleaned, touched_folder_ids))
}

/// Run the Codex Companion / `codex exec` cleanup with an explicit
/// `scan_complete` flag. [`CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY`] is only
/// recorded as `"true"` once `scan_complete` is `true` so an incomplete scan
/// stays retryable on future startups while preserving zero writes afterwards.
pub async fn reconcile_codex_external_sessions_with_scan(
    conn: &DatabaseConnection,
    summaries: &[ConversationSummary],
    scan_complete: bool,
) -> Result<Option<(u32, Vec<i32>)>, DbError> {
    if crate::db::service::app_metadata_service::get_value(conn, CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY)
        .await?
        .as_deref()
        == Some("true")
    {
        return Ok(None);
    }

    let result = reconcile_codex_external_sessions_from_summaries(conn, summaries).await?;
    if codex_scan_can_finish(conn, summaries, scan_complete).await? {
        crate::db::service::app_metadata_service::upsert_value(
            conn,
            CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY,
            "true",
        )
        .await?;
    }

    Ok(Some(result))
}

/// Run the one-shot Codex Companion / `codex exec` cleanup unless
/// [`CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY`] is already marked `"true"` in
/// `app_metadata`. Returns `Ok(None)` when already complete.
pub async fn reconcile_codex_external_sessions_once(
    conn: &DatabaseConnection,
) -> Result<Option<(u32, Vec<i32>)>, DbError> {
    if crate::db::service::app_metadata_service::get_value(conn, CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY)
        .await?
        .as_deref()
        == Some("true")
    {
        return Ok(None);
    }

    let codex_env = agent_setting_service::load_agent_env(conn, AgentType::Codex).await;
    let (summaries, scan_complete) = tokio::task::spawn_blocking(move || {
        crate::parsers::codex::CodexParser::for_env(&codex_env)
            .list_conversations_with_completeness()
    })
    .await
    .map_err(|e| DbError::Io(std::io::Error::other(e.to_string())))?
    .map_err(|e| DbError::Io(std::io::Error::other(e.to_string())))?;

    reconcile_codex_external_sessions_with_scan(conn, &summaries, scan_complete).await
}

// The source a session belongs to
// ---------------------------------------------------------------------------

/// What the scanner obeys now that a kind has several sources, some with a
/// history of their own, and conversations move between them. The scan reads
/// the history of each kind's own folder. Besides the kind's own settings,
/// the sources in that folder and the logins that share its history read it
/// too, followed through each other ([`history_group::in_folder_of`],
/// [`history_group::sharers_of`]). So:
///
/// - I1: an existing row is refreshed only when its source reads that
///   history. A conversation moved elsewhere has its summary there; the copy
///   here is stale.
/// - I2: an existing row's source never changes here: nothing writes it.
/// - I3: a session the move table names, held by no row, is never imported
///   (a fresh session's predecessor, the session of a move that didn't
///   commit).
/// - I4: a new row goes to the kind's own settings: a session no conversation
///   has was begun outside Codeg. Where those are turned off or not in the
///   list, it goes to the first source in the list that reads the history and
///   is turned on, so that it can go on. A Codex session keeps to the provider
///   it began with, which needn't be that source's: it gets none, and is
///   asked about when it goes on on another.
#[derive(Debug, Clone, Default)]
pub struct ImportRules {
    /// Per kind (the `conversation.agent_type` form). A kind without sources
    /// has only its own settings.
    scanned: HashMap<String, ScannedHistory>,
    /// `(agent_type, session id)` every move row names, on either side.
    moved: HashSet<(String, String)>,
}

/// The history the scan reads for a kind.
#[derive(Debug, Clone)]
struct ScannedHistory {
    /// The sources that read it, turned off and removed ones too: that doesn't
    /// move what they wrote.
    readers: Vec<AgentInstanceId>,
    /// `conversation.agent_instance` of a new row.
    owner: Option<String>,
}

impl ScannedHistory {
    fn of(kind: AgentType, sources: Vec<agent_instance::Model>) -> Self {
        let kept: Vec<agent_instance::Model> = sources
            .iter()
            .cloned()
            .map(|row| agent_instance::Model {
                removed_at: None,
                ..row
            })
            .collect();
        let mut readers = vec![AgentInstanceId::default_for(kind)];
        let mut at = 0;
        while at < readers.len() {
            let found: Vec<AgentInstanceId> = history_group::in_folder_of(&kept, &readers[at])
                .into_iter()
                .chain(history_group::sharers_of(&kept, &readers[at]))
                .collect();
            for id in found {
                if !readers.contains(&id) {
                    readers.push(id);
                }
            }
            at += 1;
        }

        // The list, as `agent_instance_service::list_rows` has it.
        let mut listed = sources;
        listed.retain(|row| row.removed_at.is_none() && row.enabled && !row.pending);
        listed.sort_by(|a, b| {
            (a.sort_order, a.created_at, &a.id).cmp(&(b.sort_order, b.created_at, &b.id))
        });
        let usable: Vec<AgentInstanceId> = listed
            .iter()
            .filter_map(|row| row.id.parse::<AgentInstanceId>().ok())
            .filter(|id| readers.contains(id))
            .collect();
        let by_own = kind == AgentType::Codex || usable.iter().any(AgentInstanceId::is_default);
        let owner = usable
            .first()
            .filter(|_| !by_own)
            .map(AgentInstanceId::to_string);
        Self { readers, owner }
    }
}

// The periodic scan needs only the two session identities. Do not load
// carried context, first messages, launch settings or store descriptions.
#[derive(sea_orm::FromQueryResult)]
struct MovedSessions {
    from_instance: String,
    from_external_id: Option<String>,
    to_instance: String,
    to_external_id: Option<String>,
}

impl ImportRules {
    /// The rules as the database says now: the sources, removed ones included,
    /// and every move row.
    pub async fn load(conn: &DatabaseConnection) -> Result<Self, DbError> {
        let sources = agent_instance::Entity::find().all(conn).await?;
        use conversation_instance_move::Column;
        let moves = conversation_instance_move::Entity::find()
            .select_only()
            .column(Column::FromInstance)
            .column(Column::FromExternalId)
            .column(Column::ToInstance)
            .column(Column::ToExternalId)
            .into_model::<MovedSessions>()
            .all(conn).await?;
        Ok(Self::from_rows(sources, &moves))
    }

    /// [`Self::load`] for a best-effort pass: unreadable rules are those of
    /// kinds without sources.
    pub async fn load_or_default(conn: &DatabaseConnection) -> Self {
        match Self::load(conn).await {
            Ok(rules) => rules,
            Err(e) => {
                tracing::warn!(target: "codeg_lib::db::service::import_service",
                    error = %e,
                    "import: the sources and the moves couldn't be read"
                );
                Self::default()
            }
        }
    }

    fn from_rows(
        sources: Vec<agent_instance::Model>,
        moves: &[MovedSessions],
    ) -> Self {
        let mut rules = Self::default();
        for row in moves {
            for (instance, session) in [
                (&row.from_instance, &row.from_external_id),
                (&row.to_instance, &row.to_external_id),
            ] {
                let (Ok(id), Some(session)) = (instance.parse::<AgentInstanceId>(), session)
                else {
                    continue;
                };
                rules
                    .moved
                    .insert((agent_type_db_str(&id.kind()), session.clone()));
            }
        }

        let mut by_kind: HashMap<AgentType, Vec<agent_instance::Model>> = HashMap::new();
        for row in sources {
            if let Some(kind) = AgentType::from_wire(&row.agent_type) {
                by_kind.entry(kind).or_default().push(row);
            }
        }
        for (kind, rows) in by_kind {
            rules
                .scanned
                .insert(agent_type_db_str(&kind), ScannedHistory::of(kind, rows));
        }
        rules
    }

    /// I1: whether `row`'s source reads the scanned history.
    pub(super) fn may_refresh(&self, row: &conversation::Model) -> bool {
        match stored_instance(&row.agent_type, row.agent_instance.as_deref()) {
            Some(id) if id.is_default() => true,
            Some(id) => self
                .scanned
                .get(&row.agent_type)
                .is_some_and(|history| history.readers.contains(&id)),
            // A kind this build doesn't know: as before.
            None => true,
        }
    }

    /// I3.
    fn skips_new(&self, agent_type: &str, session_id: &str) -> bool {
        self.moved
            .contains(&(agent_type.to_owned(), session_id.to_owned()))
    }

    /// I4: the new row's `agent_instance`; `None` is the kind's own settings.
    fn owner_column(&self, agent_type: &str) -> Option<String> {
        self.scanned.get(agent_type)?.owner.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use chrono::{DateTime, Duration, Utc};

    /// [`import_one`] under [`DeletedPolicy::Skip`] — the implicit-pass
    /// contract (whole-folder sweep, scan drive-by refresh). The restore tests
    /// call `import_one` directly with [`DeletedPolicy::Restore`].
    async fn import_one_skip(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent_type: &AgentType,
        summary: &ConversationSummary,
    ) -> Result<ImportOutcome, DbError> {
        import_one(
            conn,
            folder_id,
            agent_type,
            summary,
            DeletedPolicy::Skip,
            &HashSet::new(),
        )
        .await
    }

    fn summary(id: &str, title: Option<&str>) -> ConversationSummary {
        ConversationSummary {
            id: id.to_string(),
            agent_type: AgentType::ClaudeCode,
            folder_path: Some("/tmp/codeg-import".to_string()),
            folder_name: None,
            title: title.map(|t| t.to_string()),
            started_at: Utc::now(),
            ended_at: None,
            message_count: 3,
            model: None,
            git_branch: None,
            parent_id: None,
            parent_tool_use_id: None,
            delegation_call_id: None,
            external_session_kind: None,
        }
    }

    /// A parse of a session whose transcript ends at `ended_at` — what a
    /// re-scan sees after the user kept working on it in the agent's own CLI.
    fn timed_summary(
        id: &str,
        title: Option<&str>,
        ended_at: DateTime<Utc>,
        message_count: u32,
    ) -> ConversationSummary {
        ConversationSummary {
            started_at: ended_at - Duration::hours(1),
            ended_at: Some(ended_at),
            message_count,
            ..summary(id, title)
        }
    }

    async fn find_row(conn: &DatabaseConnection, ext: &str) -> conversation::Model {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq(ext))
            .one(conn)
            .await
            .expect("query")
            .expect("row exists")
    }

    /// Every conversation carrying an `external_id` — the row set the import
    /// scan loads and hands to [`sync_imported_sessions`].
    async fn external_rows(conn: &DatabaseConnection) -> Vec<conversation::Model> {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.is_not_null())
            .all(conn)
            .await
            .expect("query")
    }

    async fn find_id(conn: &DatabaseConnection, ext: &str) -> i32 {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq(ext))
            .one(conn)
            .await
            .expect("query")
            .expect("row exists")
            .id
    }

    #[tokio::test]
    async fn reimport_refreshes_a_changed_title() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import").await;
        let at = AgentType::ClaudeCode;

        let first = import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("first prompt")))
            .await
            .expect("import");
        assert_eq!(first, ImportOutcome::Imported);

        let id = find_id(&db.conn, "ext-1").await;
        // The agent generated an AI title only after the first import; a
        // re-import must adopt it.
        let again = import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("AI Summary")))
            .await
            .expect("re-import");
        assert_eq!(again, ImportOutcome::Updated(id));

        let got = conversation_service::get_by_id(&db.conn, id)
            .await
            .expect("get");
        assert_eq!(got.title.as_deref(), Some("AI Summary"));
        assert!(!got.title_locked, "auto refresh must not lock the title");
    }

    #[tokio::test]
    async fn reimport_marks_the_conversation_for_a_token_usage_re_parse() {
        // A re-import is the one moment we learn a transcript may have grown in
        // the agent's own CLI. Nothing else here bumps `updated_at` (by
        // design), so without this the dashboard would keep reporting the
        // conversation as already counted and silently under-report it.
        use crate::db::service::token_usage_service::{
            self as usage, replace_conversation_facts, UsageFact,
        };

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-usage").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("ext-usage", Some("t")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-usage").await;
        let updated_at = conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .updated_at;

        replace_conversation_facts(
            &db.conn,
            id,
            updated_at,
            &[UsageFact {
                turn_key: "t1".into(),
                occurred_at: Utc::now(),
                agent_type: None,
                model: None,
                input_tokens: 100,
                output_tokens: 10,
                cache_creation_tokens: 0,
                cache_read_tokens: 0,
                duration_ms: 0,
            }],
        )
        .await
        .expect("record usage");
        assert!(!usage::list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());

        // Same title, so the title-refresh path reports `Skipped` — the mark
        // must land regardless of whether the title moved.
        let again = import_one_skip(&db.conn, folder, &at, &summary("ext-usage", Some("t")))
            .await
            .expect("re-import");
        assert_eq!(again, ImportOutcome::Skipped);

        let candidate = usage::list_sync_candidates(&db.conn).await.expect("c")[0].clone();
        assert!(candidate.is_stale());
        // The stamp row itself survives, so a transcript that turns out to be
        // unreachable on the re-parse can't erase the facts we already have.
        assert_eq!(candidate.synced_turn_count, Some(1));
    }

    #[tokio::test]
    async fn import_inserts_a_pending_review_conversation() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-status").await;
        let at = AgentType::ClaudeCode;

        assert_eq!(
            import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("first prompt")))
                .await
                .expect("import"),
            ImportOutcome::Imported
        );

        let id = find_id(&db.conn, "ext-1").await;
        let got = conversation_service::get_by_id(&db.conn, id)
            .await
            .expect("get");
        // Imported rows are surfaced for review, not marked done — so they stay
        // visible even when the sidebar hides completed conversations.
        // `DbConversationSummary.status` is the serde-serialized string
        // (`rename_all = "snake_case"`), not the enum.
        assert_eq!(got.status, "pending_review");
    }

    #[tokio::test]
    async fn reimport_skips_an_unchanged_title() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-same").await;
        let at = AgentType::ClaudeCode;
        let s = summary("ext-1", Some("same title"));

        assert_eq!(
            import_one_skip(&db.conn, folder, &at, &s).await.expect("import"),
            ImportOutcome::Imported
        );
        assert_eq!(
            import_one_skip(&db.conn, folder, &at, &s)
                .await
                .expect("re-import"),
            ImportOutcome::Skipped
        );
    }

    #[tokio::test]
    async fn reimport_never_clobbers_a_manual_rename() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-lock").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("first prompt")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::update_title(&db.conn, id, "User Pick".into())
            .await
            .expect("rename");

        let outcome = import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("AI Summary")))
            .await
            .expect("re-import");
        assert_eq!(
            outcome,
            ImportOutcome::Skipped,
            "a locked title must not be touched by import"
        );

        let got = conversation_service::get_by_id(&db.conn, id)
            .await
            .expect("get");
        assert_eq!(got.title.as_deref(), Some("User Pick"));
    }

    #[tokio::test]
    async fn reimport_with_no_title_keeps_the_existing_one() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-empty").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("kept title")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-1").await;

        // A parse that yields no title (or only whitespace) must not null the
        // existing title.
        assert_eq!(
            import_one_skip(&db.conn, folder, &at, &summary("ext-1", None))
                .await
                .expect("none"),
            ImportOutcome::Skipped
        );
        assert_eq!(
            import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("   ")))
                .await
                .expect("blank"),
            ImportOutcome::Skipped
        );
        let got = conversation_service::get_by_id(&db.conn, id)
            .await
            .expect("get");
        assert_eq!(got.title.as_deref(), Some("kept title"));
    }

    #[tokio::test]
    async fn reimport_skips_a_soft_deleted_conversation() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-deleted").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("original")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::soft_delete(&db.conn, id)
            .await
            .expect("soft delete");

        // A re-import must neither resurrect nor rewrite a deleted conversation.
        let outcome = import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("AI Summary")))
            .await
            .expect("re-import");
        assert_eq!(outcome, ImportOutcome::Skipped);

        let row = conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row still present");
        assert_eq!(row.title.as_deref(), Some("original"), "title untouched");
        assert!(row.deleted_at.is_some(), "must stay soft-deleted");
    }

    #[tokio::test]
    async fn restore_brings_a_soft_deleted_conversation_back_in_place() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-restore").await;
        let at = AgentType::ClaudeCode;

        let first_end = Utc::now() - Duration::hours(5);
        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("original"), first_end, 2),
        )
        .await
        .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::soft_delete(&db.conn, id)
            .await
            .expect("soft delete");

        // The user checked this deleted session in the picker. It comes back as
        // the SAME row (id and all — nothing was ever physically deleted), and
        // picks up the drift the transcript accumulated while it was gone.
        let later = first_end + Duration::hours(2);
        let outcome = import_one(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("AI Summary"), later, 9),
            DeletedPolicy::Restore,
            &HashSet::new(),
        )
        .await
        .expect("restore");
        assert_eq!(outcome, ImportOutcome::Restored);

        let rows = conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq("ext-1"))
            .all(&db.conn)
            .await
            .expect("query");
        assert_eq!(rows.len(), 1, "restored in place, never re-inserted");
        assert_eq!(rows[0].id, id, "same row: history, tabs and children hold");
        assert!(rows[0].deleted_at.is_none(), "back from the dead");
        assert_eq!(
            rows[0].status,
            conversation::ConversationStatus::PendingReview,
            "restored rows survive the sidebar's default completed filter"
        );
        assert_eq!(
            rows[0].title.as_deref(),
            Some("AI Summary"),
            "the refresh runs AFTER the un-delete, not against a deleted row"
        );
        assert_eq!(rows[0].updated_at, later, "adopts the newer activity");
        assert_eq!(rows[0].message_count, 9);
    }

    #[tokio::test]
    async fn restore_is_idempotent_and_leaves_a_live_row_alone() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-restore-twice").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("ext-1", Some("kept")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::soft_delete(&db.conn, id)
            .await
            .expect("soft delete");

        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &at,
                &summary("ext-1", Some("kept")),
                DeletedPolicy::Restore,
                &HashSet::new()
            )
            .await
            .expect("restore"),
            ImportOutcome::Restored
        );
        // A second pass has nothing left to restore: the row is live, so it is
        // an ordinary already-imported row and must not be counted again.
        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &at,
                &summary("ext-1", Some("kept")),
                DeletedPolicy::Restore,
                &HashSet::new()
            )
            .await
            .expect("re-run"),
            ImportOutcome::Skipped
        );
    }

    #[tokio::test]
    async fn restore_lands_the_conversation_in_the_import_target_folder() {
        let db = fresh_in_memory_db().await;
        let old_folder = seed_folder(&db, "/tmp/codeg-restore-old").await;
        let target = seed_folder(&db, "/tmp/codeg-restore-target").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, old_folder, &at, &summary("ext-1", Some("t")))
            .await
            .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::soft_delete(&db.conn, id)
            .await
            .expect("soft delete");

        import_one(
            &db.conn,
            target,
            &at,
            &summary("ext-1", Some("t")),
            DeletedPolicy::Restore,
            &HashSet::new(),
        )
        .await
        .expect("restore");

        // The picker's group folder is the one `add_folder` just made live AND
        // open; the row's own folder may have been removed or closed since,
        // and a conversation restored into an invisible folder reads as a
        // restore that did not work.
        assert_eq!(find_row(&db.conn, "ext-1").await.folder_id, target);
    }

    #[tokio::test]
    async fn restore_never_touches_a_delegation_child() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-restore-child").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(&db.conn, folder, &at, &summary("parent-ext", Some("p")))
            .await
            .expect("import parent");
        let parent_id = find_id(&db.conn, "parent-ext").await;

        let now = Utc::now();
        conversation::ActiveModel {
            id: NotSet,
            folder_id: Set(folder),
            title: Set(Some("child".to_string())),
            title_locked: Set(false),
            agent_type: Set(agent_type_db_str(&at)),
            status: Set(conversation::ConversationStatus::Completed),
            kind: Set(conversation::ConversationKind::Delegate),
            model: Set(None),
            git_branch: Set(None),
            external_id: Set(Some("child-ext".to_string())),
            parent_id: Set(Some(parent_id)),
            parent_tool_use_id: Set(None),
            delegation_call_id: Set(None),
            message_count: Set(1),
            created_at: Set(now),
            updated_at: Set(now),
            deleted_at: Set(Some(now)),
            pinned_at: Set(None),
            origin_cwd: Set(None),
            assistant_id: Set(None),
            assistant_snapshot: Set(None),
            bot_uid: Set(None),
            source: Set(None),
            selector_state: Set(None),
            turn_ended_at: Set(None),
            read_through_at: Set(None),
            agent_instance: Set(None),
            instance_pinned: Set(false),
            cut_off_at: Set(None),
            background_work: Set(None),
            turn_failed: Set(false),
        }
        .insert(&db.conn)
        .await
        .expect("insert deleted child");

        // A delegation child is not a sidebar row, so "restore" has no meaning
        // for it — it would surface a sub-session as a root conversation.
        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &at,
                &summary("child-ext", Some("x")),
                DeletedPolicy::Restore,
                &HashSet::new()
            )
            .await
            .expect("restore child"),
            ImportOutcome::Skipped
        );
        let child = find_row(&db.conn, "child-ext").await;
        assert!(child.deleted_at.is_some(), "child stays deleted");
        assert_eq!(child.title.as_deref(), Some("child"), "child untouched");
    }

    #[tokio::test]
    async fn reimport_adopts_newer_transcript_activity() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-activity").await;
        let at = AgentType::ClaudeCode;

        let first_end = Utc::now() - Duration::hours(3);
        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("kept"), first_end, 2),
        )
        .await
        .expect("import");
        let created_at = find_row(&db.conn, "ext-1").await.created_at;
        let id = find_id(&db.conn, "ext-1").await;

        // The user resumed the session in the agent's own CLI and sent more
        // messages; a re-scan must move it to the front of a recency-sorted
        // sidebar and show the transcript's time, not the scan's.
        let later = first_end + Duration::hours(1);
        assert_eq!(
            import_one_skip(
                &db.conn,
                folder,
                &at,
                &timed_summary("ext-1", Some("kept"), later, 5)
            )
            .await
            .expect("re-import"),
            ImportOutcome::Updated(id)
        );

        let row = find_row(&db.conn, "ext-1").await;
        assert_eq!(row.updated_at, later, "updated_at follows the transcript");
        assert_eq!(row.message_count, 5);
        assert_eq!(
            row.created_at, created_at,
            "created_at is the original session start and must not move"
        );
        assert_eq!(row.title.as_deref(), Some("kept"));
    }

    #[tokio::test]
    async fn reimport_never_moves_updated_at_backwards() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-monotonic").await;
        let at = AgentType::ClaudeCode;

        let end = Utc::now() - Duration::hours(1);
        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("kept"), end, 4),
        )
        .await
        .expect("import");

        // Re-scanning the same transcript, or one that somehow parses older
        // (clock skew, a truncated tail), must change nothing at all.
        for (ended_at, label) in [(end, "identical"), (end - Duration::hours(2), "older")] {
            assert_eq!(
                import_one_skip(
                    &db.conn,
                    folder,
                    &at,
                    &timed_summary("ext-1", Some("kept"), ended_at, 99)
                )
                .await
                .expect("re-import"),
                ImportOutcome::Skipped,
                "{label} activity must be a no-op"
            );
        }

        let row = find_row(&db.conn, "ext-1").await;
        assert_eq!(row.updated_at, end);
        assert_eq!(row.message_count, 4);
    }

    #[tokio::test]
    async fn activity_refresh_preserves_pin_status_and_locked_title() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-preserve").await;
        let at = AgentType::ClaudeCode;

        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("first prompt"), Utc::now(), 2),
        )
        .await
        .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::update_title(&db.conn, id, "User Pick".into())
            .await
            .expect("rename");
        conversation_service::update_pin(&db.conn, id, true)
            .await
            .expect("pin");
        conversation_service::update_status(
            &db.conn,
            id,
            conversation::ConversationStatus::Completed,
        )
        .await
        .expect("status");

        let later = Utc::now() + Duration::hours(1);
        assert_eq!(
            import_one_skip(
                &db.conn,
                folder,
                &at,
                &timed_summary("ext-1", Some("AI Summary"), later, 6)
            )
            .await
            .expect("re-import"),
            ImportOutcome::Updated(id),
            "activity alone is enough to report an update"
        );

        let row = find_row(&db.conn, "ext-1").await;
        assert_eq!(row.updated_at, later);
        assert_eq!(row.message_count, 6);
        assert_eq!(row.title.as_deref(), Some("User Pick"), "rename survives");
        assert!(row.title_locked);
        assert!(row.pinned_at.is_some(), "pin survives");
        assert_eq!(
            row.status,
            conversation::ConversationStatus::Completed,
            "codeg's own status survives"
        );
    }

    #[tokio::test]
    async fn sync_imported_sessions_refreshes_in_place_and_never_inserts() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-sync-scan").await;
        let at = AgentType::ClaudeCode;

        let end = Utc::now() - Duration::hours(2);
        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-live", Some("first prompt"), end, 2),
        )
        .await
        .expect("import");
        let live_id = find_id(&db.conn, "ext-live").await;

        // What a re-scan sees: the imported session grew AND got a title, plus
        // a session the user has never imported.
        let later = end + Duration::hours(1);
        let items = vec![
            (at, timed_summary("ext-live", Some("AI Summary"), later, 5)),
            (at, timed_summary("ext-never", Some("untouched"), later, 3)),
        ];
        let rows = external_rows(&db.conn).await;
        assert_eq!(
            sync_imported_sessions(&db.conn, &rows, &items).await,
            vec![live_id]
        );

        let row = find_row(&db.conn, "ext-live").await;
        assert_eq!(row.updated_at, later);
        assert_eq!(row.message_count, 5);
        assert_eq!(row.title.as_deref(), Some("AI Summary"));

        assert!(
            conversation::Entity::find()
                .filter(conversation::Column::ExternalId.eq("ext-never"))
                .one(&db.conn)
                .await
                .expect("query")
                .is_none(),
            "a session the user never imported must stay unimported"
        );

        // Idempotent: a second scan over the same transcripts writes nothing.
        let rows = external_rows(&db.conn).await;
        assert!(sync_imported_sessions(&db.conn, &rows, &items)
            .await
            .is_empty());
    }

    #[tokio::test]
    async fn sync_imported_sessions_skips_deleted_rows() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-sync-deleted").await;
        let at = AgentType::ClaudeCode;

        let end = Utc::now() - Duration::hours(2);
        import_one_skip(
            &db.conn,
            folder,
            &at,
            &timed_summary("ext-1", Some("original"), end, 2),
        )
        .await
        .expect("import");
        let id = find_id(&db.conn, "ext-1").await;
        conversation_service::soft_delete(&db.conn, id)
            .await
            .expect("soft delete");

        let items = vec![(
            at,
            timed_summary("ext-1", Some("AI Summary"), end + Duration::hours(1), 9),
        )];
        let rows = external_rows(&db.conn).await;
        assert!(
            sync_imported_sessions(&db.conn, &rows, &items)
                .await
                .is_empty(),
            "a deleted conversation must never be half-resurrected by a scan"
        );

        let row = find_row(&db.conn, "ext-1").await;
        assert_eq!(row.updated_at, end, "activity untouched");
        assert_eq!(row.message_count, 2);
        assert_eq!(row.title.as_deref(), Some("original"));
        assert!(row.deleted_at.is_some());
    }

    #[tokio::test]
    async fn reimport_skips_a_delegation_child() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import-child").await;
        let at = AgentType::ClaudeCode;
        let at_str = serde_json::to_value(at)
            .expect("ser")
            .as_str()
            .expect("str")
            .to_string();

        // A root conversation to parent the child.
        import_one_skip(&db.conn, folder, &at, &summary("parent-ext", Some("parent")))
            .await
            .expect("import parent");
        let parent_id = find_id(&db.conn, "parent-ext").await;

        // A delegation child carrying its own external_id, as a parser would
        // surface that child's session file on disk.
        let now = Utc::now();
        conversation::ActiveModel {
            id: NotSet,
            folder_id: Set(folder),
            title: Set(Some("child original".to_string())),
            title_locked: Set(false),
            agent_type: Set(at_str),
            status: Set(conversation::ConversationStatus::Completed),
            kind: Set(conversation::ConversationKind::Delegate),
            model: Set(None),
            git_branch: Set(None),
            external_id: Set(Some("child-ext".to_string())),
            parent_id: Set(Some(parent_id)),
            parent_tool_use_id: Set(None),
            delegation_call_id: Set(None),
            message_count: Set(1),
            created_at: Set(now),
            updated_at: Set(now),
            deleted_at: Set(None),
            pinned_at: Set(None),
            origin_cwd: Set(None),
            assistant_id: Set(None),
            assistant_snapshot: Set(None),
            bot_uid: Set(None),
            source: Set(None),
            selector_state: Set(None),
            turn_ended_at: Set(None),
            read_through_at: Set(None),
            agent_instance: Set(None),
            instance_pinned: Set(false),
            cut_off_at: Set(None),
            background_work: Set(None),
            turn_failed: Set(false),
        }
        .insert(&db.conn)
        .await
        .expect("insert child");

        let outcome = import_one_skip(&db.conn, folder, &at, &summary("child-ext", Some("AI Summary")))
            .await
            .expect("re-import child");
        assert_eq!(
            outcome,
            ImportOutcome::Skipped,
            "a delegation child is never a sidebar row"
        );

        let child_id = find_id(&db.conn, "child-ext").await;
        let row = conversation::Entity::find_by_id(child_id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("child present");
        assert_eq!(
            row.title.as_deref(),
            Some("child original"),
            "child title untouched"
        );
    }

    /// A custom agent on `package`, saved the way the add form saves one.
    fn custom_def(id: &str, package: &str) -> crate::acp::custom_registry::CustomAgentDef {
        use crate::acp::custom_registry::{
            CustomAgentDef, CustomAgentSpec, CustomDistributionKind, NpxSpec,
        };
        CustomAgentDef {
            registry_id: id.into(),
            name: id.into(),
            description: String::new(),
            version: String::new(),
            distribution_kind: CustomDistributionKind::Npx,
            spec: CustomAgentSpec {
                npx: Some(NpxSpec {
                    package: package.into(),
                    ..Default::default()
                }),
                ..Default::default()
            },
            icon_url: None,
            skills_shared_store: false,
            skills_dir: None,
            source: Default::default(),
            version_probe: None,
            supports_mcp: true,
            client_capabilities: Default::default(),
        }
    }

    /// A conversation of `agent` bound to the session `external_id`.
    async fn bound_row(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent: AgentType,
        external_id: &str,
    ) -> i32 {
        let row = conversation_service::create(conn, folder_id, agent, None, None)
            .await
            .expect("create");
        conversation_service::bind_external_id(conn, row.id, external_id, &[])
            .await
            .expect("bind");
        row.id
    }

    async fn claude_rows(conn: &DatabaseConnection, ext: &str) -> Vec<conversation::Model> {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq(ext))
            .filter(conversation::Column::AgentType.eq("claude_code"))
            .all(conn)
            .await
            .expect("query")
    }

    /// A custom agent on the official Claude adapter runs Claude Code itself,
    /// so with a shared config directory each of its sessions is also listed
    /// as a Claude Code session under the same id — one whose usage the custom
    /// agent's conversation already counts.
    #[tokio::test]
    // `hydrate` replaces a process-global map; the lock is held throughout.
    #[allow(clippy::await_holding_lock)]
    async fn a_claude_session_a_custom_agent_counts_is_not_imported_again() {
        use crate::acp::custom_registry::{hydrate, hydrate_test_guard};
        let _guard = hydrate_test_guard();
        hydrate(&[
            custom_def(
                "import-claude-adapter",
                "@agentclientprotocol/claude-agent-acp@0.97.0",
            ),
            custom_def(
                "import-other-adapter",
                "@zed-industries/claude-code-acp@0.16.0",
            ),
        ]);
        let official = AgentType::custom("import-claude-adapter").unwrap();
        let other = AgentType::custom("import-other-adapter").unwrap();
        let transcripts = tempfile::tempdir().expect("transcripts root");
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import").await;
        let at = AgentType::ClaudeCode;
        let import = |ext: &'static str, deleted: DeletedPolicy| {
            let (conn, root) = (db.conn.clone(), transcripts.path().to_path_buf());
            async move {
                let counted = sessions_counted_elsewhere(&conn, &root)
                    .await
                    .expect("counted sessions");
                import_one(
                    &conn,
                    folder,
                    &at,
                    &summary(ext, Some("native")),
                    deleted,
                    &counted,
                )
                .await
                .expect("import")
            }
        };

        bound_row(&db.conn, folder, official, "counted").await;
        assert_eq!(
            import("counted", DeletedPolicy::Restore).await,
            ImportOutcome::Skipped
        );
        assert!(claude_rows(&db.conn, "counted").await.is_empty());
        // Only a Claude Code session is that agent's.
        let counted = sessions_counted_elsewhere(&db.conn, transcripts.path())
            .await
            .expect("counted sessions");
        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &AgentType::Codex,
                &summary("counted", None),
                DeletedPolicy::Skip,
                &counted,
            )
            .await
            .expect("import"),
            ImportOutcome::Imported
        );

        // The adapter could not load `carried-from` again, so the conversation
        // went on in `carried-on`; its transcript still counts the first one.
        bound_row(&db.conn, folder, official, "carried-on").await;
        let header = crate::acp_transcript::TranscriptHeader::new(
            &official.as_wire(),
            "carried-on",
            "/tmp/codeg-import",
            0,
        )
        .continuing("carried-from");
        crate::acp_transcript::record_header_in(
            transcripts.path(),
            crate::acp::registry::registry_id_for(official),
            &header,
        )
        .await
        .expect("record header");
        assert_eq!(
            import("carried-from", DeletedPolicy::Skip).await,
            ImportOutcome::Skipped
        );

        // A conversation moved to another agent still counts the session it
        // had on the adapter, and the one that session continued.
        let moved = bound_row(&db.conn, folder, AgentType::Codex, "moved-on").await;
        let header = crate::acp_transcript::TranscriptHeader::new(
            &official.as_wire(),
            "moved-from",
            "/tmp/codeg-import",
            0,
        )
        .continuing("moved-from-before");
        crate::acp_transcript::record_header_in(
            transcripts.path(),
            crate::acp::registry::registry_id_for(official),
            &header,
        )
        .await
        .expect("record header");
        conversation_instance_move::ActiveModel {
            conversation_id: Set(moved),
            seq: Set(1),
            from_instance: Set(official.as_wire().into_owned()),
            to_instance: Set("codex".to_owned()),
            from_external_id: Set(Some("moved-from".to_owned())),
            method: Set("fresh_with_handoff".to_owned()),
            reason: Set("manual".to_owned()),
            actor: Set("interactive".to_owned()),
            status: Set(conversation_instance_move::MoveStatus::Committed),
            created_at: Set(Utc::now()),
            ..Default::default()
        }
        .insert(&db.conn)
        .await
        .expect("move");
        for session in ["moved-from", "moved-from-before"] {
            assert_eq!(
                import(session, DeletedPolicy::Restore).await,
                ImportOutcome::Skipped,
                "{session}"
            );
        }

        // codeg records no usage for this adapter: the native session is the
        // only place its usage is counted, so it imports as before.
        bound_row(&db.conn, folder, other, "uncounted").await;
        assert_eq!(
            import("uncounted", DeletedPolicy::Skip).await,
            ImportOutcome::Imported
        );

        // A deleted conversation counts nothing.
        let deleted = bound_row(&db.conn, folder, official, "deleted-holder").await;
        conversation_service::soft_delete(&db.conn, deleted)
            .await
            .expect("soft delete");
        assert_eq!(
            import("deleted-holder", DeletedPolicy::Skip).await,
            ImportOutcome::Imported
        );

        // Nor is a deleted Claude Code copy brought back beside a live holder…
        bound_row(&db.conn, folder, official, "deleted-copy").await;
        let copy = bound_row(&db.conn, folder, at, "deleted-copy").await;
        conversation_service::soft_delete(&db.conn, copy)
            .await
            .expect("soft delete");
        assert_eq!(
            import("deleted-copy", DeletedPolicy::Restore).await,
            ImportOutcome::Skipped
        );
        assert!(claude_rows(&db.conn, "deleted-copy").await[0]
            .deleted_at
            .is_some());

        // …while a live one imported before is refreshed as it always was.
        bound_row(&db.conn, folder, official, "live-copy").await;
        let copy = bound_row(&db.conn, folder, at, "live-copy").await;
        assert_eq!(
            import("live-copy", DeletedPolicy::Skip).await,
            ImportOutcome::Updated(copy)
        );

        // Told from the registration: with the agent removed, it imports.
        hydrate(&[]);
        assert_eq!(
            import("counted", DeletedPolicy::Skip).await,
            ImportOutcome::Imported
        );
    }

    #[tokio::test]
    async fn reconcile_codex_inflated_timestamps_heals_settled_root_rows_only() {
        use sea_orm::sea_query::Expr;

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-reconcile").await;
        let other_folder = seed_folder(&db, "/tmp/codeg-codex-reconcile-other").await;

        let now = Utc::now();
        let old_end = now - Duration::days(30);
        let within_slack_end = now - Duration::seconds(3);

        let codex_sum = |id: &str, ended_at: DateTime<Utc>| ConversationSummary {
            agent_type: AgentType::Codex,
            ..timed_summary(id, Some(id), ended_at, 5)
        };
        let insert_row = |fid: i32,
                          at: AgentType,
                          ext: &str,
                          status: conversation::ConversationStatus,
                          kind: conversation::ConversationKind,
                          parent_id: Option<i32>,
                          updated_at: DateTime<Utc>,
                          deleted_at: Option<DateTime<Utc>>| {
            let conn = db.conn.clone();
            let ext = ext.to_string();
            async move {
                conversation::ActiveModel {
                    id: NotSet,
                    folder_id: Set(fid),
                    title: Set(Some(ext.clone())),
                    title_locked: Set(false),
                    agent_type: Set(agent_type_db_str(&at)),
                    status: Set(status),
                    kind: Set(kind),
                    model: Set(None),
                    git_branch: Set(None),
                    external_id: Set(Some(ext)),
                    parent_id: Set(parent_id),
                    parent_tool_use_id: Set(None),
                    delegation_call_id: Set(None),
                    message_count: Set(5),
                    created_at: Set(old_end - Duration::hours(1)),
                    updated_at: Set(updated_at),
                    deleted_at: Set(deleted_at),
                    pinned_at: Set(None),
                    origin_cwd: Set(None),
                    assistant_id: Set(None),
                    assistant_snapshot: Set(None),
                    bot_uid: Set(None),
                    source: Set(None),
                    selector_state: Set(None),
                    turn_ended_at: Set(None),
                    read_through_at: Set(None),
                    ..Default::default()
                }
                .insert(&conn)
                .await
                .expect("insert row")
            }
        };

        let inflated = insert_row(
            folder,
            AgentType::Codex,
            "codex-inflated",
            conversation::ConversationStatus::PendingReview,
            conversation::ConversationKind::Regular,
            None,
            now,
            None,
        )
        .await;
        let slack_row = insert_row(
            other_folder,
            AgentType::Codex,
            "codex-slack",
            conversation::ConversationStatus::PendingReview,
            conversation::ConversationKind::Regular,
            None,
            now,
            None,
        )
        .await;
        let in_progress = insert_row(
            other_folder,
            AgentType::Codex,
            "codex-running",
            conversation::ConversationStatus::InProgress,
            conversation::ConversationKind::Regular,
            None,
            now,
            None,
        )
        .await;
        let deleted = insert_row(
            other_folder,
            AgentType::Codex,
            "codex-deleted",
            conversation::ConversationStatus::PendingReview,
            conversation::ConversationKind::Regular,
            None,
            now,
            Some(now),
        )
        .await;
        let child = insert_row(
            other_folder,
            AgentType::Codex,
            "codex-child",
            conversation::ConversationStatus::Completed,
            conversation::ConversationKind::Delegate,
            Some(inflated.id),
            now,
            None,
        )
        .await;
        let claude = insert_row(
            other_folder,
            AgentType::ClaudeCode,
            "claude-inflated",
            conversation::ConversationStatus::PendingReview,
            conversation::ConversationKind::Regular,
            None,
            now,
            None,
        )
        .await;

        let summaries = vec![
            codex_sum("codex-inflated", old_end),
            codex_sum("codex-slack", within_slack_end),
            codex_sum("codex-running", old_end),
            codex_sum("codex-deleted", old_end),
            codex_sum("codex-child", old_end),
            timed_summary("claude-inflated", Some("claude-inflated"), old_end, 5),
        ];

        // Force exact timestamps to rule out default-value ambiguity.
        conversation::Entity::update_many()
            .col_expr(conversation::Column::UpdatedAt, Expr::value(now))
            .filter(conversation::Column::Id.is_in([
                inflated.id,
                slack_row.id,
                in_progress.id,
                deleted.id,
                child.id,
                claude.id,
            ]))
            .exec(&db.conn)
            .await
            .expect("set updated_at");

        let (healed, folders) = reconcile_codex_inflated_timestamps_from_summaries(&db.conn, &summaries)
            .await
            .expect("reconcile");
        assert_eq!(healed, 1);
        assert_eq!(folders, vec![folder]);

        assert_eq!(find_row(&db.conn, "codex-inflated").await.updated_at, old_end);
        assert_eq!(find_row(&db.conn, "codex-slack").await.updated_at, now);
        assert_eq!(find_row(&db.conn, "codex-running").await.updated_at, now);
        assert_eq!(find_row(&db.conn, "codex-deleted").await.updated_at, now);
        assert_eq!(find_row(&db.conn, "codex-child").await.updated_at, now);
        assert_eq!(find_row(&db.conn, "claude-inflated").await.updated_at, now);
    }

    #[tokio::test]
    async fn reconcile_codex_inflated_timestamps_once_skips_when_already_marked() {
        let db = fresh_in_memory_db().await;
        crate::db::service::app_metadata_service::upsert_value(
            &db.conn,
            CODEX_ACTIVITY_RECONCILE_KEY,
            "true",
        )
        .await
        .expect("mark reconciled");

        let outcome = reconcile_codex_inflated_timestamps_once(&db.conn)
            .await
            .expect("reconcile once");
        assert_eq!(outcome, None, "must skip once app_metadata marker is true");
    }

    #[tokio::test]
    async fn auto_sync_summaries_for_folders_routes_once_and_skips_ghosts_and_live_sessions() {
        let db = fresh_in_memory_db().await;
        let folder_a = seed_folder(&db, "/tmp/codeg-autosync-a").await;
        let folder_b = seed_folder(&db, "/tmp/codeg-autosync-b").await;

        let mut sum_a = summary("claude-real-a", Some("Real A"));
        sum_a.folder_path = Some("/tmp/codeg-autosync-a".to_string());
        sum_a.message_count = 3;

        let mut sum_b = summary("codex-real-b", Some("Real B"));
        sum_b.agent_type = AgentType::Codex;
        sum_b.folder_path = Some("/tmp/codeg-autosync-b/".to_string());
        sum_b.message_count = 2;

        let mut sum_zero = summary("codex-zero-ghost", None);
        sum_zero.agent_type = AgentType::Codex;
        sum_zero.folder_path = Some("/tmp/codeg-autosync-a".to_string());
        sum_zero.message_count = 0;

        let mut sum_live = summary("codex-live-unlinked", Some("First turn in flight"));
        sum_live.agent_type = AgentType::Codex;
        sum_live.folder_path = Some("/tmp/codeg-autosync-a".to_string());
        sum_live.message_count = 1;

        let mut sum_other = summary("unopened-folder-session", Some("Unopened"));
        sum_other.folder_path = Some("/tmp/codeg-unopened".to_string());
        sum_other.message_count = 4;

        let mut active_live = HashSet::new();
        active_live.insert((AgentType::Codex, "codex-live-unlinked".to_string()));

        let folders = vec![
            (folder_a, "/tmp/codeg-autosync-a".to_string()),
            (folder_b, "/tmp/codeg-autosync-b".to_string()),
        ];
        let summaries = vec![
            (AgentType::ClaudeCode, sum_a),
            (AgentType::Codex, sum_b),
            (AgentType::Codex, sum_zero),
            (AgentType::Codex, sum_live),
            (AgentType::ClaudeCode, sum_other),
        ];

        let result = auto_sync_summaries_for_folders(&db.conn, &folders, &summaries, &active_live)
            .await
            .expect("batch auto sync");

        assert_eq!(result.imported, 2);
        assert_eq!(result.updated, 0);
        assert_eq!(result.skipped, 2);
        assert_eq!(result.failed, 0);
        assert_eq!(result.touched_folder_ids, vec![folder_a, folder_b]);

        assert_eq!(find_row(&db.conn, "claude-real-a").await.folder_id, folder_a);
        assert_eq!(find_row(&db.conn, "codex-real-b").await.folder_id, folder_b);
        assert_eq!(
            conversation::Entity::find()
                .filter(conversation::Column::ExternalId.eq("codex-zero-ghost"))
                .one(&db.conn)
                .await
                .expect("query"),
            None,
            "0-message placeholder session must not be inserted by background sync"
        );
        assert_eq!(
            conversation::Entity::find()
                .filter(conversation::Column::ExternalId.eq("codex-live-unlinked"))
                .one(&db.conn)
                .await
                .expect("query"),
            None,
            "active live ACP session must not be inserted as a background ghost row"
        );
    }

    #[tokio::test]
    async fn auto_sync_summaries_for_folders_only_invalidates_token_usage_when_row_changes() {
        use crate::db::service::token_usage_service::{
            self as usage, replace_conversation_facts, UsageFact,
        };

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-autosync-usage").await;
        let folders = vec![(folder, "/tmp/codeg-autosync-usage".to_string())];
        let active_live = HashSet::new();

        let t0 = Utc::now() - Duration::minutes(10);
        let mut initial = timed_summary("ext-bg-usage", Some("Initial"), t0, 3);
        initial.folder_path = Some("/tmp/codeg-autosync-usage".to_string());

        let first = auto_sync_summaries_for_folders(
            &db.conn,
            &folders,
            &[(AgentType::ClaudeCode, initial.clone())],
            &active_live,
        )
        .await
        .expect("initial sync");
        assert_eq!(first.imported, 1);

        let id = find_id(&db.conn, "ext-bg-usage").await;
        let row = find_row(&db.conn, "ext-bg-usage").await;
        replace_conversation_facts(
            &db.conn,
            id,
            row.updated_at,
            &[UsageFact {
                turn_key: "t1".into(),
                occurred_at: t0,
                agent_type: None,
                model: None,
                input_tokens: 100,
                output_tokens: 20,
                cache_creation_tokens: 0,
                cache_read_tokens: 0,
                duration_ms: 0,
            }],
        )
        .await
        .expect("record usage");
        assert!(!usage::list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());

        // Converged re-scan with no external changes MUST NOT invalidate the
        // token-usage stamp (zero SQLite writes).
        let converged = auto_sync_summaries_for_folders(
            &db.conn,
            &folders,
            &[(AgentType::ClaudeCode, initial)],
            &active_live,
        )
        .await
        .expect("converged sync");
        assert_eq!(converged.imported, 0);
        assert_eq!(converged.updated, 0);
        assert_eq!(converged.skipped, 1);
        assert!(
            !usage::list_sync_candidates(&db.conn).await.expect("c")[0].is_stale(),
            "converged background scan must not mark token-usage stamp stale"
        );

        // External CLI continuation bumps ended_at/title -> updates the row AND
        // invalidates the token-usage stamp so the new turn is parsed.
        let t1 = t0 + Duration::minutes(5);
        let mut grown = timed_summary("ext-bg-usage", Some("Updated Title"), t1, 5);
        grown.folder_path = Some("/tmp/codeg-autosync-usage".to_string());

        let refreshed = auto_sync_summaries_for_folders(
            &db.conn,
            &folders,
            &[(AgentType::ClaudeCode, grown)],
            &active_live,
        )
        .await
        .expect("refreshed sync");
        assert_eq!(refreshed.updated, 1);
        assert_eq!(refreshed.updated_conversation_ids, vec![id]);
        assert!(
            usage::list_sync_candidates(&db.conn).await.expect("c")[0].is_stale(),
            "changed background scan must invalidate token-usage stamp"
        );
    }

    #[tokio::test]
    async fn reconcile_codex_inflated_timestamps_defers_marker_until_scan_complete() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-reconcile-defer").await;
        let true_end = Utc::now() - Duration::hours(2);
        let inflated = Utc::now() - Duration::minutes(1);

        let mut summary = timed_summary("codex-thread-defer", Some("Codex"), true_end, 2);
        summary.agent_type = AgentType::Codex;
        summary.folder_path = Some("/tmp/codeg-codex-reconcile-defer".to_string());

        let first = import_one_skip(&db.conn, folder, &AgentType::Codex, &summary)
            .await
            .expect("seed codex");
        assert_eq!(first, ImportOutcome::Imported);

        let id = find_id(&db.conn, "codex-thread-defer").await;
        conversation::Entity::update_many()
            .col_expr(
                conversation::Column::UpdatedAt,
                sea_orm::sea_query::Expr::value(inflated),
            )
            .filter(conversation::Column::Id.eq(id))
            .exec(&db.conn)
            .await
            .expect("inflate updated_at");

        // Incomplete scan (e.g. unmounted history dir) must NOT mark completion.
        let empty = reconcile_codex_inflated_timestamps_with_scan(&db.conn, &[], true)
            .await
            .expect("readable but empty mount");
        assert_eq!(empty, Some((0, Vec::new())));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_ACTIVITY_RECONCILE_KEY
            )
            .await
            .expect("read key"),
            None
        );

        let incomplete = reconcile_codex_inflated_timestamps_with_scan(&db.conn, &[], false)
            .await
            .expect("incomplete scan");
        assert_eq!(incomplete, Some((0, Vec::new())));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_ACTIVITY_RECONCILE_KEY
            )
            .await
            .expect("meta"),
            None
        );

        // Once the history dir becomes available (complete scan), the inflated
        // timestamp heals and the completion marker is recorded.
        let healed = reconcile_codex_inflated_timestamps_with_scan(
            &db.conn,
            std::slice::from_ref(&summary),
            true,
        )
        .await
        .expect("complete scan");
        assert_eq!(healed, Some((1, vec![folder])));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_ACTIVITY_RECONCILE_KEY
            )
            .await
            .expect("meta"),
            Some("true".to_string())
        );
        let row = find_row(&db.conn, "codex-thread-defer").await;
        assert_eq!(row.updated_at.timestamp(), true_end.timestamp());

        // Subsequent startups skip immediately with zero writes.
        let third = reconcile_codex_inflated_timestamps_with_scan(&db.conn, &[summary], true)
            .await
            .expect("already done");
        assert_eq!(third, None);
    }

    #[tokio::test]
    async fn auto_sync_summaries_for_folders_skips_hidden_edit_branch_sessions() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-autosync-branches").await;
        let conv = conversation_service::create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("Chat".to_string()),
            None,
        )
        .await
        .expect("create conv");
        conversation_service::bind_external_id(&db.conn, conv.id, "branch-active", &[])
            .await
            .expect("bind");

        let tree = conversation_branch_service::record_edit_branch(
            None,
            "claude_code",
            "branch-hidden-old",
            "branch-active",
            0,
            Some("orig".into()),
            Some("edited".into()),
            Utc::now(),
        );
        conversation_branch_service::save_tree(&db.conn, conv.id, &tree)
            .await
            .expect("save branch tree");

        let mut hidden_summary = summary("branch-hidden-old", Some("Old Branch"));
        hidden_summary.folder_path = Some("/tmp/codeg-autosync-branches".to_string());
        hidden_summary.message_count = 4;

        let result = auto_sync_summaries_for_folders(
            &db.conn,
            &[(folder, "/tmp/codeg-autosync-branches".to_string())],
            &[(AgentType::ClaudeCode, hidden_summary)],
            &HashSet::new(),
        )
        .await
        .expect("auto sync");

        assert_eq!(result.imported, 0);
        assert_eq!(result.skipped, 1);
        assert_eq!(
            conversation::Entity::find()
                .filter(conversation::Column::ExternalId.eq("branch-hidden-old"))
                .one(&db.conn)
                .await
                .expect("query"),
            None,
            "hidden edit branch session on disk must never be re-imported"
        );
    }

    #[tokio::test]
    async fn scan_permit_stays_held_after_caller_cancelled_until_blocking_finishes() {
        let sem = Arc::new(tokio::sync::Semaphore::new(LOCAL_SUMMARY_SCAN_CONCURRENCY));
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();

        let handle = spawn_blocking_with_permit(Arc::clone(&sem), move || {
            let _ = started_tx.send(());
            let _ = release_rx.recv();
            let _ = done_tx.send(());
        })
        .await;

        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("blocking scan started");
        assert_eq!(
            sem.available_permits(),
            LOCAL_SUMMARY_SCAN_CONCURRENCY - 1,
            "permit must be acquired before blocking task completes"
        );

        // Dropping the JoinHandle simulates the caller being cancelled mid-scan.
        drop(handle);
        tokio::task::yield_now().await;
        assert_eq!(
            sem.available_permits(),
            LOCAL_SUMMARY_SCAN_CONCURRENCY - 1,
            "OwnedSemaphorePermit must remain held after caller cancellation"
        );

        let _ = release_tx.send(());
        tokio::time::timeout(std::time::Duration::from_secs(2), done_rx)
            .await
            .expect("blocking scan completed")
            .expect("done signal");
        for _ in 0..50 {
            if sem.available_permits() == LOCAL_SUMMARY_SCAN_CONCURRENCY {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(sem.available_permits(), LOCAL_SUMMARY_SCAN_CONCURRENCY);
    }

    #[tokio::test]
    async fn scan_semaphore_caps_concurrent_blocking_scans_at_four() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let sem = Arc::new(tokio::sync::Semaphore::new(LOCAL_SUMMARY_SCAN_CONCURRENCY));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();

        for _ in 0..8 {
            let active = Arc::clone(&active);
            let max_active = Arc::clone(&max_active);
            let h = spawn_blocking_with_permit(Arc::clone(&sem), move || {
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_active.fetch_max(cur, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(40));
                active.fetch_sub(1, Ordering::SeqCst);
            })
            .await;
            handles.push(h);
        }
        for h in handles {
            h.await.expect("join");
        }
        assert!(max_active.load(Ordering::SeqCst) <= LOCAL_SUMMARY_SCAN_CONCURRENCY);
        assert_eq!(sem.available_permits(), LOCAL_SUMMARY_SCAN_CONCURRENCY);
    }

    #[tokio::test]
    async fn auto_sync_summaries_for_folders_skips_codex_companion_and_exec_sessions() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-autosync-ext").await;

        let make_codex = |id: &str, kind: Option<crate::models::ExternalSessionKind>| {
            let mut s = summary(id, Some(id));
            s.agent_type = AgentType::Codex;
            s.folder_path = Some("/tmp/codeg-autosync-ext".to_string());
            s.message_count = 4;
            s.external_session_kind = kind;
            s
        };

        let existing_comp = make_codex(
            "comp-existing",
            Some(crate::models::ExternalSessionKind::CodexCompanion),
        );
        import_one(
            &db.conn,
            folder,
            &AgentType::Codex,
            &existing_comp,
            DeletedPolicy::Skip,
            &HashSet::new(),
        )
        .await
        .expect("explicit seed existing companion");

        let mut existing_comp_updated = existing_comp.clone();
        existing_comp_updated.title = Some("Refreshed Title".to_string());

        let summaries = vec![
            (
                AgentType::Codex,
                make_codex(
                    "comp-new",
                    Some(crate::models::ExternalSessionKind::CodexCompanion),
                ),
            ),
            (
                AgentType::Codex,
                make_codex(
                    "exec-new",
                    Some(crate::models::ExternalSessionKind::CodexExec),
                ),
            ),
            (AgentType::Codex, make_codex("norm-new", None)),
            (AgentType::Codex, existing_comp_updated),
        ];

        let result = auto_sync_summaries_for_folders(
            &db.conn,
            &[(folder, "/tmp/codeg-autosync-ext".to_string())],
            &summaries,
            &HashSet::new(),
        )
        .await
        .expect("auto sync");

        assert_eq!(result.imported, 1);
        assert_eq!(result.updated, 1);
        assert_eq!(result.skipped, 2);
        assert!(conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq("norm-new"))
            .one(&db.conn)
            .await
            .expect("query")
            .is_some());
        assert!(conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq("comp-new"))
            .one(&db.conn)
            .await
            .expect("query")
            .is_none());
        assert!(conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq("exec-new"))
            .one(&db.conn)
            .await
            .expect("query")
            .is_none());
        assert_eq!(
            find_row(&db.conn, "comp-existing").await.title.as_deref(),
            Some("Refreshed Title")
        );
    }

    #[tokio::test]
    async fn explicit_import_allows_codex_companion_and_exec_sessions() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-explicit-ext").await;

        let mut comp = summary("comp-explicit", Some("Companion"));
        comp.agent_type = AgentType::Codex;
        comp.external_session_kind = Some(crate::models::ExternalSessionKind::CodexCompanion);

        let mut exec = summary("exec-explicit", Some("Exec"));
        exec.agent_type = AgentType::Codex;
        exec.external_session_kind = Some(crate::models::ExternalSessionKind::CodexExec);

        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &AgentType::Codex,
                &comp,
                DeletedPolicy::Restore,
                &HashSet::new()
            )
            .await
            .expect("import comp"),
            ImportOutcome::Imported
        );
        assert_eq!(
            import_one(
                &db.conn,
                folder,
                &AgentType::Codex,
                &exec,
                DeletedPolicy::Restore,
                &HashSet::new()
            )
            .await
            .expect("import exec"),
            ImportOutcome::Imported
        );
    }

    #[tokio::test]
    async fn reconcile_codex_external_sessions_soft_deletes_settled_unpinned_only() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-reconcile-ext").await;
        let now = Utc::now();

        let insert = |ext: &str,
                      status: conversation::ConversationStatus,
                      parent_id: Option<i32>,
                      pinned_at: Option<DateTime<Utc>>| {
            let conn = db.conn.clone();
            let ext = ext.to_string();
            async move {
                conversation::ActiveModel {
                    id: NotSet,
                    folder_id: Set(folder),
                    title: Set(Some(ext.clone())),
                    title_locked: Set(false),
                    agent_type: Set(agent_type_db_str(&AgentType::Codex)),
                    status: Set(status),
                    kind: Set(conversation::ConversationKind::Regular),
                    model: Set(None),
                    git_branch: Set(None),
                    external_id: Set(Some(ext)),
                    parent_id: Set(parent_id),
                    parent_tool_use_id: Set(None),
                    delegation_call_id: Set(None),
                    message_count: Set(4),
                    created_at: Set(now),
                    updated_at: Set(now),
                    deleted_at: Set(None),
                    pinned_at: Set(pinned_at),
                    origin_cwd: Set(None),
                    assistant_id: Set(None),
                    assistant_snapshot: Set(None),
                    bot_uid: Set(None),
                    source: Set(None),
                    selector_state: Set(None),
                    turn_ended_at: Set(None),
                    read_through_at: Set(None),
                    ..Default::default()
                }
                .insert(&conn)
                .await
                .expect("insert")
            }
        };

        let root_norm = insert("norm", conversation::ConversationStatus::PendingReview, None, None).await;
        insert("comp-settled", conversation::ConversationStatus::PendingReview, None, None).await;
        insert("exec-settled", conversation::ConversationStatus::Completed, None, None).await;
        insert("comp-running", conversation::ConversationStatus::InProgress, None, None).await;
        insert("comp-pinned", conversation::ConversationStatus::PendingReview, None, Some(now)).await;
        insert("comp-child", conversation::ConversationStatus::PendingReview, Some(root_norm.id), None).await;

        let ext_sum = |id: &str, kind: Option<crate::models::ExternalSessionKind>| {
            let mut s = summary(id, Some(id));
            s.agent_type = AgentType::Codex;
            s.external_session_kind = kind;
            s
        };
        let summaries = vec![
            ext_sum("norm", None),
            ext_sum(
                "comp-settled",
                Some(crate::models::ExternalSessionKind::CodexCompanion),
            ),
            ext_sum(
                "exec-settled",
                Some(crate::models::ExternalSessionKind::CodexExec),
            ),
            ext_sum(
                "comp-running",
                Some(crate::models::ExternalSessionKind::CodexCompanion),
            ),
            ext_sum(
                "comp-pinned",
                Some(crate::models::ExternalSessionKind::CodexCompanion),
            ),
            ext_sum(
                "comp-child",
                Some(crate::models::ExternalSessionKind::CodexCompanion),
            ),
        ];

        let (cleaned, folders) =
            reconcile_codex_external_sessions_from_summaries(&db.conn, &summaries)
                .await
                .expect("reconcile");
        assert_eq!(cleaned, 2);
        assert_eq!(folders, vec![folder]);
        assert!(find_row(&db.conn, "comp-settled").await.deleted_at.is_some());
        assert!(find_row(&db.conn, "exec-settled").await.deleted_at.is_some());
        assert!(find_row(&db.conn, "norm").await.deleted_at.is_none());
        assert!(find_row(&db.conn, "comp-running").await.deleted_at.is_none());
        assert!(find_row(&db.conn, "comp-pinned").await.deleted_at.is_none());
        assert!(find_row(&db.conn, "comp-child").await.deleted_at.is_none());
    }

    #[tokio::test]
    async fn reconcile_codex_external_sessions_defers_marker_until_scan_complete_and_converges() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-reconcile-defer-ext").await;

        let mut comp = summary("comp-defer", Some("Comp"));
        comp.agent_type = AgentType::Codex;
        comp.external_session_kind = Some(crate::models::ExternalSessionKind::CodexCompanion);
        import_one(
            &db.conn,
            folder,
            &AgentType::Codex,
            &comp,
            DeletedPolicy::Skip,
            &HashSet::new(),
        )
        .await
        .expect("seed");

        let empty = reconcile_codex_external_sessions_with_scan(&db.conn, &[], true)
            .await
            .expect("readable but empty mount");
        assert_eq!(empty, Some((0, Vec::new())));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY
            )
            .await
            .expect("read key"),
            None
        );

        let incomplete = reconcile_codex_external_sessions_with_scan(&db.conn, &[], false)
            .await
            .expect("incomplete");
        assert_eq!(incomplete, Some((0, vec![])));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY
            )
            .await
            .expect("read key"),
            None
        );

        let complete =
            reconcile_codex_external_sessions_with_scan(&db.conn, &[comp], true)
                .await
                .expect("complete");
        assert_eq!(complete, Some((1, vec![folder])));
        assert_eq!(
            crate::db::service::app_metadata_service::get_value(
                &db.conn,
                CODEX_EXTERNAL_SESSIONS_CLEANUP_KEY
            )
            .await
            .expect("read key"),
            Some("true".to_string())
        );

        let third = reconcile_codex_external_sessions_with_scan(&db.conn, &[], true)
            .await
            .expect("converged");
        assert_eq!(third, None);
    }

    /// The Copilot CLI added by hand and the built-in agent have one store of
    /// sessions: one that is a conversation under either isn't imported.
    #[tokio::test]
    // `hydrate` replaces a process-global map; the lock is held throughout.
    #[allow(clippy::await_holding_lock)]
    async fn a_copilot_session_is_one_conversation_whichever_agent_has_it() {
        use crate::acp::custom_registry::{hydrate, hydrate_test_guard};
        let _guard = hydrate_test_guard();
        hydrate(&[custom_def("import-copilot", "@github/copilot@1.0.129")]);
        let by_hand = AgentType::custom("import-copilot").unwrap();
        let transcripts = tempfile::tempdir().expect("transcripts root");
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-import").await;
        bound_row(&db.conn, folder, by_hand, "by-hand").await;
        let built_in = bound_row(&db.conn, folder, AgentType::Copilot, "built-in").await;
        let counted = sessions_counted_elsewhere(&db.conn, transcripts.path())
            .await
            .expect("counted sessions");
        for (session, outcome) in [
            ("by-hand", ImportOutcome::Skipped),
            ("built-in", ImportOutcome::Updated(built_in)),
            ("nobodys", ImportOutcome::Imported),
        ] {
            let imported = import_one(
                &db.conn,
                folder,
                &AgentType::Copilot,
                &summary(session, Some("native")),
                DeletedPolicy::Restore,
                &counted,
            )
            .await
            .expect("import");
            assert_eq!(imported, outcome, "{session}");
        }
        hydrate(&[]);
    }
}

#[cfg(test)]
mod move_rule_tests {
    use chrono::Utc;
    use sea_orm::IntoActiveModel;

    use super::*;
    use crate::db::entities::conversation_instance_move::MoveStatus;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};

    const FOLDER: &str = "/tmp/codeg-import-moves";

    fn summary(id: &str, title: &str) -> ConversationSummary {
        ConversationSummary {
            id: id.to_string(),
            agent_type: AgentType::ClaudeCode,
            folder_path: Some(FOLDER.to_string()),
            folder_name: None,
            title: Some(title.to_string()),
            started_at: Utc::now(),
            ended_at: None,
            message_count: 1,
            model: None,
            git_branch: None,
            parent_id: None,
            parent_tool_use_id: None,
            delegation_call_id: None,
            external_session_kind: None,
        }
    }

    /// A source; the bare kind is its own settings.
    fn instance(
        id: &str,
        mode: &str,
        share_with: Option<&str>,
        enabled: bool,
        sort_order: i32,
    ) -> agent_instance::Model {
        let parsed: AgentInstanceId = id.parse().unwrap();
        let own = parsed.is_default();
        agent_instance::Model {
            id: id.to_owned(),
            agent_type: parsed.kind().as_wire().into_owned(),
            slug: parsed.slug().map(str::to_owned),
            source_type: if own { "own" } else { "login" }.to_owned(),
            name: id.to_owned(),
            color: None,
            enabled,
            pending: false,
            sort_order,
            auto_use: true,
            fallback_model: None,
            last_started_at: None,
            last_chosen_at: None,
            account_mode: (!own).then(|| mode.to_owned()),
            home_dir: None,
            share_with: share_with.map(str::to_owned),
            env_json: None,
            secret_refs_json: None,
            model_provider_id: None,
            model_provider_protocol: None,
            model_provider_model: None,
            native_provider: None,
            default_model: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            removed_at: None,
        }
    }

    fn own(kind: AgentType, enabled: bool, sort_order: i32) -> agent_instance::Model {
        instance(&kind.as_wire(), "", None, enabled, sort_order)
    }

    async fn insert_instance(conn: &DatabaseConnection, row: agent_instance::Model) {
        agent_instance::Entity::insert(row.into_active_model().reset_all())
            .exec_without_returning(conn)
            .await
            .unwrap();
    }

    async fn row_of(conn: &DatabaseConnection, external_id: &str) -> Option<conversation::Model> {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq(external_id))
            .one(conn)
            .await
            .unwrap()
    }

    async fn import(
        conn: &DatabaseConnection,
        folder: i32,
        summary: &ConversationSummary,
    ) -> ImportOutcome {
        import_one(
            conn,
            folder,
            &AgentType::ClaudeCode,
            summary,
            DeletedPolicy::Skip,
            &HashSet::new(),
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_conversation_moved_to_another_store_is_not_refreshed_from_this_one() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        assert_eq!(
            import(conn, folder, &summary("s1", "old")).await,
            ImportOutcome::Imported
        );
        insert_instance(
            conn,
            instance("claude_code@work", "separate_folder", None, true, 1),
        )
        .await;
        let mut row = row_of(conn, "s1").await.unwrap().into_active_model();
        row.agent_instance = Set(Some("claude_code@work".to_owned()));
        row.update(conn).await.unwrap();

        // I1: the summary here is a stale copy of a moved conversation.
        assert_eq!(
            import(conn, folder, &summary("s1", "new")).await,
            ImportOutcome::Skipped
        );
        let background = auto_sync_summaries_for_folders(
            conn,
            &[(folder, FOLDER.into())],
            &[(AgentType::ClaudeCode, summary("s1", "new"))],
            &HashSet::new(),
        ).await.unwrap();
        assert_eq!((background.skipped, background.updated, background.imported), (1, 0, 0));
        let rows = vec![row_of(conn, "s1").await.unwrap()];
        assert!(sync_imported_sessions(
            conn,
            &rows,
            &[(AgentType::ClaudeCode, summary("s1", "new"))]
        )
        .await
        .is_empty());
        let row = row_of(conn, "s1").await.unwrap();
        assert_eq!(row.title.as_deref(), Some("old"));
        // I2: the instance stays.
        assert_eq!(row.agent_instance.as_deref(), Some("claude_code@work"));
    }

    /// The titles are the default home's: a session's conversation on an
    /// account with a home of its own keeps the title it has there.
    #[tokio::test]
    async fn codex_titles_are_of_the_scanned_stores_conversations() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        insert_instance(conn, instance("codex@work", "separate_folder", None, true, 1)).await;
        let mut ids = Vec::new();
        for account in [None, Some("codex@work")] {
            let id = seed_conversation(&db, folder, AgentType::Codex).await;
            let mut row = conversation::Entity::find_by_id(id)
                .one(conn)
                .await
                .unwrap()
                .unwrap()
                .into_active_model();
            row.external_id = Set(Some("s1".to_owned()));
            row.title = Set(Some("old".to_owned()));
            row.agent_instance = Set(account.map(str::to_owned));
            row.update(conn).await.unwrap();
            ids.push(id);
        }

        let titles = HashMap::from([("s1".to_owned(), "new".to_owned())]);
        assert_eq!(
            conversation_service::refresh_codex_auto_titles(conn, &titles).await,
            [ids[0]]
        );
        let copy = conversation::Entity::find_by_id(ids[1])
            .one(conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(copy.title.as_deref(), Some("old"));
    }

    /// The session is also on an account with a store of its own: the import
    /// is of the scanned store's conversation, whichever row is older.
    #[tokio::test]
    async fn the_scanned_stores_conversation_is_the_one_refreshed() {
        for copy_first in [false, true] {
            let db = fresh_in_memory_db().await;
            let conn = &db.conn;
            let folder = seed_folder(&db, FOLDER).await;
            insert_instance(
                conn,
                instance("claude_code@work", "separate_folder", None, true, 1),
            )
            .await;
            let mut on = Vec::new();
            for copy in [copy_first, !copy_first] {
                let id = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
                let mut row = conversation::Entity::find_by_id(id)
                    .one(conn)
                    .await
                    .unwrap()
                    .unwrap()
                    .into_active_model();
                row.external_id = Set(Some("s1".to_owned()));
                row.title = Set(Some("old".to_owned()));
                row.agent_instance = Set(copy.then(|| "claude_code@work".to_owned()));
                row.update(conn).await.unwrap();
                on.push((copy, id));
            }

            let (_, own) = *on.iter().find(|(copy, _)| !copy).unwrap();
            assert_eq!(
                import(conn, folder, &summary("s1", "new")).await,
                ImportOutcome::Updated(own)
            );
            for (copy, id) in on {
                let row = conversation::Entity::find_by_id(id)
                    .one(conn)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row.title.as_deref(), Some(if copy { "old" } else { "new" }));
            }
        }
    }

    #[tokio::test]
    async fn a_conversation_on_a_source_in_the_same_folder_is_refreshed_and_keeps_its_source() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        import(conn, folder, &summary("s1", "old")).await;
        insert_instance(conn, instance("claude_code@alt", "same_folder", None, true, 1)).await;
        let mut row = row_of(conn, "s1").await.unwrap().into_active_model();
        row.agent_instance = Set(Some("claude_code@alt".to_owned()));
        row.update(conn).await.unwrap();

        assert!(matches!(
            import(conn, folder, &summary("s1", "new")).await,
            ImportOutcome::Updated(_)
        ));
        let row = row_of(conn, "s1").await.unwrap();
        assert_eq!(row.title.as_deref(), Some("new"));
        assert_eq!(row.agent_instance.as_deref(), Some("claude_code@alt"));
    }

    #[tokio::test]
    async fn a_session_a_move_names_is_never_imported_on_its_own() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        conversation_instance_move::ActiveModel {
            conversation_id: Set(conv),
            seq: Set(1),
            from_instance: Set("claude_code".to_owned()),
            to_instance: Set("claude_code@work".to_owned()),
            from_external_id: Set(Some("before-the-move".to_owned())),
            to_external_id: Set(Some("after-the-move".to_owned())),
            from_store: Set(None),
            to_store: Set(None),
            method: Set("fresh_with_handoff".to_owned()),
            reason: Set("manual".to_owned()),
            actor: Set("interactive".to_owned()),
            status: Set(MoveStatus::Committed),
            anchor_item: Set(None),
            failure_code: Set(None),
            window_id: Set(None),
            resets_at: Set(None),
            created_at: Set(Utc::now()),
            committed_at: Set(Some(Utc::now())),
            rolled_back_at: Set(None),
            ..Default::default()
        }
        .insert(conn)
        .await
        .unwrap();

        let named = sessions_of_moves(conn).await.unwrap();
        for id in ["before-the-move", "after-the-move"] {
            assert!(named.contains(&("claude_code".to_owned(), id.to_owned())));
            assert_eq!(
                import(conn, folder, &summary(id, "x")).await,
                ImportOutcome::Skipped
            );
            assert!(row_of(conn, id).await.is_none());
        }
        assert_eq!(
            import(conn, folder, &summary("unrelated", "x")).await,
            ImportOutcome::Imported
        );
    }

    /// A conversation that changed its agent: the session it left is the other
    /// agent's, and is not imported as a conversation of that agent.
    #[tokio::test]
    async fn a_session_left_on_another_agent_is_not_imported() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        conversation_instance_move::ActiveModel {
            conversation_id: Set(conv),
            seq: Set(1),
            from_instance: Set("claude_code@work".to_owned()),
            to_instance: Set("codex".to_owned()),
            from_external_id: Set(Some("left".to_owned())),
            method: Set("fresh_with_handoff".to_owned()),
            reason: Set("manual".to_owned()),
            actor: Set("interactive".to_owned()),
            status: Set(MoveStatus::Committed),
            created_at: Set(Utc::now()),
            ..Default::default()
        }
        .insert(conn)
        .await
        .unwrap();

        assert_eq!(
            import(conn, folder, &summary("left", "x")).await,
            ImportOutcome::Skipped
        );
        assert!(row_of(conn, "left").await.is_none());
    }

    #[test]
    fn new_sessions_are_the_own_settings_or_the_first_usable_source_in_their_folder() {
        let kind = AgentType::ClaudeCode;
        let key = agent_type_db_str(&kind);
        let mut signing_in = instance("claude_code@soon", "same_folder", None, true, 0);
        signing_in.pending = true;
        let rows = [
            instance("claude_code@apart", "separate_folder", None, true, 0),
            instance("claude_code@alt", "same_folder", None, true, 2),
            instance("claude_code@chained", "same_folder", Some("claude_code@alt"), true, 1),
            instance("claude_code@off", "same_folder", None, false, 0),
            signing_in,
        ];
        let with = |more: Option<agent_instance::Model>| {
            let sources = rows.iter().cloned().chain(more).collect();
            ImportRules::from_rows(sources, &[]).owner_column(&key)
        };

        // The own settings, wherever they are in the list.
        assert_eq!(with(Some(own(kind, true, 9))), None);
        // Without them the first that is on, whatever shares through whom; a
        // separate folder never.
        let first = Some("claude_code@chained".to_owned());
        assert_eq!(with(Some(own(kind, false, 0))), first);
        assert_eq!(with(None), first);
        let mut removed = own(kind, true, 0);
        removed.removed_at = Some(Utc::now());
        assert_eq!(with(Some(removed)), first);

        // Nobody else reads the folder, or there are no sources at all.
        let rules = ImportRules::from_rows(rows[..1].to_vec(), &[]);
        assert_eq!(rules.owner_column(&key), None);
        assert_eq!(ImportRules::default().owner_column(&key), None);
    }

    /// A Codex session keeps to the provider it began with, which may be none
    /// of the listed ones.
    #[test]
    fn a_new_codex_session_is_given_to_no_other_source() {
        let kind = AgentType::Codex;
        let rows = vec![
            instance("codex@relay", "same_folder", None, true, 0),
            own(kind, false, 1),
        ];
        let rules = ImportRules::from_rows(rows, &[]);
        assert_eq!(rules.owner_column(&agent_type_db_str(&kind)), None);
    }

    #[test]
    fn sources_that_share_the_folder_or_its_history_read_it() {
        let kind = AgentType::Codex;
        let key = agent_type_db_str(&kind);
        let mut gone = instance("codex@gone", "same_folder", None, true, 0);
        gone.removed_at = Some(Utc::now());
        let rows = vec![
            // A shadow home of the own folder, and a source in the shadow's.
            instance("codex@shadow", "share_history", None, true, 1),
            instance("codex@on-shadow", "same_folder", Some("codex@shadow"), true, 2),
            instance("codex@off", "same_folder", None, false, 3),
            instance("codex@apart", "separate_folder", None, true, 0),
            // Its conversations stay where they are.
            gone,
        ];
        let rules = ImportRules::from_rows(rows, &[]);
        let readers = &rules.scanned[&key].readers;
        for id in ["codex", "codex@shadow", "codex@on-shadow", "codex@off", "codex@gone"] {
            assert!(readers.contains(&id.parse().unwrap()), "{id}");
        }
        assert!(!readers.contains(&"codex@apart".parse().unwrap()));
    }

    #[tokio::test]
    async fn a_new_session_is_imported_onto_a_source_it_can_go_on_with() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = seed_folder(&db, FOLDER).await;
        insert_instance(conn, instance("claude_code@alt", "same_folder", None, true, 0)).await;
        import(conn, folder, &summary("s1", "x")).await;
        insert_instance(conn, own(AgentType::ClaudeCode, true, 1)).await;
        import(conn, folder, &summary("s2", "x")).await;

        let source = |row: Option<conversation::Model>| row.unwrap().agent_instance;
        assert_eq!(source(row_of(conn, "s1").await).as_deref(), Some("claude_code@alt"));
        assert_eq!(source(row_of(conn, "s2").await), None);
    }
}
