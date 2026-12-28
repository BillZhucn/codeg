//! Accounting projection for Claude Code. Resume *before* grouping: the next
//! block can still replace an earlier usage owner, close a tool turn, merge a
//! thinking fragment or rewind a branch. Never cache the display transcript.

use super::*;
use crate::parsers::{
    self, claude_rewind,
    usage_cursor::{Cursor, UsageReader},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::mem::take;

// Private resume format only. A stale version causes a cold read of the
// next changed session without invalidating unrelated usage facts.
const VERSION: u8 = 2;

// Stable equality keys only. In particular, don't store a child path, a
// user-supplied tool ID, or the prompt referenced by a record.
fn key(id: &str) -> String {
    URL_SAFE_NO_PAD.encode(&Sha256::digest(id.as_bytes())[..16])
}

#[derive(Serialize, Deserialize, Default)]
struct State {
    version: u8,
    cursor: Option<Cursor>,
    nodes: Vec<Option<claude_rewind::Node<'static>>>,
    children: BTreeMap<String, Child>,
    // Structural blocks only (see project). Sorted maps keep a no-op resume
    // byte-for-byte stable across processes.
    messages: Vec<UnifiedMessage>,
    // A missing stored completion normally means the opening timestamp.
    // Keep genuine missing values distinct from this common case.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    missing_ends: Vec<usize>,
    seen_delta: BTreeSet<String>,
    owners: BTreeMap<String, usize>,
    pending_assistant: Option<String>,
    open_goal: bool,
    prompt_slot: Option<usize>,
    summary_slot: Option<usize>,
    starts: Vec<DateTime<Utc>>,
    first: Option<DateTime<Utc>>,
    last: Option<DateTime<Utc>>,
    model: Option<String>,
}

impl State {
    // Branch parsing and the message accumulator normally see the same
    // UUIDs. Store only the symmetric difference. The parsers can disagree
    // on malformed records, so deriving the set from edges alone is unsafe.
    fn branch_ids(&self) -> HashSet<String> {
        self.nodes
            .iter()
            .flatten()
            .map(|node| node.uuid.to_string())
            .collect()
    }

    fn take_messages(&mut self) -> Vec<UnifiedMessage> {
        let mut messages = take(&mut self.messages);
        for msg in &mut messages {
            msg.completed_at.get_or_insert(msg.timestamp);
        }
        for idx in take(&mut self.missing_ends) {
            if let Some(msg) = messages.get_mut(idx) {
                msg.completed_at = None;
            }
        }
        messages
    }

    fn resume(&mut self, path: &Path) -> ClaudeRecordAccumulator {
        let mut acc = ClaudeRecordAccumulator::new(path.to_owned());
        acc.messages = self.take_messages();
        acc.seen_record_uuids = self.branch_ids();
        for id in take(&mut self.seen_delta) {
            if !acc.seen_record_uuids.remove(&id) {
                acc.seen_record_uuids.insert(id);
            }
        }
        acc.usage_owner_by_message_id = take(&mut self.owners).into_iter().collect();
        acc.pending_assistant_message_id = self.pending_assistant.take();
        acc.open_goal = self.open_goal.then(String::new);
        acc.compaction_prompt_slot = self.prompt_slot;
        acc.compaction_summary_slot = self.summary_slot;
        acc.turn_starts = take(&mut self.starts);
        acc.first_timestamp = self.first;
        acc.last_timestamp = self.last;
        acc.model = self.model.take();
        acc
    }

    fn capture(&mut self, acc: ClaudeRecordAccumulator) {
        self.version = VERSION;
        self.messages = acc.messages;
        for (idx, msg) in self.messages.iter_mut().enumerate() {
            if msg.completed_at.is_none() {
                self.missing_ends.push(idx);
            } else if msg.completed_at == Some(msg.timestamp) {
                msg.completed_at = None;
            }
        }
        self.seen_delta = self
            .branch_ids()
            .symmetric_difference(&acc.seen_record_uuids)
            .cloned()
            .collect();
        self.owners = acc.usage_owner_by_message_id.into_iter().collect();
        self.pending_assistant = acc.pending_assistant_message_id;
        self.open_goal = acc.open_goal.is_some();
        self.prompt_slot = acc.compaction_prompt_slot;
        self.summary_slot = acc.compaction_summary_slot;
        self.starts = acc.turn_starts;
        self.first = acc.first_timestamp;
        self.last = acc.last_timestamp;
        self.model = acc.model;
    }
}

// Keep the shape consulted by group_into_turns, relocation, duration and
// context-window accounting. A nonblank placeholder also lets RouteSanitized
// distinguish a real user turn from one containing only transport frames.
fn project(message: &mut UnifiedMessage) {
    message.id.clear();
    message.agent_message_id = None;
    for block in &mut message.content {
        *block = match block {
            ContentBlock::Thinking { .. } => ContentBlock::Thinking { text: String::new() },
            ContentBlock::ToolUse { tool_use_id, meta, .. } => {
                let marker = meta.as_ref().and_then(|m| m.get("contextCompaction"));
                let post = marker.and_then(|m| m.get("postTokens")).and_then(Value::as_u64);
                ContentBlock::ToolUse {
                    tool_use_id: tool_use_id.take(),
                    tool_name: if marker.is_some() {
                        "context_compaction".into()
                    } else {
                        String::new()
                    },
                    input_preview: None,
                    status: None,
                    meta: marker.map(|_| {
                        serde_json::json!({"contextCompaction":{"postTokens":post}})
                    }),
                }
            }
            ContentBlock::ToolResult { tool_use_id, .. } => ContentBlock::ToolResult {
                tool_use_id: tool_use_id.take(),
                output_preview: None,
                is_error: false,
                agent_stats: None,
                images: Vec::new(),
                exit_code: None,
            },
            ContentBlock::Text { text } if matches!(message.role, MessageRole::User) => {
                parsers::sanitize_text(text);
                parsers::take_degraded_frames(text, &mut None);
                ContentBlock::Text {
                    text: if text.trim().is_empty() { String::new() } else { ".".into() },
                }
            }
            _ => ContentBlock::Text { text: ".".into() },
        };
    }
}

fn opaque(value: Option<&mut Value>) {
    if let Some(Value::String(id)) = value {
        if !id.is_empty() {
            *id = key(id);
        }
    }
}

fn feed(acc: &mut ClaudeRecordAccumulator, mut record: Value) {
    // Skip patch reconstruction, agent cards, companion-link extraction and
    // copying unbounded tool outputs. Task billing comes from the separate
    // subagent transcripts, never from the toolUseResult display payload.
    if let Some(obj) = record.as_object_mut() {
        obj.remove("toolUseResult");
    }
    opaque(record.get_mut("uuid"));
    opaque(record.pointer_mut("/message/id"));
    for field in ["/message/content", "/attachment/prompt"] {
        let Some(blocks) = record.pointer_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        for block in blocks {
            let Some(obj) = block.as_object_mut() else {
                continue;
            };
            match obj.get("type").and_then(Value::as_str) {
                Some("tool_use" | "server_tool_use") => {
                    obj.remove("input");
                    opaque(obj.get_mut("id"));
                }
                Some("tool_result" | "server_tool_result" | "advisor_tool_result") => {
                    obj.remove("content");
                    opaque(obj.get_mut("tool_use_id"));
                }
                _ => {}
            }
        }
    }
    let len = acc.messages.len();
    acc.feed_value(record);
    // New messages and a possible merge into the trailing thinking block.
    // An inserted /compact prompt can also land two places from the end.
    for message in &mut acc.messages[len.saturating_sub(2)..] {
        project(message);
    }
    acc.background_notifications.clear();
}

#[derive(Serialize, Deserialize, Default)]
struct Child {
    cursor: Option<Cursor>,
    started_at: Option<DateTime<Utc>>,
    owners: BTreeMap<String, TurnUsage>,
}

impl Child {
    fn read(mut self, path: &Path) -> Result<Self, ParseError> {
        let mut input = UsageReader::open(path, self.cursor.as_ref())?;
        if !input.resumed() {
            self = Self::default();
        }
        let mut owners = self.owners.into_iter().collect::<HashMap<_, _>>();
        for line in (&mut input).split(b'\n') {
            #[cfg(test)]
            RECORDS.set(RECORDS.get() + 1);
            let Ok(value) = serde_json::from_slice::<Value>(&line?) else {
                continue;
            };
            let kind = value.get("type").and_then(Value::as_str);
            if kind == Some("user") && is_fork_directive_record(&value) {
                owners.clear();
                self.started_at = None;
            }
            if self.started_at.is_none() {
                self.started_at = parse_timestamp(&value);
            }
            if kind == Some("assistant") {
                record_subagent_usage(&mut owners, &value, |id| key(&id));
            }
        }
        self.cursor = input.finish()?;
        self.owners = owners.into_iter().collect();
        Ok(self)
    }
}

// Counts JSONL records decoded for accounting, excluding rollover discovery
// (which retains its bounded tail probe) and cursor verification samples.
#[cfg(test)]
thread_local! {
    static RECORDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(super) fn read(
    parser: &ClaudeParser,
    path: &Path,
    id: &str,
    checkpoint: Option<&[u8]>,
) -> Result<(ConversationDetail, Option<Vec<u8>>), ParseError> {
    let full = || parser.parse_conversation_detail(path, id).map(|d| (d, None));
    let rewind = path.with_extension("").join("rewind.json");
    if rewind.try_exists()? {
        return full();
    }

    let mut state = checkpoint
        .and_then(|data| serde_json::from_slice::<State>(data).ok())
        .filter(|s| s.version == VERSION)
        .unwrap_or_default();
    let mut input = UsageReader::open(path, state.cursor.as_ref())?;
    if !input.resumed() {
        state = State::default();
    }
    let mut acc = state.resume(path);
    let mut stable_timestamps = true;
    let mut buf = Vec::new();
    loop {
        buf.clear();
        if input.read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        #[cfg(test)]
        RECORDS.set(RECORDS.get() + 1);
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        // Only relative order between branch nodes matters for the rewind
        // predicate. Lines without an edge need no saved position.
        if let Some(node) = claude_rewind::usage_node(line, key) {
            state.nodes.push(Some(node));
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match record.get("type").and_then(Value::as_str) {
            // Legacy tool records match previous calls by their display names.
            Some("tool_use" | "tool_result") => return full(),
            Some("user" | "assistant" | "attachment") => {
                stable_timestamps &= parse_timestamp(&record).is_some();
            }
            Some("system")
                if record.get("subtype").and_then(Value::as_str) == Some("compact_boundary") =>
            {
                stable_timestamps &= parse_timestamp(&record).is_some();
            }
            _ => {}
        }
        feed(&mut acc, record);
    }
    state.cursor = input.finish()?;
    drop(buf);
    // A new sibling can invalidate an arbitrary earlier subtree, including
    // messages with a duplicate uuid. Only the reference parse has their text.
    if claude_rewind::rewound_nodes(&state.nodes, None).is_some() || rewind.try_exists()? {
        drop((state, acc));
        return full();
    }
    // Don't persist prompts or a goal waiting to open at a future reply.
    let save = state.cursor.is_some()
        && stable_timestamps
        && acc.pending_command.is_none()
        && acc.pending_goal_open.is_none();
    if acc.pending_goal_open.is_some() {
        release_pending_goal(
            &mut acc.messages,
            &mut acc.pending_goal_open,
            &mut acc.open_goal,
        );
        if let Some(message) = acc.messages.last_mut() {
            project(message);
        }
    }
    let starts = acc.chronological_turn_starts();
    state.capture(acc);

    // Re-enumerate on every sync. Deleted children lose their contribution;
    // the shared reader independently verifies each surviving file's prefix.
    let mut children = BTreeMap::new();
    let mut extras = Vec::new();
    for child in parsers::subagent_transcript_paths_checked(path).map_err(|e| e.into_io_error())? {
        let name = URL_SAFE_NO_PAD.encode(Sha256::digest(child.as_os_str().as_encoded_bytes()));
        let source = state.children.remove(&name).unwrap_or_default().read(&child)?;
        if let Some(usage) = sum_subagent_usage(source.owners.values().cloned()) {
            extras.push((source.started_at, usage));
        }
        if source.cursor.is_some() {
            children.insert(name, source);
        }
    }
    state.children = children;
    let next = if save {
        serde_json::to_vec(&state).ok()
    } else {
        None
    };

    let mut turns = group_into_turns(state.take_messages());
    parsers::relocate_orphaned_tool_results(&mut turns);
    parsers::backfill_turn_durations(&mut turns, &starts);
    let used = latest_claude_context_window_used_tokens(&turns);
    let max = claude_context_window_max_tokens_for_model(state.model.as_deref());
    for (at, usage) in extras {
        add_usage_to_turn_current_at(&mut turns, at, &usage);
    }
    let session_stats = parsers::merge_context_window_stats(
        parsers::compute_session_stats(&turns),
        used,
        max,
    );
    let summary = ConversationSummary {
        id: id.to_owned(),
        agent_type: AgentType::ClaudeCode,
        folder_path: None,
        folder_name: None,
        title: None,
        started_at: state.first.unwrap_or_else(Utc::now),
        ended_at: state.last,
        message_count: parsers::message_turn_count(&turns),
        model: state.model,
        git_branch: None,
        parent_id: None,
        parent_tool_use_id: None,
        delegation_call_id: None,
        external_session_kind: None,
    };
    let detail = ConversationDetail {
        summary,
        turns,
        session_stats,
        transcript_watermark: None,
        synthetic_timestamp_turn_ids: Vec::new(),
    };
    Ok((detail, next))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn append(path: &Path, rows: &[Value]) {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for row in rows {
            writeln!(file, "{row}").unwrap();
        }
    }

    fn fixture() -> (tempfile::TempDir, ClaudeParser, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("private-project");
        fs::create_dir(&project).unwrap();
        let parser = ClaudeParser::with_base_dir(root.path().to_owned());
        (root, parser, project.join("session.jsonl"))
    }

    fn prompt(uuid: &str, parent: &str) -> Value {
        json!({
            "type":"user", "uuid":uuid, "parentUuid":parent,
            "timestamp":"2025-01-01T00:00:00Z", "message":{"content":"SECRET PROMPT"}
        })
    }

    fn reply(uuid: &str, parent: &str, id: &str, input: u64) -> Value {
        json!({
            "type":"assistant", "uuid":uuid, "parentUuid":parent,
            "timestamp":"2025-01-01T00:00:01Z",
            "message":{"id":id,"model":"claude-opus-4-7",
                "content":[{"type":"thinking","thinking":"SECRET THOUGHT"}],
                "usage":{"input_tokens":input,"output_tokens":9,
                         "cache_creation_input_tokens":2,"cache_read_input_tokens":11}}
        })
    }

    fn amounts(detail: &ConversationDetail) -> Value {
        let turns = detail.turns.iter().map(|turn| {
            json!([turn.id, turn.role, turn.timestamp, turn.completed_at,
                   turn.usage, turn.model, turn.duration_ms])
        }).collect::<Vec<_>>();
        json!([detail.summary.id, detail.summary.model, detail.session_stats, turns])
    }

    // The reference parser is intentionally independent of checkpoint loading.
    fn compare(parser: &ClaudeParser, saved: Option<&[u8]>) -> Option<Vec<u8>> {
        RECORDS.set(0);
        let (actual, next) = parser.get_usage_conversation("session", saved).unwrap();
        let reference = parser.get_conversation("session").unwrap();
        assert_eq!(amounts(&actual), amounts(&reference));
        if let Some(bytes) = &next {
            let text = std::str::from_utf8(bytes).unwrap();
            assert!(!text.contains("SECRET"));
            assert!(!text.contains("private-project"));
        }
        next
    }

    #[test]
    fn compact_state_reconstructs_seen_ids_and_only_saves_exceptional_ends() {
        let (_root, parser, path) = fixture();
        // This shape is fine for the accumulator but not the rewind pass.
        let mut malformed = reply("odd", "u", "first", 11);
        malformed["isMeta"] = json!("invalid-boolean");
        append(&path, &[prompt("u", "root"), malformed]);
        let saved = compare(&parser, None).unwrap();
        let mut state: State = serde_json::from_slice(&saved).unwrap();
        assert_eq!(state.seen_delta, BTreeSet::from([key("odd")]));
        assert!(state.messages.iter().all(|m| m.completed_at.is_none()));
        state.version -= 1;
        let old = serde_json::to_vec(&state).unwrap();
        compare(&parser, Some(&old)).unwrap();
        assert_eq!(RECORDS.get(), 2);

        let mut fragment = reply("second", "odd", "first", 14);
        fragment["timestamp"] = json!("2025-01-01T00:00:03.123456789Z");
        append(&path, &[reply("odd", "u", "replayed", 999), fragment]);
        let next = compare(&parser, Some(&saved)).unwrap();
        assert_eq!(RECORDS.get(), 2);
        let state: State = serde_json::from_slice(&next).unwrap();
        assert!(state.seen_delta.is_empty());
        assert!(state.messages.last().unwrap().completed_at.is_some());
        assert_eq!(compare(&parser, Some(&next)).unwrap(), next);
    }

    #[test]
    fn pending_goal_never_saves_its_body_and_open_goal_survives_resume() {
        let (_root, parser, path) = fixture();
        let mut goal = json!({
            "type":"attachment", "timestamp":"2025-01-01T00:00:00Z",
            "attachment":{"type":"goal_status", "sentinel":true, "condition":"SECRET GOAL"}
        });
        append(&path, std::slice::from_ref(&goal));
        assert!(compare(&parser, None).is_none());
        append(&path, &[reply("a", "root", "first", 11)]);
        let saved = compare(&parser, None).unwrap();
        goal["attachment"]["sentinel"] = json!(false);
        append(&path, &[goal, reply("b", "a", "second", 12)]);
        compare(&parser, Some(&saved)).unwrap();
        assert_eq!(RECORDS.get(), 2);
    }

    #[test]
    fn resumes_before_grouping_and_retains_no_prompt_or_tool_output() {
        let (_root, parser, path) = fixture();
        append(&path, &[prompt("u", "root"), reply("a", "u", "SECRET CALL", 1)]);
        let first = compare(&parser, None).unwrap();
        let mut tool = reply("t", "b", "SECRET CALL", 30);
        tool["message"]["content"] = json!([
            {"type":"tool_use","id":"SECRET TOOL","name":"Bash","input":{"command":"SECRET"}}
        ]);
        let result = json!({
            "type":"user", "uuid":"r", "parentUuid":"t", "timestamp":"2025-01-01T00:00:05Z",
            "message":{"content":[{"type":"tool_result","tool_use_id":"SECRET TOOL",
                "content":"SECRET OUTPUT".repeat(10000)}]},
            "toolUseResult":{"structuredPatch":[]}
        });
        append(&path, &[
            reply("b","a","SECRET CALL", 3), tool, result,
            reply("a","u","SECRET CALL", 9999), // replay of an existing record
        ]);
        let second = compare(&parser, Some(&first)).unwrap();
        assert_eq!(RECORDS.get(), 4);
        assert!(second.len() < 16 * 1024);
        let same = compare(&parser, Some(&second)).unwrap();
        assert_eq!(RECORDS.get(), 0);
        assert_eq!(second, same);
    }

    #[test]
    fn child_fork_and_child_only_append_are_applied_once() {
        let (_root, parser, path) = fixture();
        append(&path, &[prompt("u","root"), reply("a","u","first",11)]);
        let dir = path.with_extension("").join("subagents/workflows/run");
        fs::create_dir_all(&dir).unwrap();
        let child = dir.join("agent-SECRET.jsonl");
        append(&child, &[
            reply("base", "root", "inherited", 999),
            json!({"type":"user","timestamp":"2025-01-01T00:00:02Z",
                "message":{"content":[{"type":"text","text":"<fork-boilerplate>SECRET"}]}}),
            reply("b","root","SECRET CHILD",2),
        ]);
        let first = compare(&parser, None).unwrap();
        append(&child, &[reply("c","b","SECRET CHILD",20)]);
        let second = compare(&parser, Some(&first)).unwrap();
        assert_eq!(RECORDS.get(), 1);
        fs::remove_file(&child).unwrap();
        compare(&parser, Some(&second)).unwrap();
        assert_eq!(RECORDS.get(), 0);
    }

    #[test]
    fn compaction_across_a_checkpoint_preserves_positions_and_elapsed_time() {
        let (_root, parser, path) = fixture();
        append(&path, &[
            prompt("u", "root"),
            reply("a", "u", "first", 10),
            json!({"type":"system","subtype":"compact_boundary","uuid":"divider",
                "timestamp":"2025-01-01T00:00:03Z","compactMetadata":{"postTokens":77}}),
        ]);
        let saved = compare(&parser, None).unwrap();
        append(&path, &[
            json!({"type":"user","timestamp":"2025-01-01T00:00:04Z",
                "message":{"content":format!("{CONTEXT_CONTINUATION_PREFIX} SECRET")}}),
            json!({"type":"user","timestamp":"2025-01-01T00:00:05Z",
                "message":{"content":"<command-name>/compact</command-name>"}}),
            reply("b", "divider", "second", 20),
            json!({"type":"system","subtype":"turn_duration","durationMs":812}),
        ]);
        compare(&parser, Some(&saved)).unwrap();
        assert_eq!(RECORDS.get(), 4);
    }

    #[test]
    fn branch_and_explicit_rewinds_fall_back_to_reference() {
        let (_root, parser, path) = fixture();
        append(&path, &[
            prompt("u","root"), reply("a","u","first",1),
            prompt("old","a"), reply("abandoned","old","abandoned",200),
        ]);
        let saved = compare(&parser, None).unwrap();
        let dir = path.with_extension("");
        fs::create_dir(&dir).unwrap();
        let rewind = dir.join("rewind.json");
        fs::write(&rewind, r#"{"droppedPromptUuid":"old"}"#).unwrap();
        assert!(compare(&parser, Some(&saved)).is_none());
        fs::remove_file(&rewind).unwrap();
        append(&path, &[prompt("replacement","a"), reply("new","replacement","new",3)]);
        assert!(compare(&parser, Some(&saved)).is_none());
    }

    #[test]
    fn incomplete_tail_replacement_and_clear_rollover_do_not_reuse_old_usage() {
        let (_root, parser, path) = fixture();
        append(&path, &[prompt("u","root"), reply("a","u","first",10)]);
        let first = compare(&parser, None).unwrap();
        fs::OpenOptions::new().append(true).open(&path).unwrap()
            .write_all(br#"{"type":"assistant""#).unwrap();
        assert!(compare(&parser, Some(&first)).is_none());
        fs::write(&path, "").unwrap();
        append(&path, &[reply("different","root","only",4)]);
        let replaced = compare(&parser, Some(&first)).unwrap();
        let next = path.with_file_name("next.jsonl");
        append(&next, &[
            json!({"type":"user","timestamp":"2025-01-01T00:00:02Z",
                "message":{"content":"<command-name>/clear</command-name>"}}),
            prompt("v","root"), reply("b","v","new",7),
        ]);
        compare(&parser, Some(&replaced)).unwrap();
        assert_eq!(RECORDS.get(), 3);
    }
}
