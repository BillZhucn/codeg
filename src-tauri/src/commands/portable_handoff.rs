//! Mid-thread cross-agent portable handoff:
//!   1. Compacts an existing conversation into a ~16k-token (`48_000` chars)
//!      provider-agnostic handoff packet (original goal, modified files, recent
//!      errors/failures, and chronological turn conclusions — stripping raw
//!      reasoning traces and verbose tool output dumps).
//!   2. Creates a linked continuation conversation (`Regular` or `Chat` matching
//!      the source workspace, keeping `parent_id = None` so top-level sidebar
//!      invariants hold), pre-seeds its `selector_state`, records bidirectional
//!      jump metadata in `conversation_handoff_service`, and returns the wire
//!      first-turn envelope for the target agent.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};

use crate::acp::manager::ConnectionManager;
use crate::app_error::{AppCommandError, AppErrorCode};
use crate::commands::conversations::{
    create_chat_conversation_core, create_conversation_core, emit_conversation_upsert,
    get_folder_conversation_core,
};
use crate::db::entities::folder::FolderKind;
use crate::db::service::{
    conversation_handoff_service::{
        self, ConversationHandoffTrail,
    },
    conversation_service, folder_service,
};
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;
use crate::models::{
    AgentType, ContentBlock, ConversationSelection, DbConversationSummary, FolderDetail,
    MessageTurn, TurnRole,
};
use crate::web::event_bridge::{
    emit_event, ConversationHandoffChanged, EventEmitter, CONVERSATION_HANDOFF_CHANGED_EVENT,
};

/// Wire header recognized by `src/lib/portable-handoff-envelope.ts` and
/// rendered by `PortableHandoffBubble`.
pub const PORTABLE_HANDOFF_HEADER_PREFIX: &str = "[Handoff from codeg://session/";
pub const PORTABLE_HANDOFF_OPEN_TAG_PREFIX: &str = "<codeg-portable-handoff";
pub const PORTABLE_HANDOFF_CLOSE_TAG: &str = "</codeg-portable-handoff>";

/// Default compaction budget (~12k–16k tokens across English and CJK).
pub const DEFAULT_HANDOFF_BUDGET_CHARS: usize = 48_000;
pub const MIN_HANDOFF_BUDGET_CHARS: usize = 6_000;
pub const MAX_HANDOFF_BUDGET_CHARS: usize = 96_000;

const ORIGINAL_REQUEST_MAX_CHARS: usize = 4_800;
const RECENT_TURN_MAX_CHARS: usize = 3_600;
const OLDER_TURN_MAX_CHARS: usize = 1_800;
const RECENT_TURN_WINDOW: usize = 6;
const MAX_TOUCHED_FILES: usize = 40;
const MAX_NOTABLE_FAILURES: usize = 6;
const FAILURE_PREVIEW_MAX_CHARS: usize = 240;
const MAX_TOOLS_PER_TURN: usize = 8;
const MAX_TOOL_NAME_CHARS: usize = 40;
const HEADER_TITLE_MAX_CHARS: usize = 80;
const CONTINUATION_PROMPT_MAX_CHARS: usize = 16_000;

