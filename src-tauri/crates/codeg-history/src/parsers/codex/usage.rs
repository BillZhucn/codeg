//! Stream ordinary rollouts through the existing turn builder. A checkpoint
//! is a replayable sequence of accounting events, *not* a sum: a later event
//! may still change a prior turn's promotion, attribution, or completion time.
//! Nothing in it needs a prompt, tool argument/result, or reasoning text.

use super::*;
use crate::parsers::usage_cursor::{Cursor, UsageReader};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const VERSION: u8 = 1;
const MAX_EVENTS_BYTES: usize = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    version: u8,
    cursor: Cursor,
    events: Vec<String>,
    tools: Tools,
}

pub(super) struct Records {
    source: UsageReader,
    // The prefix comes either from a verified checkpoint or, on a cold
    // read, from looking ahead for a fork/subagent header.
    prefix: std::vec::IntoIter<String>,
    events: Vec<String>,
    bytes: usize,
    tools: Tools,
    checkpointable: bool,
    retry_cold: bool,
}

impl Records {
    fn open(path: &Path, checkpoint: Option<&[u8]>) -> Result<Option<Self>, ParseError> {
        let previous = checkpoint
            .and_then(|v| serde_json::from_slice::<Checkpoint>(v).ok())
            .filter(|c| c.version == VERSION);
        let mut source = UsageReader::open(path, previous.as_ref().map(|c| &c.cursor))?;
        let (prefix, tools) = match previous.filter(|_| source.resumed()) {
            Some(saved) => (saved.events, saved.tools),
            None => {
                let mut header = Vec::new();
                for line in (&mut source).lines().take(FORK_HEADER_SCAN_LINES) {
                    match line {
                        Ok(line) => header.push(line),
                        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => return Ok(None),
                        Err(e) => return Err(e.into()),
                    }
                }
                // Reference splices and replayed child prefixes are resolved
                // by the original lineage-aware reader only.
                if inherited_history_pointer(&header).is_some()
                    || extract_trim_spec_from_window(&header).is_some()
                {
                    return Ok(None);
                }
                (header, Tools::default())
            }
        };
        Ok(Some(Self {
            source,
            prefix: prefix.into_iter(),
            events: Vec::new(),
            bytes: 0,
            tools,
            checkpointable: true,
            retry_cold: false,
        }))
    }

    fn retry_without_checkpoint(&mut self) -> Result<Option<Value>, ParseError> {
        // Abort before EOF processing can load child transcripts twice.
        self.retry_cold = true;
        Err(ParseError::InvalidData("unsupported accounting projection".into()))
    }

    pub(super) fn next_value(&mut self) -> Result<Option<Value>, ParseError> {
        loop {
            let line = if let Some(line) = self.prefix.next() {
                if self.source.resumed() {
                    let value = serde_json::from_str(&line)?;
                    self.bytes += line.len();
                    self.events.push(line);
                    return Ok(Some(value));
                }
                line
            } else {
                let mut line = String::new();
                match self.source.read_line(&mut line) {
                    Ok(0) => return Ok(None),
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                        // A torn UTF-8 scalar follows the original reader's
                        // stop-at-last-valid-line rule, without a new cursor.
                        return self.retry_without_checkpoint();
                    }
                    Err(e) => return Err(e.into()),
                }
                line
            };
            if line.trim().is_empty() {
                continue;
            }
            let Ok(mut value) = serde_json::from_str::<Value>(&line) else {
                // Keep malformed records out of persistent state. They
                // interrupt item pairing but don't advance the ordinal.
                if self.source.resumed() {
                    return self.retry_without_checkpoint();
                }
                self.checkpointable = false;
                self.events.clear();
                self.tools = Tools::default();
                continue;
            };
            if self.checkpointable {
                if let Some(event) = project(&value, &mut self.tools) {
                    let row = event.to_string();
                    self.bytes += row.len();
                    if self.bytes <= MAX_EVENTS_BYTES {
                        self.events.push(row);
                    } else if !self.source.resumed() {
                        self.events.clear();
                        self.tools = Tools::default();
                        self.checkpointable = false;
                    }
                    if self.source.resumed() {
                        return Ok(Some(event));
                    }
                } else if self.source.resumed() {
                    // A new unsupported record (e.g. a shell poll) can
                    // depend on a field omitted from a cached event.
                    return self.retry_without_checkpoint();
                } else {
                    self.events.clear();
                    self.tools = Tools::default();
                    self.checkpointable = false;
                }
            }

            // Cold reads use original control flow even when a later line
            // can't be projected. Drop large inert payloads immediately.
            if value["type"] == "response_item" && value["payload"]["type"] == "reasoning" {
                if let Some(payload) = value["payload"].as_object_mut() {
                    payload.remove("encrypted_content");
                }
            }
            return Ok(Some(value));
        }
    }

    fn finish(self) -> Result<Option<Vec<u8>>, ParseError> {
        let Some(cursor) = self.source.finish()? else {
            return Ok(None);
        };
        if !self.checkpointable || self.bytes > MAX_EVENTS_BYTES {
            return Ok(None);
        }
        let state = Checkpoint {
            version: VERSION,
            cursor,
            events: self.events,
            tools: self.tools,
        };
        Ok(Some(serde_json::to_vec(&state)?))
    }
}