pub const DEFAULT_CONTINUATION_PROMPT: &str =
    "Continue working on this task based on the handoff context above. Inspect any modified files in the workspace before making edits.";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableHandoffPreview {
    pub source_conversation_id: i32,
    pub source_agent_type: AgentType,
    pub source_title: Option<String>,
    pub folder_id: i32,
    pub is_chat: bool,
    pub total_turns: u32,
    pub included_turns: u32,
    pub truncated: bool,
    pub touched_files: Vec<String>,
    pub context_markdown: String,
    pub char_count: usize,
    pub estimated_tokens: usize,
    pub source_busy: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationHandoffInput {
    pub source_conversation_id: i32,
    pub target_agent_type: AgentType,
    #[serde(default)]
    pub continuation_prompt: Option<String>,
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub config_values: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub budget_chars: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationHandoffResult {
    pub conversation_id: i32,
    pub folder_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<FolderDetail>,
    pub agent_type: AgentType,
    pub title: Option<String>,
    pub prompt_envelope: String,
}

fn clamp_budget(budget_chars: Option<usize>) -> usize {
    budget_chars
        .unwrap_or(DEFAULT_HANDOFF_BUDGET_CHARS)
        .clamp(MIN_HANDOFF_BUDGET_CHARS, MAX_HANDOFF_BUDGET_CHARS)
}

/// Conservative token estimator across ASCII (~4 chars/token) and CJK/Unicode
/// (~1.8 chars/token).
pub fn estimate_tokens(text: &str) -> usize {
    let mut ascii = 0usize;
    let mut non_ascii = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    let ascii_tokens = ascii.div_ceil(4);
    let non_ascii_tokens = (non_ascii * 5).div_ceil(9);
    ascii_tokens + non_ascii_tokens
}

fn truncate_tail(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let mut out: String = s.chars().take(cap.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Preserve both opening context and concluding summary of an oversized turn.
fn cut_middle(s: &str, cap: usize) -> String {
    let total = s.chars().count();
    if total <= cap {
        return s.to_string();
    }
    let marker = "\n… [middle truncated for handoff budget] …\n";
    let marker_len = marker.chars().count();
    if cap <= marker_len + 32 {
        return truncate_tail(s, cap);
    }
    let keep = cap - marker_len;
    let head_len = (keep * 2) / 5;
    let tail_len = keep - head_len;
    let head: String = s.chars().take(head_len).collect();
    let tail: String = s.chars().skip(total - tail_len).collect();
    format!("{}{marker}{}", head.trim_end(), tail.trim_start())
}

/// Unwrap a previous portable handoff envelope if session B is itself handed off
/// to session C: extracts the original goal section (if present) and the user's
/// continuation instruction so `<codeg-portable-handoff>` wrappers never nest.
fn unwrap_user_turn_text(raw: &str) -> (Option<String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    if !trimmed.starts_with(PORTABLE_HANDOFF_HEADER_PREFIX) {
        return (None, trimmed.to_string());
    }

    let mut prior_original: Option<String> = None;
    if let (Some(open_idx), Some(close_idx)) = (
        trimmed.find(PORTABLE_HANDOFF_OPEN_TAG_PREFIX),
        trimmed.find(PORTABLE_HANDOFF_CLOSE_TAG),
    ) {
        if open_idx < close_idx {
            let inner_start = trimmed[open_idx..]
                .find('>')
                .map(|i| open_idx + i + 1)
                .unwrap_or(open_idx);
            if inner_start < close_idx {
                let packet_inner = trimmed[inner_start..close_idx].trim();
                if let Some(orig_pos) = packet_inner.find("## Original Request\n") {
                    let after = &packet_inner[orig_pos + "## Original Request\n".len()..];
                    let section_end = after.find("\n## ").unwrap_or(after.len());
                    let extracted = after[..section_end].trim();
                    if !extracted.is_empty() {
                        prior_original = Some(extracted.to_string());
                    }
                }
            }
            let continuation = trimmed[close_idx + PORTABLE_HANDOFF_CLOSE_TAG.len()..]
                .trim()
                .to_string();
            return (prior_original, continuation);
        }
    }

    (None, trimmed.to_string())
}

fn is_file_mutating_tool(tool_name: &str) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    let leaf = lower
        .rsplit([':', '/', '.', '_'])
        .next()
        .unwrap_or(lower.as_str());
    matches!(
        lower.as_str(),
        "write"
            | "edit"
            | "multiedit"
            | "write_file"
            | "edit_file"
            | "create_file"
            | "delete_file"
            | "replace_in_file"
            | "write_to_file"
            | "str_replace_editor"
            | "str_replace_based_edit_tool"
            | "notebookedit"
            | "notebook_edit"
            | "apply_patch"
            | "patch"
    ) || matches!(leaf, "write" | "edit" | "multiedit" | "patch")
        || lower.ends_with("_write_file")
        || lower.ends_with("_edit_file")
        || lower.ends_with("_apply_patch")
}

fn normalize_display_path(raw_path: &str, folder_path: Option<&str>) -> Option<String> {
    let cleaned = raw_path.trim().trim_matches('"').trim_matches('\'');
    if cleaned.is_empty() || cleaned.starts_with("http://") || cleaned.starts_with("https://") {
        return None;
    }
    let slash_path = cleaned.replace('\\', "/");
    if let Some(root) = folder_path {
        let slash_root = root.trim().replace('\\', "/");
        let root_trimmed = slash_root.trim_end_matches('/');
        if !root_trimmed.is_empty() {
            let matches_prefix = if cfg!(windows) {
                slash_path
                    .to_ascii_lowercase()
                    .starts_with(&format!("{}/", root_trimmed.to_ascii_lowercase()))
            } else {
                slash_path.starts_with(&format!("{root_trimmed}/"))
            };
            if matches_prefix && slash_path.len() > root_trimmed.len() + 1 {
                return Some(slash_path[root_trimmed.len() + 1..].to_string());
            }
        }
    }
    Some(slash_path)
}

fn collect_paths_from_json(
    val: &serde_json::Value,
    folder_path: Option<&str>,
    out: &mut Vec<String>,
    depth: u8,
) {
    if depth > 4 {
        return;
    }
    match val {
        serde_json::Value::Object(map) => {
            for key in [
                "file_path",
                "filePath",
                "path",
                "Path",
                "target_file",
                "TargetFile",
                "notebook_path",
                "destination",
            ] {
                if let Some(s) = map.get(key).and_then(|v| v.as_str()) {
                    if let Some(norm) = normalize_display_path(s, folder_path) {
                        out.push(norm);
                    }
                }
            }
            if let Some(patch_str) = map
                .get("patch")
                .or_else(|| map.get("input"))
                .and_then(|v| v.as_str())
            {
                collect_paths_from_apply_patch(patch_str, folder_path, out);
            }
            for wrapper in ["arguments", "params", "input", "edits", "files"] {
                if let Some(nested) = map.get(wrapper) {
                    collect_paths_from_json(nested, folder_path, out, depth + 1);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter().take(32) {
                collect_paths_from_json(item, folder_path, out, depth + 1);
            }
        }
        serde_json::Value::String(s) => {
            collect_paths_from_apply_patch(s, folder_path, out);
        }
        _ => {}
    }
}

fn collect_paths_from_apply_patch(raw: &str, folder_path: Option<&str>, out: &mut Vec<String>) {
    for line in raw.lines() {
        let trimmed = line.trim();
        for prefix in [
            "*** Update File:",
            "*** Add File:",
            "*** Delete File:",
            "*** Move to:",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                if let Some(norm) = normalize_display_path(rest, folder_path) {
                    out.push(norm);
                }
            }
        }
    }
}

fn extract_touched_files(turns: &[MessageTurn], folder_path: Option<&str>) -> Vec<String> {
    let mut recent_last: Vec<String> = Vec::new();
    for turn in turns {
        for block in &turn.blocks {
            let ContentBlock::ToolUse {
                tool_name,
                input_preview: Some(input),
                ..
            } = block
            else {
                continue;
            };
            let mut found = Vec::new();
            if input.contains("*** Update File:")
                || input.contains("*** Add File:")
                || input.contains("*** Delete File:")
            {
                collect_paths_from_apply_patch(input, folder_path, &mut found);
            }
            if is_file_mutating_tool(tool_name) {
                if let Ok(json_val) = serde_json::from_str::<serde_json::Value>(input) {
                    collect_paths_from_json(&json_val, folder_path, &mut found, 0);
                }
            }
            for path in found {
                recent_last.retain(|existing| existing != &path);
                recent_last.push(path);
            }
        }
    }
    if recent_last.len() > MAX_TOUCHED_FILES {
        let skip = recent_last.len() - MAX_TOUCHED_FILES;
        recent_last.drain(0..skip);
    }
    recent_last
}

fn extract_notable_failures(turns: &[MessageTurn]) -> Vec<String> {
    let mut tool_names_by_id: HashMap<&str, &str> = HashMap::new();
    for turn in turns {
        for block in &turn.blocks {
            if let ContentBlock::ToolUse {
                tool_use_id: Some(id),
                tool_name,
                ..
            } = block
            {
                tool_names_by_id.insert(id.as_str(), tool_name.as_str());
            }
        }
    }

    let mut failures: Vec<String> = Vec::new();
    // Inspect recent tail turns so stale early hiccups already fixed don't crowd
    // out current blockers.
    let tail_start = turns.len().saturating_sub(10);
    for turn in &turns[tail_start..] {
        for block in &turn.blocks {
            match block {
                ContentBlock::TurnError { message, .. } => {
                    let collapsed = message.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !collapsed.is_empty() {
                        failures.push(format!(
                            "Turn error: {}",
                            truncate_tail(&collapsed, FAILURE_PREVIEW_MAX_CHARS)
                        ));
                    }
                }
                ContentBlock::ToolResult {
                    tool_use_id,
                    output_preview: Some(output),
                    is_error: true,
                    ..
                } => {
                    let collapsed = output.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !collapsed.is_empty() {
                        let tool = tool_use_id
                            .as_deref()
                            .and_then(|id| tool_names_by_id.get(id).copied())
                            .unwrap_or("tool");
                        failures.push(format!(
                            "`{tool}` failed: {}",
                            truncate_tail(&collapsed, FAILURE_PREVIEW_MAX_CHARS)
                        ));
                    }
                }
                _ => {}
            }
        }
    }

    if failures.len() > MAX_NOTABLE_FAILURES {
        let skip = failures.len() - MAX_NOTABLE_FAILURES;
        failures.drain(0..skip);
    }
    failures
}

struct RenderedTurnEntry {
    heading: &'static str,
    body: String,
}

fn compact_turn_for_handoff(turn: &MessageTurn, per_turn_cap: usize) -> Option<RenderedTurnEntry> {
    let heading = match turn.role {
        TurnRole::User => "User",
        TurnRole::Assistant => "Assistant",
        TurnRole::System => "System",
    };

    let mut prose_parts: Vec<String> = Vec::new();
    let mut tools: Vec<String> = Vec::new();

    for block in &turn.blocks {
        match block {
            ContentBlock::Text { text } => {
                let cleaned = if matches!(turn.role, TurnRole::User) {
                    let (_, cont) = unwrap_user_turn_text(text);
                    cont
                } else {
                    text.trim().to_string()
                };
                if !cleaned.is_empty() {
                    prose_parts.push(cleaned);
                }
            }
            // Deliberately strip `ContentBlock::Thinking`: portable handoff never
            // transfers raw internal reasoning traces across providers.
            ContentBlock::Thinking { .. } => {}
            ContentBlock::TurnError { message, .. } => {
                let trimmed = message.trim();
                if !trimmed.is_empty() {
                    prose_parts.push(format!("[Turn error: {trimmed}]"));
                }
            }
            ContentBlock::ToolUse { tool_name, .. }
                if tools.len() < MAX_TOOLS_PER_TURN && !tool_name.trim().is_empty() =>
            {
                let name = truncate_tail(tool_name.trim(), MAX_TOOL_NAME_CHARS);
                if !tools.contains(&name) {
                    tools.push(name);
                }
            }
            _ => {}
        }
    }

    if prose_parts.is_empty() && tools.is_empty() {
        return None;
    }

    let mut body = cut_middle(&prose_parts.join("\n\n"), per_turn_cap);
    if !tools.is_empty() {
        let tools_line = format!("_Tools used: {}_", tools.join(", "));
        if body.is_empty() {
            body = tools_line;
        } else {
            body.push_str("\n\n");
            body.push_str(&tools_line);
        }
    }

    Some(RenderedTurnEntry { heading, body })
}

fn extract_original_request(turns: &[MessageTurn]) -> Option<String> {
    for turn in turns {
        if !matches!(turn.role, TurnRole::User) {
            continue;
        }
        let mut parts = Vec::new();
        let mut inherited_original: Option<String> = None;
        for block in &turn.blocks {
            if let ContentBlock::Text { text } = block {
                let (prior, cont) = unwrap_user_turn_text(text);
                if inherited_original.is_none() {
                    inherited_original = prior;
                }
                if !cont.is_empty() {
                    parts.push(cont);
                }
            }
        }
        if let Some(prior) = inherited_original {
            let combined = if parts.is_empty() {
                prior
            } else {
                format!("{prior}\n\nFollow-up instruction: {}", parts.join("\n"))
            };
            return Some(cut_middle(&combined, ORIGINAL_REQUEST_MAX_CHARS));
        }
        if !parts.is_empty() {
            return Some(cut_middle(&parts.join("\n\n"), ORIGINAL_REQUEST_MAX_CHARS));
        }
    }
    None
}

/// Pure compaction builder: turns a conversation summary + parsed turns into a
/// budgeted [`PortableHandoffPreview`].
pub fn build_portable_handoff_preview(
    summary: &DbConversationSummary,
    turns: &[MessageTurn],
    folder_path: Option<&str>,
    is_chat: bool,
    source_busy: bool,
    budget_chars: Option<usize>,
) -> PortableHandoffPreview {
    let total_budget = clamp_budget(budget_chars);
    let mut sections: Vec<String> = Vec::new();

    sections.push(format!(
        "This session continues work handed off from session #{} ({}). Review the context below and inspect workspace files directly when exact code details are needed.",
        summary.id,
        summary.agent_type.as_wire()
    ));

    if let Some(original) = extract_original_request(turns) {
        sections.push(format!("## Original Request\n{original}"));
    }

    let touched_files = extract_touched_files(turns, folder_path);
    if !touched_files.is_empty() {
        let list = touched_files
            .iter()
            .map(|p| format!("- `{p}`"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("## Modified & Touched Files\n{list}"));
    }

    let failures = extract_notable_failures(turns);
    if !failures.is_empty() {
        let list = failures
            .iter()
            .map(|f| format!("- {f}"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("## Recent Errors & Interruptions\n{list}"));
    }

    let fixed_overhead: usize = sections.iter().map(|s| s.chars().count() + 2).sum();
    let mut remaining_budget = total_budget.saturating_sub(fixed_overhead + 64);

    let total_turns = turns.len();
    let mut selected_turns: Vec<(usize, RenderedTurnEntry)> = Vec::new();

    for (rev_idx, (turn_idx, turn)) in turns.iter().enumerate().rev().enumerate() {
        let cap = if rev_idx < RECENT_TURN_WINDOW {
            RECENT_TURN_MAX_CHARS
        } else {
            OLDER_TURN_MAX_CHARS
        };
        let Some(rendered) = compact_turn_for_handoff(turn, cap) else {
            continue;
        };
        let entry_cost = rendered.heading.len() + rendered.body.chars().count() + 16;
        if !selected_turns.is_empty() && entry_cost > remaining_budget {
            break;
        }
        remaining_budget = remaining_budget.saturating_sub(entry_cost);
        selected_turns.push((turn_idx, rendered));
    }
    selected_turns.reverse();

    let included_turns = selected_turns.len();
    let truncated = included_turns < total_turns;

    if !selected_turns.is_empty() {
        let mut log = String::from("## Recent Conversation Progress\n");
        if truncated {
            log.push_str(&format!(
                "_(Showing the most recent {included_turns} of {total_turns} turns within the handoff budget.)_\n\n"
            ));
        }
        for (idx, (turn_idx, entry)) in selected_turns.iter().enumerate() {
            if idx > 0 {
                log.push_str("\n\n");
            }
            log.push_str(&format!("### Turn {} ({})\n{}", turn_idx + 1, entry.heading, entry.body));
        }
        sections.push(log);
    }

    let context_markdown = sections.join("\n\n");
    let char_count = context_markdown.chars().count();
    let estimated_tokens = estimate_tokens(&context_markdown);

    PortableHandoffPreview {
        source_conversation_id: summary.id,
        source_agent_type: summary.agent_type,
        source_title: summary.title.clone(),
        folder_id: summary.folder_id,
        is_chat,
        total_turns: total_turns as u32,
        included_turns: included_turns as u32,
        truncated,
        touched_files,
        context_markdown,
        char_count,
        estimated_tokens,
        source_busy,
    }
}

fn sanitize_xml_attr(raw: &str) -> String {
    raw.chars()
        .filter(|c| !matches!(c, '"' | '<' | '>' | '&' | '\n' | '\r'))
        .collect()
}

/// Wrap the compacted context markdown + continuation prompt into the wire
/// user-turn envelope recognized by `PortableHandoffBubble`.
pub fn format_portable_handoff_envelope(
    source_id: i32,
    source_agent: AgentType,
    source_title: Option<&str>,
    context_markdown: &str,
    continuation_prompt: Option<&str>,
) -> String {
    let agent_wire = source_agent.as_wire();
    let clean_title = source_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace(['\r', '\n', ']'], " "))
        .map(|s| truncate_tail(s.trim(), HEADER_TITLE_MAX_CHARS));
    let header = match clean_title {
        Some(ref t) if !t.is_empty() => {
            format!("{PORTABLE_HANDOFF_HEADER_PREFIX}{source_id} ({agent_wire} · {t})]")
        }
        _ => format!("{PORTABLE_HANDOFF_HEADER_PREFIX}{source_id} ({agent_wire})]"),
    };

    let instruction = continuation_prompt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_tail(s, CONTINUATION_PROMPT_MAX_CHARS))
        .unwrap_or_else(|| DEFAULT_CONTINUATION_PROMPT.to_string());

    let safe_agent_attr = sanitize_xml_attr(&agent_wire);
    format!(
        "{header}\n<codeg-portable-handoff source_session=\"{source_id}\" source_agent=\"{safe_agent_attr}\">\n{}\n{PORTABLE_HANDOFF_CLOSE_TAG}\n\n{instruction}",
        context_markdown.trim()
    )
}

async fn is_source_conversation_busy(
    manager: &ConnectionManager,
    source_conversation_id: i32,
) -> bool {
    let Some(conn_id) = manager
        .find_connection_by_conversation_id(source_conversation_id)
        .await
    else {
        return false;
    };
    let Some(state_arc) = manager.get_state(&conn_id).await else {
        return false;
    };
    let state = state_arc.read().await;
    state.turn_in_flight
}

pub async fn preview_conversation_handoff_core(
    conn: &DatabaseConnection,
    manager: &ConnectionManager,
    source_conversation_id: i32,
    budget_chars: Option<usize>,
) -> Result<PortableHandoffPreview, AppCommandError> {
    let (detail, parsed_title) =
        get_folder_conversation_core(conn, source_conversation_id).await?;
    let mut summary = detail.summary;
    if summary
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        summary.title = parsed_title;
    }

    let folder = folder_service::get_folder_by_id(conn, summary.folder_id)
        .await
        .map_err(AppCommandError::from)?;
    let is_chat = folder
        .as_ref()
        .is_some_and(|f| f.kind == FolderKind::Chat);
    let folder_path = folder.as_ref().map(|f| f.path.as_str());
    let source_busy = is_source_conversation_busy(manager, source_conversation_id).await;

    Ok(build_portable_handoff_preview(
        &summary,
        &detail.turns,
        folder_path,
        is_chat,
        source_busy,
        budget_chars,
    ))
}

pub async fn create_conversation_handoff_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    manager: &ConnectionManager,
    data_dir: &Path,
    input: CreateConversationHandoffInput,
) -> Result<CreateConversationHandoffResult, AppCommandError> {
    if is_source_conversation_busy(manager, input.source_conversation_id).await {
        return Err(AppCommandError::new(
            AppErrorCode::TurnInProgress,
            "Wait for the current turn to finish or stop it before handing off this conversation.",
        ));
    }

    let (detail, parsed_title) =
        get_folder_conversation_core(conn, input.source_conversation_id).await?;
    if detail.turns.is_empty() {
        return Err(AppCommandError::invalid_input(
            "Cannot hand off an empty conversation with no persisted turns.",
        ));
    }

    let mut summary = detail.summary;
    if summary
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        summary.title = parsed_title;
    }

    let folder = folder_service::get_folder_by_id(conn, summary.folder_id)
        .await
        .map_err(AppCommandError::from)?;
    let is_chat = folder
        .as_ref()
        .is_some_and(|f| f.kind == FolderKind::Chat);
    let folder_path = folder.as_ref().map(|f| f.path.as_str());

    let preview = build_portable_handoff_preview(
        &summary,
        &detail.turns,
        folder_path,
        is_chat,
        false,
        input.budget_chars,
    );

    let prompt_envelope = format_portable_handoff_envelope(
        summary.id,
        summary.agent_type,
        summary.title.as_deref(),
        &preview.context_markdown,
        input.continuation_prompt.as_deref(),
    );

    let seed_title = summary
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            input
                .continuation_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_tail(s, HEADER_TITLE_MAX_CHARS))
        });

    let (new_conversation_id, new_folder_id, created_chat_folder) = if is_chat {
        let created = create_chat_conversation_core(
            conn,
            data_dir,
            input.target_agent_type,
            seed_title.clone(),
            None,
        )
        .await?;
        (
            created.conversation_id,
            created.folder_id,
            Some(created.folder),
        )
    } else {
        let id = create_conversation_core(
            conn,
            summary.folder_id,
            input.target_agent_type,
            seed_title.clone(),
        )
        .await?;
        (id, summary.folder_id, None)
    };

    let clean_mode = input
        .mode_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let clean_config = input.config_values.unwrap_or_default();
    if clean_mode.is_some() || !clean_config.is_empty() {
        let selection = ConversationSelection {
            mode_id: clean_mode.clone(),
            composer_mode_id: clean_mode,
            config_values: clean_config,
        };
        conversation_service::set_selector_state(conn, new_conversation_id, &selection)
            .await
            .map_err(AppCommandError::from)?;
    }

    conversation_handoff_service::record_handoff_link(
        conn,
        summary.id,
        summary.agent_type,
        summary.title.clone(),
        new_conversation_id,
        input.target_agent_type,
        seed_title.clone(),
    )
    .await
    .map_err(AppCommandError::from)?;

    emit_conversation_upsert(emitter, conn, new_conversation_id).await;
    emit_event(
        emitter,
        CONVERSATION_HANDOFF_CHANGED_EVENT,
        &ConversationHandoffChanged {
            source_conversation_id: summary.id,
            target_conversation_id: new_conversation_id,
        },
    );

    Ok(CreateConversationHandoffResult {
        conversation_id: new_conversation_id,
        folder_id: new_folder_id,
        folder: created_chat_folder,
        agent_type: input.target_agent_type,
        title: seed_title,
        prompt_envelope,
    })
}

pub async fn get_conversation_handoffs_core(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<ConversationHandoffTrail, AppCommandError> {
    conversation_handoff_service::get_conversation_handoff_trail(conn, conversation_id)
        .await
        .map_err(AppCommandError::from)
}

// ─── Desktop Tauri commands ─────────────────────────────────────────────────

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn preview_conversation_handoff(
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    source_conversation_id: i32,
    budget_chars: Option<usize>,
) -> Result<PortableHandoffPreview, AppCommandError> {
    preview_conversation_handoff_core(&db.conn, &manager, source_conversation_id, budget_chars)
        .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_conversation_handoff(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    input: CreateConversationHandoffInput,
) -> Result<CreateConversationHandoffResult, AppCommandError> {
    use tauri::Manager;
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let emitter = EventEmitter::from_app(&app);
    create_conversation_handoff_core(&db.conn, &emitter, &manager, &data_dir, input).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_conversation_handoffs(
    db: tauri::State<'_, AppDatabase>,
    conversation_id: i32,
) -> Result<ConversationHandoffTrail, AppCommandError> {
    get_conversation_handoffs_core(&db.conn, conversation_id).await
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;

    fn sample_summary(id: i32, agent_type: AgentType, title: Option<&str>) -> DbConversationSummary {
        let now = Utc::now();
        DbConversationSummary {
            id,
            folder_id: 7,
            title: title.map(String::from),
            title_locked: false,
            agent_type,
            status: "completed".to_string(),
            kind: crate::db::entities::conversation::ConversationKind::Regular,
            model: Some("claude-opus-4-6".to_string()),
            git_branch: Some("fork/feat-portable-handoff".to_string()),
            external_id: Some("ext-123".to_string()),
            parent_id: None,
            message_count: 4,
            created_at: now,
            updated_at: now,
            pinned_at: None,
            origin_cwd: None,
            parent_tool_use_id: None,
            delegation_call_id: None,
            source: None,
            assistant_id: None,
            bot_uid: None,
            assistant_name: None,
            child_count: 0,
            running_child_count: 0,
            tree_updated_at: Some(now),
            tag_ids: Vec::new(),
            turn_ended_at: None,
            read_through_at: None,
        }
    }

    fn make_turn(id: &str, role: TurnRole, blocks: Vec<ContentBlock>) -> MessageTurn {
        MessageTurn {
            id: id.to_string(),
            role,
            blocks,
            timestamp: Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
            send_id: None,
            extension_appended: Vec::new(),
        }
    }

    #[test]
    fn strips_thinking_traces_and_extracts_touched_files_and_errors() {
        let summary = sample_summary(42, AgentType::ClaudeCode, Some("Refactor git index"));
        let turns = vec![
            make_turn(
                "t1",
                TurnRole::User,
                vec![ContentBlock::Text {
                    text: "Please isolate selective git commits in git_repo.rs".to_string(),
                }],
            ),
            make_turn(
                "t2",
                TurnRole::Assistant,
                vec![
                    ContentBlock::Thinking {
                        text: "SECRET_INTERNAL_REASONING_TRACE_SHOULD_BE_STRIPPED".to_string(),
                    },
                    ContentBlock::Text {
                        text: "I updated git_repo.rs and ran cargo test.".to_string(),
                    },
                    ContentBlock::ToolUse {
                        tool_use_id: Some("call-1".to_string()),
                        tool_name: "edit_file".to_string(),
                        input_preview: Some(
                            r#"{"file_path":"/repo/src-tauri/src/git_repo.rs","old":"a","new":"b"}"#
                                .to_string(),
                        ),
                        status: Some("completed".to_string()),
                        meta: None,
                    },
                    ContentBlock::ToolUse {
                        tool_use_id: Some("call-2".to_string()),
                        tool_name: "apply_patch".to_string(),
                        input_preview: Some(
                            "*** Begin Patch\n*** Update File: src/components/commit-dialog.tsx\n*** End Patch"
                                .to_string(),
                        ),
                        status: Some("completed".to_string()),
                        meta: None,
                    },
                    ContentBlock::ToolUse {
                        tool_use_id: Some("call-3".to_string()),
                        tool_name: "Bash".to_string(),
                        input_preview: Some(r#"{"command":"cargo test"}"#.to_string()),
                        status: Some("failed".to_string()),
                        meta: None,
                    },
                    ContentBlock::ToolResult {
                        tool_use_id: Some("call-3".to_string()),
                        output_preview: Some("error[E0425]: cannot find value `foo`".to_string()),
                        is_error: true,
                        agent_stats: None,
                        images: Vec::new(),
                        exit_code: Some(1),
                    },
                ],
            ),
        ];

        let preview = build_portable_handoff_preview(
            &summary,
            &turns,
            Some("/repo"),
            false,
            false,
            Some(24_000),
        );

        assert_eq!(preview.total_turns, 2);
        assert_eq!(preview.included_turns, 2);
        assert!(!preview.truncated);
        assert!(!preview
            .context_markdown
            .contains("SECRET_INTERNAL_REASONING_TRACE_SHOULD_BE_STRIPPED"));
        assert_eq!(
            preview.touched_files,
            vec![
                "src-tauri/src/git_repo.rs".to_string(),
                "src/components/commit-dialog.tsx".to_string()
            ]
        );
        assert!(preview.context_markdown.contains("## Original Request"));
        assert!(preview
            .context_markdown
            .contains("## Recent Errors & Interruptions"));
        assert!(preview.context_markdown.contains("`Bash` failed"));
    }

    #[test]
    fn chained_handoff_unwraps_prior_envelope_without_nesting_tags() {
        let first_summary = sample_summary(10, AgentType::ClaudeCode, Some("Build API"));
        let first_turns = vec![make_turn(
            "t1",
            TurnRole::User,
            vec![ContentBlock::Text {
                text: "Original user goal from session #10".to_string(),
            }],
        )];
        let first_preview =
            build_portable_handoff_preview(&first_summary, &first_turns, None, false, false, None);
        let first_envelope = format_portable_handoff_envelope(
            10,
            AgentType::ClaudeCode,
            Some("Build API"),
            &first_preview.context_markdown,
            Some("Finish the handlers in Codex"),
        );

        let second_summary = sample_summary(11, AgentType::Codex, Some("Build API"));
        let second_turns = vec![
            make_turn(
                "t1",
                TurnRole::User,
                vec![ContentBlock::Text {
                    text: first_envelope,
                }],
            ),
            make_turn(
                "t2",
                TurnRole::Assistant,
                vec![ContentBlock::Text {
                    text: "Handlers implemented and verified.".to_string(),
                }],
            ),
        ];
        let second_preview = build_portable_handoff_preview(
            &second_summary,
            &second_turns,
            None,
            false,
            false,
            None,
        );

        assert!(!second_preview
            .context_markdown
            .contains("<codeg-portable-handoff"));
        assert!(second_preview
            .context_markdown
            .contains("Original user goal from session #10"));
        assert!(second_preview
            .context_markdown
            .contains("Finish the handlers in Codex"));
    }

    #[test]
    fn enforces_character_budget_and_marks_truncation_on_long_histories() {
        let summary = sample_summary(99, AgentType::Gemini, Some("Long session"));
        let mut turns = Vec::new();
        for idx in 0..30 {
            turns.push(make_turn(
                &format!("u-{idx}"),
                TurnRole::User,
                vec![ContentBlock::Text {
                    text: format!("User prompt {idx}: {}", "x".repeat(600)),
                }],
            ));
            turns.push(make_turn(
                &format!("a-{idx}"),
                TurnRole::Assistant,
                vec![ContentBlock::Text {
                    text: format!("Assistant answer {idx}: {}", "y".repeat(900)),
                }],
            ));
        }

        let preview = build_portable_handoff_preview(
            &summary,
            &turns,
            None,
            false,
            false,
            Some(MIN_HANDOFF_BUDGET_CHARS),
        );

        assert!(preview.truncated);
        assert!(preview.included_turns < preview.total_turns);
        assert!(preview.char_count <= MIN_HANDOFF_BUDGET_CHARS + 512);
        // Newest turn must always be retained.
        assert!(preview.context_markdown.contains("Assistant answer 29:"));
    }
}