impl CodexParser {
    pub(super) fn read_usage(
        &self,
        id: &str,
        checkpoint: Option<&[u8]>,
    ) -> Result<(ConversationDetail, Option<Vec<u8>>), ParseError> {
        let snapshot = scan_rollout_snapshot(&self.base_dir);
        let path = snapshot.path_for_thread(id)
            .ok_or_else(|| ParseError::ConversationNotFound(id.to_owned()))?;
        let active = snapshot.complete.then_some(&snapshot);
        let candidate = if active.is_some() {
            Records::open(path, checkpoint)?
        } else {
            None
        };
        let (result, next) = match candidate {
            Some(mut input) => {
                let parsed = self.parse_records(path, id, active, Some(&mut input));
                if input.retry_cold {
                    drop(input);
                    (self.parse_records(path, id, active, None)?, None)
                } else {
                    (parsed?, input.finish()?)
                }
            }
            None => (self.parse_records(path, id, active, None)?, None),
        };
        #[cfg(unix)]
        let result = {
            let (mut detail, phase_b) = result;
            if let Some(phase_b) = phase_b {
                self.finish_deferred_phase_b(&mut detail, phase_b);
            }
            detail
        };
        Ok((result, next))
    }
}

// Tool cards can be very large. Keep their ids and block shape through
// grouping and relocation, but release the UI payloads before cloning turns.
pub(super) fn discard_previews(messages: &mut [UnifiedMessage]) {
    for message in messages {
        for block in &mut message.content {
            match block {
                ContentBlock::ToolUse { input_preview, meta, .. } => {
                    *input_preview = None;
                    *meta = None;
                }
                ContentBlock::ToolResult { output_preview, images, .. } => {
                    *output_preview = None;
                    *images = Vec::new();
                }
                _ => {}
            }
        }
    }
}

fn opaque_id(s: &str) -> String {
    // Equality is needed for call pairing, duplicate user events and
    // compaction summaries. The underlying strings are never persisted.
    format!("{:x}", Sha256::digest(s.as_bytes()))[..32].to_owned()
}

fn counters(raw: &Value) -> Value {
    let mut usage = json!({});
    for field in [
        "input_tokens",
        "output_tokens",
        "cached_input_tokens",
        "cache_write_input_tokens",
        "reasoning_output_tokens",
        "total_tokens",
    ] {
        if let Some(n) = raw[field].as_u64() {
            usage[field] = n.into();
        }
    }
    usage
}

fn count_payload(p: &Value) -> Value {
    let mut payload = json!({"type": "token_count"});
    if let Some(info) = p.get("info").filter(|info| !info.is_null()) {
        let mut counts = json!({"model_context_window": info["model_context_window"].as_u64()});
        for field in ["total_token_usage", "last_token_usage"] {
            if let Some(raw) = info.get(field) {
                counts[field] = counters(raw);
            }
        }
        payload["info"] = counts;
    }
    payload
}

// Output can arrive after a checkpoint. Preserve only the routing class of
// the call it answers. A JSON object with *sorted* ids also gives byte-stable
// checkpoints when no new data arrived.
#[derive(Default, Serialize, Deserialize)]
struct Tools {
    calls: std::collections::BTreeMap<String, Tool>,
    running: std::collections::BTreeSet<String>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
enum Tool {
    Plain,
    Script,
    Reserved,
    Spawn,
    Wait,
    List,
    Close,
}

impl Tools {
    fn project(&mut self, p: &Value, call: bool) -> Option<Value> {
        let id = call_key(
            p.get("call_id")
                .or_else(|| p.get("tool_call_id"))
                .or_else(|| p.get("id"))?
                .as_str()?,
        )?;
        if call {
            let name = p.get("name").or_else(|| p.get("tool_name"))?.as_str()?;
            // A poll can remove both cards from the transcript. A plain
            // script, including a multi-call script, always produces one
            // message pair regardless of the number of blocks inside.
            if name == "wait" {
                // Collecting a deferred script contributes no new card.
                // Other waits/polls may consolidate earlier shell cards.
                let args = parse_codex_json_arg(p)?;
                let cell = shell_session_id(args.as_object()?)?;
                if !self.running.remove(&cell)
                    || self.calls.insert(id.clone(), Tool::Script).is_some()
                {
                    return None;
                }
                return Some(json!({"type":"function_call", "name":"wait", "call_id":id,
                    "arguments":{"cell_id":cell}}));
            }
            if is_shell_session_tool(name)
                || name == codex_async_questions::TOOL_NAME
                || name == CODEX_COMPACTION_TOOL_NAME
            {
                return None;
            }
            if is_code_mode_call(name) {
                let source = p.get("input").or_else(|| p.get("arguments"))?.as_str()?;
                let script = parse_code_mode_script(source);
                if script.calls.as_deref().unwrap_or_default().iter().any(|call| {
                    is_shell_session_tool(&call.tool_name)
                        || call.tool_name == CODEX_COMPACTION_TOOL_NAME
                }) {
                    return None;
                }
            }
            let (kind, label) = match name {
                "spawn_agent" => (Tool::Spawn, name),
                "wait_agent" => (Tool::Wait, name),
                "list_agents" => (Tool::List, "wait_agent"),
                "close_agent" => (Tool::Close, name),
                _ if is_code_mode_call(name) => (Tool::Script, name),
                _ => (Tool::Plain, "tool"),
            };
            if self.calls.insert(id.clone(), kind).is_some() {
                return None;
            }
            return Some(json!({"type":"function_call", "name": label, "call_id": id}));
        }
        let mut output = json!({"type":"function_call_output", "call_id": id});
        match *self.calls.get(&id)? {
            Tool::Reserved => return None,
            Tool::Script => {
                // Only the leading line controls whether a later wait
                // collects this call. Don't clone multi-MiB script output.
                let header = first_output_line(p.get("output"));
                if !header.starts_with("Script running with cell ID") {
                    return Some(output);
                }
                let parsed = split_code_mode_output(Some(&json!(header)));
                if parsed.status == ScriptStatus::Running {
                    let cells = extract_shell_session_ids(parsed.note.as_deref()?);
                    let [cell] = cells.as_slice() else { return None };
                    if !self.running.insert(cell.clone()) {
                        return None;
                    }
                    output["output"] = json!(format!("Script running with cell ID {cell}"));
                }
            }
            Tool::Spawn => {
                if let Some(raw) = parse_codex_json_output(p) {
                    if let Some(agent) = raw["agent_id"].as_str() {
                        output["output"] = json!({"agent_id":thread_id(agent)?});
                    }
                }
            }
            Tool::List | Tool::Wait => {
                let shows_capsule = parse_codex_json_output(p).is_some_and(|v| {
                    if matches!(self.calls[&id], Tool::List) {
                        build_collab_list_input(&v).is_some()
                    } else if let Some(status) = v["status"].as_object() {
                        !status.is_empty()
                    } else {
                        native_team_wait_input(&v).is_some()
                    }
                });
                if shows_capsule {
                    output["output"] = json!({"status":{"agent":"completed"}});
                }
            }
            Tool::Plain | Tool::Close => {}
        }
        Some(output)
    }
}

// Mirrors collect_output_chunks: null parts are skipped, images keep
// their slot, and a non-text JSON part starts with a JSON token.
fn first_output_line(output: Option<&Value>) -> &str {
    let value = match output {
        Some(Value::Array(parts)) => parts.iter().find(|v| !v.is_null()),
        other => other,
    };
    let Some(v) = value else { return "" };
    let text = v.as_str().or_else(|| v["text"].as_str()).unwrap_or("");
    text.lines().next().unwrap_or_default()
}

fn call_key(id: &str) -> Option<String> {
    // Do not collapse a tool id which could alias a generated multi-call
    // block ("id#index") or a compaction divider's call/result pair.
    (!id.is_empty() && !id.contains('#') && !id.starts_with("codex-compaction-"))
        .then(|| opaque_id(id))
}

// Child ids address their own rollouts. All other tool ids are opaque.
fn thread_id(id: &str) -> Option<&str> {
    (!id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
        .then_some(id)
}

fn event_payload(p: &Value, tools: &mut Tools) -> Option<Value> {
    let kind = p["type"].as_str()?;
    if let Some(activity) = codex_subagent_activity_record(kind, p) {
        let thread = thread_id(activity.thread_id)?;
        return Some(json!({"type":"sub_agent_activity", "agent_thread_id":thread}));
    }
    match kind {
        "token_count" => Some(count_payload(p)),
        "task_started" => Some(json!({
            "type":kind,
            "model_context_window": p["model_context_window"].as_u64(),
            "turn_attribution": (!p["turn_attribution"].is_null()).then_some(true)
        })),
        "agent_reasoning" => {
            let visible = p["text"].as_str().is_some_and(|s| !s.trim().is_empty());
            Some(json!({"type":kind,"text": if visible {"."} else {""}}))
        }
        "agent_message" => {
            let text = p["message"].as_str()?;
            (!is_empty_after_display_strips(text)).then(|| json!({"type":kind,"message":opaque_id(text.trim())}))
        }
        "user_message" => {
            let text = p["message"].as_str()?;
            if contains_only_internal_frames(text)
                || text.contains("<send_user_message_question_reply>")
                || p["images"].as_array().is_some_and(|images| !images.is_empty())
            {
                return None;
            }
            let key = UserTurnFingerprint::from_event_message(p).text?;
            Some(json!({"type":kind,"message":user_key(&key)?}))
        }
        "task_complete" if codex_turn_failure(p).is_some() => None,
        "item_completed" => {
            let item = &p["item"];
            match item["type"].as_str()? {
                "McpToolCall" | "ContextCompaction" => {
                    // A script may replace its entire pair of cards with
                    // these ids. This preserves the turn layout provided
                    // they don't alias a call that needs result relocation.
                    let id = call_key(item["id"].as_str()?.trim())?;
                    if tools.calls.insert(id.clone(), Tool::Reserved).is_some() {
                        return None;
                    }
                    if item["type"] == "ContextCompaction" {
                        return Some(json!({"type":kind,"item":{"type":"ContextCompaction", "id":id}}));
                    }
                }
                "Plan" => return None,
                _ => {}
            }
            Some(json!({"type":kind}))
        }
        "context_compacted" | "task_complete" | "turn_aborted" |
        "thread_settings_applied" | "thread_name_updated" | "item_started" |
        "exec_command_begin" | "exec_command_end" | "patch_apply_begin" | "patch_apply_end" |
        "mcp_tool_call_begin" | "mcp_tool_call_end" | "web_search_begin" | "web_search_end" |
        "warning" | "error" | "model_reroute" | "turn_diff" | "plan_update" | "context_condensed" =>
            Some(json!({"type":kind})),
        _ => None,
    }
}

fn user_key(text: &str) -> Option<String> {
    let mut visible = text.to_owned();
    crate::parsers::sanitize_text(&mut visible);
    crate::parsers::take_degraded_frames(&mut visible, &mut None);
    (!visible.trim().is_empty()).then(|| opaque_id(text))
}

fn response_payload(p: &Value, tools: &mut Tools) -> Option<Value> {
    let kind = p["type"].as_str()?;
    match kind {
        "reasoning" => {
            let visible = p["summary"].as_array().is_some_and(|parts| {
                parts.iter().any(|part| {
                    part["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                })
            });
            Some(json!({"type":kind, "summary":[{"text": if visible {"."} else {""}}]}))
        }
        "message" => {
            let role = p["role"].as_str()?;
            if !matches!(role, "user" | "assistant") {
                return Some(json!({"type":"message"}));
            }
            let user = role == "user";
            if response_item_user_has_image(p) {
                return None;
            }
            let content = match extract_response_item_message_blocks(p, user) {
                None => String::new(),
                Some(blocks) => {
                    let text = first_text_block(&blocks)?;
                    if user {
                        if text.contains("<send_user_message_question_reply>") {
                            return None;
                        }
                        if is_promotable_user_text(&text) {
                            user_key(&text)?
                        } else {
                            String::new()
                        }
                    } else {
                        if proposed_plan_body(&text).is_some() || is_empty_after_display_strips(&text) {
                            return None;
                        }
                        opaque_id(text.trim())
                    }
                }
            };
            Some(json!({"type":"message","role":role,"content":content}))
        }
        "function_call" | "custom_tool_call" => tools.project(p, true),
        "function_call_output" | "custom_tool_call_output" => tools.project(p, false),
        "agent_message" | "web_search_call" | "configuration_update"
        | "local_shell_call" | "function_call_output_delta" | "compaction" => Some(json!({"type":kind})),
        _ => None,
    }
}

fn project(v: &Value, tools: &mut Tools) -> Option<Value> {
    let kind = v["type"].as_str()?;
    let p = &v["payload"];
    let timestamp = parse_codex_timestamp(v)?;
    let payload = match kind {
        // This path never resolves a fork or trims an inherited prefix.
        "session_meta" if !p["history_base"].is_null() || !p["forked_from_id"].is_null()
            || !p["subagent_history_start_ordinal"].is_null() => return None,
        "session_meta" | "token_usage_record" => Value::Null,
        "turn_context" if turn_collaboration_mode(v) == Some("plan") => return None,
        "turn_context" => json!({"model":p["model"].as_str()}),
        "event_msg" => event_payload(p, tools)?,
        "response_item" => response_payload(p, tools)?,
        "compacted" => json!({"message":codex_compacted_summary(Some(p)).map(opaque_id)}),
        _ => return None,
    };
    Some(json!({"type":kind,"timestamp":timestamp,"payload":payload}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn row(second: u32, kind: &str, payload: Value) -> String {
        let timestamp = format!("2026-11-20T10:30:{second:02}Z");
        format!("{}\n", json!({"timestamp":timestamp, "type":kind, "payload":payload}))
    }

    fn tokens(second: u32, total: u32) -> String {
        row(second, "event_msg", json!({"type":"token_count","info":{
            "model_context_window": 1000,
            "total_token_usage":{"input_tokens":total,"output_tokens":5,"cached_input_tokens":2,
                "cache_write_input_tokens":3,"total_tokens":total+5},
            "last_token_usage":{"input_tokens":8,"output_tokens":5},
            "private":"do-not-save-counter-extras"
        }}))
    }

    fn assert_same_usage(parser: &CodexParser, saved: Option<&[u8]>) -> Option<Vec<u8>> {
        let (actual, next) = parser.get_usage_conversation("thread", saved).unwrap();
        let reference = parser.get_conversation("thread").unwrap();
        assert_eq!(reference.summary.id, actual.summary.id);
        assert_eq!(reference.summary.model, actual.summary.model);
        assert_eq!(reference.turns.len(), actual.turns.len());
        for (a, b) in reference.turns.iter().zip(actual.turns.iter()) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.timestamp, b.timestamp);
            assert_eq!(a.completed_at, b.completed_at);
            assert_eq!(a.model, b.model);
            assert_eq!(a.duration_ms, b.duration_ms);
            assert_eq!(a.usage, b.usage);
        }
        assert_eq!(json!(reference.session_stats), json!(actual.session_stats));
        next
    }

    #[test]
    fn projected_usage_replays_only_metadata_and_reads_new_bytes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let initial = [
            row(0,"session_meta",json!({"id":"thread","cwd":"do-not-save-path"})),
            row(1,"event_msg",json!({"type":"task_started"})),
            row(2,"turn_context",json!({"model":"model-a","instructions":"do-not-save-instructions"})),
            row(3,"response_item",json!({"role":"user","type":"message","content":"do-not-save-prompt"})),
            row(4,"response_item",json!({"type":"reasoning","summary":[{"text":"do-not-save-summary"}],
                "encrypted_content":"x".repeat(128*1024)})),
            row(5,"response_item",json!({"type":"function_call","call_id":"do-not-save-call","name":"exec_command",
                "arguments":{"cmd":"do-not-save-args"}})),
            tokens(6, 33),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        assert!(saved.len() < 4096);
        assert!(!String::from_utf8_lossy(&saved).contains("do-not-save"));
        assert_eq!(assert_same_usage(&parser, Some(&saved)).unwrap(), saved);

        // Completion of the existing tool changes the prior turn duration.
        // A second assistant record is promoted only until its twin arrives.
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let suffix = [
            row(7,"response_item",json!({"type":"function_call_output","call_id":"do-not-save-call",
                "output":"do-not-save-output".repeat(4096)})),
            row(8,"response_item",json!({"type":"message","role":"assistant","content":"do-not-save-answer"})),
            tokens(9,50),
        ].concat();
        file.write_all(suffix.as_bytes()).unwrap();
        let mut stream = Records::open(&path, Some(&saved)).unwrap().unwrap();
        assert!(stream.source.resumed());
        let mut bytes = String::new();
        stream.source.read_to_string(&mut bytes).unwrap();
        assert_eq!(suffix, bytes);
        let next = assert_same_usage(&parser, Some(&saved)).unwrap();
        assert!(!String::from_utf8_lossy(&next).contains("do-not-save"));

        let answer = [
            row(10,"event_msg",json!({"type":"agent_message","message":"do-not-save-answer"})),
            tokens(11,50),
            row(12,"event_msg",json!({"type":"task_complete"})),
            row(13,"event_msg",json!({"type":"task_started"})),
            row(14,"turn_context",json!({"model":"model-b"})),
            row(15,"response_item",json!({"type":"message","role":"assistant","content":"handoff"})),
            tokens(16,75),
            row(17,"compacted",json!({"message":"handoff"})),
            row(18,"event_msg",json!({"type":"task_complete"})),
        ].concat();
        file.write_all(answer.as_bytes()).unwrap();
        let saved = assert_same_usage(&parser, Some(&next)).unwrap();
        let partial = tokens(19,90);
        file.write_all(&partial.as_bytes()[..12]).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_none());
        file.write_all(&partial.as_bytes()[12..]).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_some());
    }

    #[test]
    fn replay_rechecks_subagent_usage_and_unsupported_controls_fall_back() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let initial = [
            row(0,"session_meta",json!({"id":"thread"})),
            row(1,"event_msg",json!({"type":"task_started"})),
            row(2,"response_item",json!({"type":"function_call","name":"spawn_agent","call_id":"call_a"})),
            row(3,"response_item",json!({"type":"function_call_output","call_id":"call_a","output":{"agent_id":"worker"}})),
            row(4,"event_msg",json!({"type":"item_completed","item":{"type":"SubAgentActivity","agent_thread_id":"worker"}})),
            tokens(5,12),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        let child = root.path().join("rollout-2026-11-20T10-30-01-worker.jsonl");
        fs::write(child, [
            row(0,"session_meta",json!({"id":"worker","parent_thread_id":"thread"})),
            tokens(6,23)
        ].concat()).unwrap();
        assert_same_usage(&parser, Some(&saved)).unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(row(7,"response_item",json!({"type":"function_call","name":"write_stdin","call_id":"poll"})).as_bytes()).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_none());
        assert!(assert_same_usage(&parser, None).is_none());
    }

    #[test]
    fn fork_and_rewrite_never_reuse_an_ordinary_rollout_cursor() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        fs::write(&path, tokens(1,80)).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        fs::write(&path, tokens(2,1234)).unwrap();
        assert!(!Records::open(&path, Some(&saved)).unwrap().unwrap().source.resumed());
        assert_same_usage(&parser, Some(&saved)).unwrap();
        fs::write(&path, [
            row(0,"session_meta",json!({"id":"thread","history_base":{"thread_id":"base","end_ordinal_exclusive":2}})),
            tokens(3,1456),
        ].concat()).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_none());
    }

    #[test]
    fn acp_code_mode_and_pending_script_wait_replay_across_restart() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let completion = |second, item| row(second, "event_msg", json!({"type":"item_completed","item":item}));
        let initial = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started","turn_id":"turn1"})),
            row(2, "turn_context", json!({"model":"model-a","collaboration_mode":{"mode":"default"}})),
            completion(3, json!({"type":"UserMessage","content":"do-not-save-prompt"})),
            row(4, "response_item", json!({"type":"message","role":"user",
                "content":[{"type":"input_text","text":"do-not-save-prompt"}]})),
            completion(5, json!({"type":"Reasoning","id":"r1"})),
            row(6, "response_item", json!({"type":"reasoning","summary":[]})),
            row(7, "response_item", json!({"type":"custom_tool_call", "call_id":"script1",
                "name":"exec","input":"text(await tools.exec_command({cmd:'do-not-save-cmd'}))"})),
            completion(8, json!({"type":"CommandExecution","id":"command1"})),
            tokens(9, 44),
            row(10, "response_item", json!({"type":"custom_tool_call_output","call_id":"script1",
                "output":[{"type":"input_text","text":"Script running with cell ID 56\nWall time: 1\nOutput:\ndo-not-save-result"}]})),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        assert!(!String::from_utf8_lossy(&saved).contains("do-not-save"));
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let tail = [
            row(11, "response_item", json!({"type":"function_call","name":"wait",
                "call_id":"wait1","arguments":{"cell_id":"56"}})),
            row(12, "response_item", json!({"type":"function_call_output","call_id":"wait1",
                "output":"Script completed\nWall time: 1\nOutput:\ndo-not-save-chunk"})),
            row(13, "response_item", json!({"type":"custom_tool_call", "call_id":"script2",
                "name":"exec","input":"text(await tools.mcp__svc__read({}))"})),
            completion(14, json!({"type":"McpToolCall","id":"mcp1","server":"svc","tool":"read",
                "result":{"content":[{"type":"text","text":"do-not-save-result"}]}})),
            row(15, "response_item", json!({"type":"custom_tool_call_output","call_id":"script2",
                "output":"Script completed\nWall time: 1\nOutput:\n{}"})),
            tokens(16, 55),
            completion(17, json!({"type":"AgentMessage","id":"a1",
                "content":[{"type":"Text","text":"do-not-save-final"}]})),
            row(18, "response_item", json!({"type":"message","role":"assistant",
                "content":[{"type":"output_text","text":"do-not-save-final"}]})),
            tokens(19, 81),
            row(20, "event_msg", json!({"type":"task_complete","last_agent_message":"do-not-save-final"})),
        ].concat();
        file.write_all(tail.as_bytes()).unwrap();
        let next = assert_same_usage(&parser, Some(&saved)).unwrap();
        assert!(!String::from_utf8_lossy(&next).contains("do-not-save"));
        assert_eq!(assert_same_usage(&parser, Some(&next)).unwrap(), next);
    }

    #[test]
    fn broken_utf8_tail_does_not_advance_replay_state() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let initial = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            row(2, "event_msg", json!({"type":"user_message","message":"您好"})),
            row(3, "event_msg", json!({"type":"agent_message","message":"早"})),
            tokens(4, 13),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let line = row(5, "event_msg", json!({"type":"agent_message","message":"答复"}));
        let split = line.find('答').unwrap() + 1;
        file.write_all(&line.as_bytes()[..split]).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_none());
        assert!(assert_same_usage(&parser, None).is_none());
        file.write_all(&line.as_bytes()[split..]).unwrap();
        assert_same_usage(&parser, Some(&saved)).unwrap();
    }
}
