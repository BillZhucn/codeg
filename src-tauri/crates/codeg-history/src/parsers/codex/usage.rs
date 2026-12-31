//! Stream ordinary rollouts through the existing turn builder. A checkpoint
//! is a replayable sequence of accounting events, *not* a sum: a later event
//! may still change a prior turn's promotion, attribution, or completion time.
//! Nothing in it needs a prompt, tool argument/result, or reasoning text.

use super::*;
use crate::parsers::usage_cursor::{Cursor, UsageReader};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const VERSION: u8 = 2;
const MAX_EVENTS_BYTES: usize = 12 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    version: u8,
    cursor: Cursor,
    #[serde(default)]
    fork: fork_usage::Fork,
    events: Vec<String>,
    tools: Tools,
    shell: Shell,
}

pub(super) struct Records {
    source: UsageReader,
    fork: fork_usage::Fork,
    index: usize,
    // The prefix comes either from a verified checkpoint or, on a cold
    // read, from looking ahead for a fork/subagent header.
    prefix: std::vec::IntoIter<String>,
    events: Vec<String>,
    bytes: usize,
    tools: Tools,
    shell: Shell,
    checkpointable: bool,
    retry_cold: bool,
}

impl Records {
    #[cfg(test)]
    fn open(path: &Path, checkpoint: Option<&[u8]>) -> Result<Option<Self>, ParseError> {
        Self::open_in(path, checkpoint, &scan_rollouts(path.parent().unwrap(), true))
    }

    fn open_in(
        path: &Path,
        checkpoint: Option<&[u8]>,
        snapshot: &RolloutSnapshot,
    ) -> Result<Option<Self>, ParseError> {
        // Compressed archives are immutable snapshots. Their byte
        // offsets cannot address decompressed JSONL records.
        let checkpointable = !is_packed(path);
        let previous = checkpoint
            .filter(|_| checkpointable)
            .and_then(|v| serde_json::from_slice::<Checkpoint>(v).ok())
            .filter(|c| c.version == VERSION);
        let mut source = UsageReader::open(path, previous.as_ref().map(|c| &c.cursor))?;
        let (prefix, tools, shell, fork) = match previous.filter(|_| source.resumed()) {
            Some(saved) => {
                // An answer to an open script can require its exact source.
                // Rebuild once on extension and allow the next checkpoint
                // to resume normally once this script has completed.
                if !saved.fork.valid(snapshot)?
                    || (saved.shell.partial && !source.fill_buf()?.is_empty())
                {
                    drop(source);
                    return Self::open_in(path, None, snapshot);
                }
                (saved.events, saved.tools, saved.shell, saved.fork)
            }
            None => {
                let mut header = Vec::new();
                for line in (&mut source).lines().take(FORK_HEADER_SCAN_LINES) {
                    match line {
                        Ok(line) => header.push(line),
                        Err(e) if checkpointable && e.kind() == std::io::ErrorKind::InvalidData => {
                            return Ok(None);
                        }
                        Err(e) => return Err(e.into()),
                    }
                }
                if extract_trim_spec_from_window(&header).is_some() {
                    return Ok(None);
                }
                let (fork, header) = if inherited_history_pointer(&header).is_some() {
                    let Some(pair) = fork_usage::Fork::open(path, header, snapshot)? else {
                        return Ok(None);
                    };
                    pair
                } else {
                    (fork_usage::Fork::default(), header)
                };
                (header, Tools::default(), Shell::default(), fork)
            }
        };
        Ok(Some(Self {
            source,
            fork,
            index: 0,
            prefix: prefix.into_iter(),
            events: Vec::new(),
            bytes: 0,
            tools,
            shell,
            checkpointable,
            retry_cold: false,
        }))
    }

    fn retry_without_checkpoint(&mut self) -> Result<Option<Value>, ParseError> {
        // Abort before EOF processing can load child transcripts twice.
        self.retry_cold = true;
        Err(ParseError::InvalidData("unsupported accounting projection".into()))
    }

    pub(super) fn next_value(&mut self) -> Result<Option<(Value, bool)>, ParseError> {
        let Some(value) = self.read_value()? else {
            return Ok(None);
        };
        let inherited = self.fork.inherited(self.index);
        self.index += 1;
        Ok(Some((value, inherited)))
    }

    fn read_value(&mut self) -> Result<Option<Value>, ParseError> {
        loop {
            let from_source = self.prefix.as_slice().is_empty();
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
                    Err(e) if !self.source.is_packed() && e.kind() == std::io::ErrorKind::InvalidData => {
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
                if self.source.is_packed() {
                    return Err(ParseError::InvalidData("malformed archived Codex record".into()));
                }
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
            // A cursor can predate the very first header (the file was
            // still being created). A later lineage marker needs the
            // original look-ahead and a fresh accounting of the base.
            if from_source && self.source.resumed() && value["type"] == "session_meta" {
                let header = &value["payload"];
                if !header["history_base"].is_null()
                    || !header["forked_from_id"].is_null()
                    || !header["subagent_history_start_ordinal"].is_null()
                {
                    return self.retry_without_checkpoint();
                }
            }
            if from_source && self.fork.is_fork() && !self.fork.accept(&value) {
                continue;
            }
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
                        // New shell events must follow the native parser:
                        // only its actual decomposition knows which polls
                        // fold. Match ids against the projected prefix.
                        if let Some(id) = event["payload"]["call_id"].as_str() {
                            if matches!(self.tools.calls.get(id), Some(Tool::Script | Tool::Shell)) {
                                value["payload"]["call_id"] = json!(id);
                                return Ok(Some(value));
                            }
                        }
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

    fn finish(self, previous: Option<&[u8]>) -> Result<Option<Vec<u8>>, ParseError> {
        let recent = self.source.recent_prefix(
            previous.map_or(0, <[u8]>::len),
            self.shell.partial,
        );
        let Some(cursor) = self.source.finish()? else {
            return Ok(None);
        };
        if !self.checkpointable || self.bytes > MAX_EVENTS_BYTES {
            return Ok(None);
        }
        // Reuse the exact verified prefix bytes. Even when later records
        // change a prior turn, this is safe: they are replayed, never added
        // on top of the previous totals. A truncated or replaced file can't
        // take this branch, nor can an unterminated record advance a cursor.
        if recent {
            if let Some(saved) = previous {
                return Ok(Some(saved.to_vec()));
            }
        }
        let state = Checkpoint {
            version: VERSION,
            cursor,
            fork: self.fork,
            events: self.events,
            tools: self.tools,
            shell: self.shell,
        };
        Ok(Some(serde_json::to_vec(&state)?))
    }
}


// Output may determine that the command and its poll share the same
// display card. Keep the native parser's decision rather than trying to
// reconstruct shell commands from a redacted script.
#[derive(Default, Serialize, Deserialize)]
struct Shell {
    aliases: std::collections::BTreeMap<String, String>,
    folds: std::collections::BTreeMap<String, String>,
    partial: bool,
}

impl Records {
    pub(super) fn restore_shell(
        &self,
        sessions: &mut HashMap<String, ShellSession>,
        polls: &mut HashMap<String, String>,
    ) {
        for (cell, origin) in &self.shell.aliases {
            sessions.insert(cell.clone(), ShellSession {
                command: String::new(),
                card: origin.clone(),
                origin: Some(origin.clone()),
            });
        }
        polls.extend(self.shell.folds.clone());
    }

    pub(super) fn capture_shell(
        &mut self,
        messages: &[UnifiedMessage],
        sessions: &HashMap<String, ShellSession>,
        polls: &HashMap<String, String>,
        partial: bool,
    ) {
        let partial = partial || !self.tools.pending_polls.is_empty();
        if !self.checkpointable || (sessions.is_empty() && polls.is_empty() && !partial) {
            return;
        }
        let resumed = self.source.resumed();
        // A code-mode script has one use/result MESSAGE even when the
        // native reader splits each into several blocks ("id#index").
        // Replay has just one block. It disappears only if all did.
        let key = |id: &str| {
            let root = id.split_once('#').map_or(id, |(base, _)| base);
            if resumed { root.to_owned() } else { opaque_id(root) }
        };
        let results: HashSet<&str> = messages.iter()
            .flat_map(|m| &m.content)
            .filter_map(|block| match block {
                ContentBlock::ToolResult { tool_use_id: Some(id), .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        // fold_shell_session_polls ignores an origin that re-decomposed
        // out of existence, or which is itself a poll.
        let live = |origin: &str| results.contains(origin) && !polls.contains_key(origin);
        let mut shell = Shell { partial, ..Shell::default() };
        if !polls.is_empty() {
            let mut kept = HashSet::new();
            for id in &results {
                if let Some(origin) = polls.get(*id).filter(|id| live(id)) {
                    shell.folds.insert(key(id), key(origin));
                } else {
                    kept.insert(key(id));
                }
            }
            shell.folds.retain(|id, _| !kept.contains(id));
        }
        let mut origins = HashMap::new();
        for (cell, session) in sessions {
            let Some(origin) = session.origin.as_deref().filter(|id| live(id)) else {
                continue;
            };
            // Two active shell commands from one script must not share
            // a synthetic origin: cancelling a poll on one would close both.
            let root = key(origin);
            if cell.len() > 64 || !cell.bytes().all(|b| b.is_ascii_hexdigit())
                || origins.insert(root.clone(), origin).is_some_and(|old| old != origin)
            {
                self.checkpointable = false;
                return;
            }
            shell.aliases.insert(cell.clone(), root);
        }
        self.shell = shell;
    }
}

impl CodexParser {
    pub(super) fn read_usage(
        &self,
        id: &str,
        checkpoint: Option<&[u8]>,
        mut workers: Option<&mut worker_cache::Workers>,
    ) -> Result<(ConversationDetail, Option<Vec<u8>>), ParseError> {
        let snapshot = self.usage_snapshot()?;
        let path = snapshot.path_for_thread(id)
            .ok_or_else(|| ParseError::ConversationNotFound(id.to_owned()))?;
        let active = snapshot.complete.then_some(snapshot.as_ref());
        let candidate = if active.is_some() {
            Records::open_in(path, checkpoint, &snapshot)?
        } else {
            None
        };
        let (result, next) = match candidate {
            Some(mut input) => {
                let parsed = self.parse_records(path, id, active, Some(&mut input), workers.as_deref_mut());
                if input.retry_cold {
                    drop(input);
                    (self.parse_records(path, id, active, None, workers)?, None)
                } else {
                    (parsed?, input.finish(checkpoint)?)
                }
            }
            None => (self.parse_records(path, id, active, None, workers)?, None),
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
    pending_scripts: std::collections::BTreeSet<String>,
    pending_polls: std::collections::BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
enum Tool {
    Plain,
    DirectMcp,
    Script,
    Shell,
    Reserved,
    // Old count-only questions cannot verify the titles. Their numeric
    // payload fails to deserialize, so only those checkpoints rebuild.
    Question(Vec<String>),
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
            if is_shell_session_tool(name) {
                let args = parse_codex_json_arg(p)?;
                let cell = shell_session_id(args.as_object()?)?;
                if name == "wait" && self.running.remove(&cell) {
                    // A deferred script's wait produces no card at all.
                    if self.calls.insert(id.clone(), Tool::Script).is_some() {
                        return None;
                    }
                    self.pending_scripts.insert(id.clone());
                    return Some(json!({"type":"function_call", "name":"wait", "call_id":id,
                        "arguments":{"cell_id":cell}}));
                }
                if self.calls.insert(id.clone(), Tool::Shell).is_some() {
                    return None;
                }
                self.pending_polls.insert(id.clone());
                return Some(json!({"type":"function_call","name":"tool","call_id":id}));
            }
            if matches!(name, "exec_command" | "shell" | "shell_command") {
                let args = parse_codex_json_arg(p);
                let command = if name == "exec_command" {
                    args.as_ref().and_then(|a| a["cmd"].as_str()).is_some_and(|s| !s.trim().is_empty())
                } else {
                    args.as_ref().and_then(extract_codex_command_field).is_some()
                };
                if self.calls.insert(id.clone(), Tool::Shell).is_some() {
                    return None;
                }
                // Preserve command existence (for session announcements),
                // not its contents, if output lands after the checkpoint.
                return Some(json!({"type":"function_call", "name":"exec_command",
                    "call_id":id, "arguments":{"cmd":command.then_some(".")}}));
            }
            if name == codex_async_questions::TOOL_NAME {
                // Keep title fingerprints in form order to validate late
                // answers. One dummy question suffices for turn replay.
                let args = parse_codex_json_arg(p)?;
                let call = AsyncQuestionCall::from_arguments(&args)?;
                let titles = call.titles().map(opaque_id).collect();
                if self.calls.insert(id.clone(), Tool::Question(titles)).is_some() {
                    return None;
                }
                return Some(json!({
                    "type":"function_call", "name":name, "call_id":id,
                    "arguments":{"questions":[{"title":"."}]}
                }));
            }
            if name == CODEX_COMPACTION_TOOL_NAME {
                return None;
            }
            if is_code_mode_call(name) {
                let source = p.get("input").or_else(|| p.get("arguments"))?.as_str()?;
                let script = parse_code_mode_script(source);
                if script.calls.as_deref().unwrap_or_default().iter()
                    .any(|call| call.tool_name == CODEX_COMPACTION_TOOL_NAME)
                {
                    return None;
                }
                self.pending_scripts.insert(id.clone());
            }
            let (kind, label) = match name {
                "spawn_agent" => (Tool::Spawn, name),
                "wait_agent" => (Tool::Wait, name),
                "list_agents" => (Tool::List, "wait_agent"),
                "close_agent" => (Tool::Close, name),
                _ if is_code_mode_call(name) => (Tool::Script, name),
                _ if name.starts_with("mcp__")
                    || p["namespace"].as_str().is_some_and(|ns| ns.starts_with("mcp__")) =>
                {
                    (Tool::DirectMcp, "tool")
                }
                _ => (Tool::Plain, "tool"),
            };
            if self.calls.insert(id.clone(), kind).is_some() {
                return None;
            }
            return Some(json!({"type":"function_call", "name": label, "call_id": id}));
        }
        let mut output = json!({"type":"function_call_output", "call_id": id});
        // A browser snapshot is a standalone Tool message, not the
        // answer to a pending call. Keep its position for turn grouping
        // and duration. Reserve the anonymous id against later reuse.
        if p["type"] == "function_call_output"
            && p["namespace"] == "agent"
            && p["name"] == "browser_tabs"
            && p.get("call_id").is_none()
            && p.get("tool_call_id").is_none()
        {
            if !p["output"].is_string() || self.calls.insert(id, Tool::Reserved).is_some() {
                return None;
            }
            return Some(output);
        }
        match self.calls.get(&id)? {
            Tool::Reserved => return None,
            Tool::Shell => {
                self.pending_polls.remove(&id);
            }
            Tool::Script => {
                // The native pending script is consumed by its first
                // result. A duplicate must not create another live cell.
                if !self.pending_scripts.remove(&id) {
                    // A terminal update can arrive under the original id
                    // after its running notification. The native reader
                    // already consumed the pending script. Keep this result
                    // as a distinct record without registering another cell.
                    return (!first_output_line(p.get("output"))
                        .starts_with("Script running with cell ID"))
                        .then_some(output);
                }
                // Only the leading line controls whether a later wait
                // collects this call. Don't clone multi-MiB script output.
                let header = first_output_line(p.get("output"));
                if !header.starts_with("Script running with cell ID") {
                    return Some(output);
                }
                let parsed = split_code_mode_output(Some(&json!(header)));
                if parsed.status == ScriptStatus::Running {
                    let note = parsed.note.as_deref()?;
                    let cells = extract_shell_session_ids(note);
                    // The full parser sees a running script but extracts
                    // no decimal cell from g<group>:<index>. Preserve the
                    // status only. Neither number may absorb a later wait.
                    if let Some(grouped) = note.strip_prefix("Script running with cell ID g") {
                        let (group, index) = grouped.split_once(':')?;
                        if !cells.is_empty() || [group, index].iter().any(|s| {
                            s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit())
                        }) {
                            return None;
                        }
                        output["output"] = json!("Script running with cell ID");
                    } else {
                        let [cell] = cells.as_slice() else { return None };
                        if !self.running.insert(cell.clone()) {
                            return None;
                        }
                        output["output"] = json!(format!("Script running with cell ID {cell}"));
                    }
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
            Tool::Plain | Tool::DirectMcp | Tool::Close | Tool::Question(_) => {}
        }
        Some(output)
    }

    // Only a complete, matched reply disappears into the original card.
    // Unmatched/malformed replies need the full parser for their display
    // text and user-turn deduplication. The original channel still matters
    // for task boundaries, so replay one matched anonymous answer there.
    fn answered_envelope(&self, text: &str) -> Option<String> {
        const OPEN: &str = "<send_user_message_question_reply>";
        const CLOSE: &str = "</send_user_message_question_reply>";
        let reply = codex_async_questions::parse_reply(text)?;
        let mut matched = None;
        if !reply.matches_targets(|call, index, title| {
            let id = opaque_id(call);
            let Some(Tool::Question(titles)) = self.calls.get(&id) else {
                return false;
            };
            matched = Some(id);
            titles.get(index) == Some(&opaque_id(title))
        }) {
            return None;
        }
        let target = json!([codex_async_questions::TOOL_NAME, matched?, 0]).to_string();
        let answer = json!({"questionItemId":target, "question":".", "answer":"."});
        Some(format!("{OPEN}{answer}{CLOSE}"))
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
            if text.contains("<send_user_message_question_reply>")
                && !user_message_has_attachments(p)
            {
                return Some(json!({"type":kind,"message":tools.answered_envelope(text)?}));
            }
            if p["images"].as_array().is_some_and(|images| !images.is_empty()) {
                let (message, images) = image_keys(UserTurnFingerprint::from_event_message(p))?;
                return Some(json!({"type":kind, "message":message, "images":images}));
            }
            if contains_only_internal_frames(text) {
                return None;
            }
            let key = UserTurnFingerprint::from_event_message(p).text?;
            Some(json!({"type":kind,"message":user_key(&key)?}))
        }
        // A nonblank failure closes on a system turn. Its diagnostic is
        // display data and is deliberately absent from the checkpoint.
        "task_complete" => {
            let failed = codex_turn_failure(p).is_some_and(|s| !s.trim().is_empty());
            Some(json!({"type":kind, "error":failed.then_some(".")}))
        }
        "item_completed" => {
            let item = &p["item"];
            match item["type"].as_str()? {
                // A direct MCP call and its completion can have the same
                // id. No script is available for this item to rewrite.
                "McpToolCall" if tools.pending_scripts.is_empty() && tools.running.is_empty() => {}
                // A separately parked cell is not the owner of this
                // direct call's completion. Never rebind the call id.
                "McpToolCall" if tools.pending_scripts.is_empty()
                    && item["id"].as_str().and_then(call_key)
                        .is_some_and(|id| matches!(tools.calls.get(&id), Some(Tool::DirectMcp))) => {}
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
        "context_compacted" | "turn_aborted" | "raw_response_completed" |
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

// Image prompts bypass promotion and are deduped across channels on
// normalized text and ordered (MIME, data) pairs. Reuse the same keys
// on both sides. No image data or filename is stored.
fn image_keys(prompt: UserTurnFingerprint) -> Option<(String, Vec<String>)> {
    if prompt.images.is_empty() {
        return None;
    }
    let message = prompt.text.as_deref().map(opaque_id).unwrap_or_default();
    let images = prompt.images.into_iter().map(|(mime, data)| {
        format!("data:image/png;base64,{}{}", opaque_id(&mime), opaque_id(&data))
    }).collect();
    Some((message, images))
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
                if !user {
                    return None;
                }
                let (message, images) = image_keys(UserTurnFingerprint::from_response_item(p))?;
                let mut content = vec![json!({"type":"input_text", "text":message})];
                content.extend(images.into_iter().map(|url| {
                    json!({"type":"input_image","image_url":url})
                }));
                return Some(json!({"type":"message","role":role,"content":content}));
            }
            let content = match extract_response_item_message_blocks(p, user) {
                None => String::new(),
                Some(blocks) => {
                    let text = first_text_block(&blocks)?;
                    if user {
                        // Match the original title before display cleanup.
                        // An envelope may span multiple input_text parts.
                        let raw = text.contains('<').then(|| codex_item_text(p));
                        if let Some(raw) = raw.filter(|s| s.contains("<send_user_message_question_reply>"))
                        {
                            tools.answered_envelope(&raw)?
                        } else if is_promotable_user_text(&text) {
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
        // The additional_tools catalogue is passive, but the record
        // boundary still closes a reasoning run and breaks adjacency.
        "agent_message" | "web_search_call" | "configuration_update" | "additional_tools"
        | "local_shell_call" | "function_call_output_delta" | "compaction" => {
            Some(json!({"type":kind}))
        }
        _ => None,
    }
}

fn project(v: &Value, tools: &mut Tools) -> Option<Value> {
    let kind = v["type"].as_str()?;
    let p = &v["payload"];
    let timestamp = parse_codex_timestamp(v);
    if timestamp.is_none() && matches!(kind, "event_msg" | "response_item" | "compacted") {
        // These three channels can synthesize a turn with Utc::now().
        return None;
    }
    let payload = match kind {
        "session_meta" => return fork_usage::project_header(v),
        // All three metadata records advance the ordinal. token_usage_record
        // is transparent to compaction adjacency, world_state and inter-agent
        // metadata break it. Preserve their kinds even without a timestamp.
        "token_usage_record" | "world_state"
        | "inter_agent_communication_metadata" => Value::Null,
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
    fn a_late_history_pointer_invalidates_a_short_initial_checkpoint() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        fs::write(&path, row(0, "world_state", json!({}))).unwrap();
        let first = assert_same_usage(&parser, None).unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let header = json!({"id":"thread", "history_base":{"thread_id":"missing","end_ordinal_exclusive":2}});
        file.write_all(row(1, "session_meta", header).as_bytes()).unwrap();
        assert!(assert_same_usage(&parser, Some(&first)).is_none());
    }

    #[test]
    fn small_appends_reuse_the_prefix_without_delaying_new_facts() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let tools = |n| row(1, "response_item", json!({"type":"additional_tools","data":"x".repeat(n)}));
        fs::write(&path, [
            row(0, "session_meta", json!({"id":"thread"})),
            tools(300 * 1024),
            row(2, "event_msg", json!({"type":"agent_message","message":"start"})),
            tokens(3, 100),
        ].concat()).unwrap();
        let original = assert_same_usage(&parser, None).unwrap();
        // The v2 checkpoint layout is unchanged outside async questions.
        assert_eq!(serde_json::from_slice::<Value>(&original).unwrap()["version"], 2);
        assert!(Records::open(&path, Some(&original)).unwrap().unwrap().source.resumed());
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(tokens(4, 110).as_bytes()).unwrap();
        let small = assert_same_usage(&parser, Some(&original)).unwrap();
        assert_eq!(small, original);
        file.write_all(tokens(5, 120).as_bytes()).unwrap();
        assert_eq!(assert_same_usage(&parser, Some(&small)).unwrap(), original);
        // A burst beyond the former 25% threshold still fits our
        // bounded tail. Its usage must be visible before the next write.
        file.write_all(tools(100 * 1024).as_bytes()).unwrap();
        file.write_all(tokens(6, 140).as_bytes()).unwrap();
        assert_eq!(assert_same_usage(&parser, Some(&small)).unwrap(), original);
        file.write_all(tools(600 * 1024).as_bytes()).unwrap();
        let advanced = assert_same_usage(&parser, Some(&original)).unwrap();
        assert_ne!(advanced, original);
        assert_eq!(assert_same_usage(&parser, Some(&advanced)).unwrap(), advanced);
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
            row(2, "response_item", json!({"type":"additional_tools",
                "tools":[{"name":"do-not-save-tool","description":"x".repeat(256*1024)}]})),
            completion(3, json!({"type":"UserMessage","content":"do-not-save-prompt"})),
            row(4, "response_item", json!({"type":"message","role":"user",
                "content":[{"type":"input_text","text":"do-not-save-prompt"}]})),
            completion(5, json!({"type":"Reasoning","id":"r1"})),
            row(6, "response_item", json!({"type":"reasoning","summary":[{"text":"do-not-save-reasoning"}]})),
            row(6, "response_item", json!({"type":"additional_tools","tools":[]})),
            row(7, "response_item", json!({"type":"custom_tool_call", "call_id":"script1",
                "name":"exec","input":"text(await tools.exec_command({cmd:'do-not-save-cmd'}))"})),
            completion(8, json!({"type":"CommandExecution","id":"command1"})),
            tokens(9, 44),
            row(10, "response_item", json!({"type":"custom_tool_call_output","call_id":"script1",
                "output":[{"type":"input_text","text":"Script running with cell ID 56\nWall time: 1\nOutput:\ndo-not-save-result"}]})),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        assert!(saved.len() < 8192);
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
    fn grouped_cells_leave_waits_independent_across_replay() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let start = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            row(2, "response_item", json!({"type":"custom_tool_call", "name":"exec",
                "call_id":"script", "input":r#"text(await tools.exec_command({cmd:"first"}));
                text(await tools.exec_command({cmd:"second"}));"#})),
            row(3, "response_item", json!({"type":"custom_tool_call_output", "call_id":"script",
                "output":[{"type":"input_text","text":"Script running with cell ID g37:56\nWall time: 1\nOutput:\n"},
                    {"type":"input_text","text":"do-not-save-first"},
                    {"type":"input_text","text":"do-not-save-second"}]})),
            tokens(4, 13),
        ].concat();
        fs::write(&path, start).unwrap();
        let first = assert_same_usage(&parser, None).unwrap();
        let state: Checkpoint = serde_json::from_slice(&first).unwrap();
        assert!(state.tools.running.is_empty());
        assert!(state.shell.aliases.is_empty());
        assert!(!state.shell.partial);
        assert!(!String::from_utf8_lossy(&first).contains("g37:56"));

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        for (n, cell) in ["g37:56", "56", "37"].iter().enumerate() {
            let at = 5 + 3 * n as u32;
            let id = format!("wait-{n}");
            let wait = [
                row(at, "response_item", json!({"type":"function_call", "name":"wait",
                    "call_id":id,"arguments":{"cell_id":cell}})),
                row(at + 1, "response_item", json!({"type":"function_call_output",
                    "call_id":id,"output":"Script completed\nOutput:\ndo-not-save-tail"})),
                tokens(at + 2, 13 + at),
            ].concat();
            file.write_all(wait.as_bytes()).unwrap();
        }
        assert!(Records::open(&path, Some(&first)).unwrap().unwrap().source.resumed());
        let next = assert_same_usage(&parser, Some(&first)).unwrap();
        let encoded = String::from_utf8_lossy(&next);
        assert!(!encoded.contains("do-not-save") && !encoded.contains("g37:56"));
        assert_eq!(assert_same_usage(&parser, Some(&next)).unwrap(), next);
    }

    #[test]
    fn late_result_and_direct_mcp_with_a_parked_cell_match_a_full_read() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let initial = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            row(2, "response_item", json!({"type":"custom_tool_call","name":"exec",
                "call_id":"script","input":"text(1)"})),
            row(3, "response_item", json!({"type":"custom_tool_call_output",
                "call_id":"script","output":"Script running with cell ID 27"})),
            row(4, "response_item", json!({"type":"custom_tool_call_output",
                "call_id":"script","output":"do-not-save-terminal"})),
            row(5, "response_item", json!({"type":"function_call","name":"mcp__example__read","call_id":"one"})),
            row(6, "event_msg", json!({"type":"item_completed","item":{
                "type":"McpToolCall","id":"one","server":"example","tool":"read"
            }})),
            row(7, "response_item", json!({"type":"function_call_output","call_id":"one","output":"done"})),
            tokens(8, 52),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        assert!(!String::from_utf8_lossy(&saved).contains("do-not-save"));
        assert_same_usage(&parser, Some(&saved)).unwrap();
    }

    #[test]
    fn browser_snapshots_are_standalone_and_never_rebind_an_id() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = json!({
            "type":"function_call_output","namespace":"agent","name":"browser_tabs",
            "id":"do-not-save-record","output":"do-not-save-url",
            "internal_chat_message_metadata_passthrough":{"note":"do-not-save-metadata"}
        });
        let start = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            row(2, "event_msg", json!({"type":"agent_message","message":"start"})),
            tokens(3, 10),
        ].concat();
        fs::write(&path, start).unwrap();
        let first = assert_same_usage(&parser, None).unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(row(4, "response_item", snapshot.clone()).as_bytes()).unwrap();
        let saved = assert_same_usage(&parser, Some(&first)).unwrap();
        assert!(!String::from_utf8_lossy(&saved).contains("do-not-save"));
        assert_eq!(assert_same_usage(&parser, Some(&saved)).unwrap(), saved);
        file.write_all(row(5, "response_item", snapshot.clone()).as_bytes()).unwrap();
        assert!(assert_same_usage(&parser, Some(&saved)).is_none());

        let mut tools = Tools::default();
        let call = json!({"type":"custom_tool_call","name":"exec","input":"text(1)",
            "call_id":"do-not-save-record"});
        tools.project(&call, true).unwrap();
        assert!(tools.project(&snapshot, false).is_none());
        let mut tools = Tools::default();
        tools.project(&snapshot, false).unwrap();
        assert!(tools.project(&call, true).is_none());

        let mut tools = Tools::default();
        let result = json!({"type":"custom_tool_call_output","call_id":"do-not-save-record",
            "output":"Script running with cell ID g37:56"});
        tools.project(&call, true).unwrap();
        tools.project(&result, false).unwrap();
        assert!(tools.project(&result, false).is_none());
        let terminal = json!({"type":"custom_tool_call_output","call_id":"do-not-save-record",
            "output":"do-not-save-terminal"});
        let projected = tools.project(&terminal, false).unwrap();
        assert!(!projected.to_string().contains("do-not-save"));
        assert!(tools.running.is_empty());
    }

    #[test]
    fn acp_metadata_and_matched_async_questions_resume_without_content() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let initial = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "world_state", json!({"instructions":"do-not-save-policy"})),
            row(2, "event_msg", json!({"type":"task_started"})),
            row(3, "turn_context", json!({"model":"model-a"})),
            row(4, "response_item", json!({"type":"message","role":"user","content":"hello"})),
            row(5, "response_item", json!({"type":"reasoning","summary":[{"text":"planning"}]})),
            row(6, "event_msg", json!({"type":"raw_response_completed","response":"do-not-save-response"})),
            row(7, "response_item", json!({"type":"function_call", "name":"request_user_input_async",
                "call_id":"do-not-save-id","arguments":{"questions":[{"title":"first"},{"title":"do-not-save-<image>  question"}]}})),
            row(8, "response_item", json!({"type":"function_call_output","call_id":"do-not-save-id",
                "output":"accepted"})),
            row(9, "token_usage_record", json!({"input_tokens":9999,"account":"do-not-save-account"})),
            tokens(10, 33),
        ].concat();
        fs::write(&path, initial).unwrap();
        let saved = assert_same_usage(&parser, None).unwrap();
        // An earlier v2 snapshot has no way to detect a wrong title.
        // Rebuild it once from the source and resume from the replacement.
        let mut old: Value = serde_json::from_slice(&saved).unwrap();
        let call = opaque_id("do-not-save-id");
        let titles = &mut old["tools"]["calls"][call.as_str()]["Question"];
        assert_eq!(titles.as_array().unwrap().len(), 2);
        *titles = json!(2);
        let old = serde_json::to_vec(&old).unwrap();
        assert!(!Records::open(&path, Some(&old)).unwrap().unwrap().source.resumed());
        let rebuilt = assert_same_usage(&parser, Some(&old)).unwrap();
        assert_eq!(rebuilt, saved);
        assert!(Records::open(&path, Some(&rebuilt)).unwrap().unwrap().source.resumed());

        let reply = |index| {
            let id = json!(["request_user_input_async","do-not-save-id",index]).to_string();
            let answer = json!([{"questionItemId":id,"answer":"do-not-save-answer","question":"do-not-save-<image>  question"}]);
            format!("<send_user_message_question_reply>{answer}</send_user_message_question_reply>")
        };
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let tail = [
            row(11, "inter_agent_communication_metadata", json!({"sender":"do-not-save-sender"})),
            row(12, "event_msg", json!({"type":"user_message","message":reply(1)})),
            row(13, "response_item", json!({"type":"message","role":"user","content":reply(1)})),
            row(14, "response_item", json!({"type":"message","role":"assistant","content":"done"})),
            tokens(15, 55),
            row(16, "event_msg", json!({"type":"task_complete","error":{"message":"do-not-save-error"}})),
        ].concat();
        file.write_all(tail.as_bytes()).unwrap();
        let next = assert_same_usage(&parser, Some(&saved)).unwrap();
        assert!(!String::from_utf8_lossy(&next).contains("do-not-save"));
        assert_eq!(assert_same_usage(&parser, Some(&next)).unwrap(), next);

        // A reply to a missing question is rendered instead of folded.
        let unmatched = row(17, "event_msg", json!({"type":"user_message","message":reply(2)}));
        file.write_all(unmatched.as_bytes()).unwrap();
        assert!(assert_same_usage(&parser, Some(&next)).is_none());
    }

    #[test]
    fn only_unattached_replies_with_matching_distinct_targets_can_fold() {
        let mut tools = Tools::default();
        let title = "do-not-save-<image>  question";
        let call = json!({
            "type":"function_call", "name":"request_user_input_async", "call_id":"private-id",
            "arguments":{"questions":[{"title":" "},{"title":title}]}
        });
        tools.project(&call, true).unwrap();
        let answer = json!({
            "questionItemId":json!(["request_user_input_async", "private-id", 0]).to_string(),
            "question":title, "answer":"do-not-save-answer"
        });
        let envelope = |v: Value| {
            format!("<send_user_message_question_reply>{v}</send_user_message_question_reply>")
        };
        let text = envelope(answer.clone());
        let projected = tools.answered_envelope(&text).unwrap();
        assert!(!projected.contains("do-not-save"));
        assert!(!projected.contains("private-id"));
        let prefixed = format!("# Context from my IDE setup:\nfile\n## My request for Codex:\n{text}");
        assert_eq!(tools.answered_envelope(&prefixed), Some(projected.clone()));
        let split = text.find("question_reply").unwrap();
        let response = json!({"type":"message","role":"user","content":[
            {"type":"input_text","text":&text[..split]},
            {"type":"input_text","text":&text[split..]}
        ]});
        assert_eq!(response_payload(&response, &mut tools).unwrap()["content"], projected);

        let duplicate = envelope(json!([answer, answer]));
        let wrong = text.replace(title, "some other question");
        for invalid in [duplicate, wrong] {
            assert!(tools.answered_envelope(&invalid).is_none());
            let event = json!({"type":"user_message","message":invalid});
            assert!(event_payload(&event, &mut tools).is_none());
        }

        // Quoting a reply alongside an attachment is still a user prompt.
        for key in ["images", "local_images", "text_elements"] {
            let mut event = json!({"type":"user_message","message":text});
            event[key] = json!(["data:image/png;base64,QUJD"]);
            let prompt = event_payload(&event, &mut tools).unwrap();
            assert_ne!(prompt["message"], projected, "{key}");
            assert!(!prompt.to_string().contains("do-not-save"));
            assert!(!prompt.to_string().contains("QUJD"));
            assert_eq!(prompt["images"].is_array(), key == "images");
        }
    }

    #[test]
    fn script_polls_preserve_folding_across_checkpoint_and_new_shell_actions() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let script = |second, id: &str, input: &str| {
            row(second, "response_item", json!({"type":"custom_tool_call",
                "name":"exec", "call_id":id, "input":input}))
        };
        let output = |second, id: &str, text: &str| {
            row(second, "response_item", json!({"type":"custom_tool_call_output",
                "call_id":id, "output":[
                    {"type":"input_text", "text":"Script completed\nWall time: 1\nOutput:\n"},
                    {"type":"input_text", "text":text}
                ]}))
        };
        let start = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            script(2, "start", r#"text(await tools.exec_command({cmd:"do-not-save-cmd"}));"#),
            output(3, "start", "Chunk ID: 1a\nProcess running with session ID 42\nOutput:\nstart"),
            tokens(4, 13),
        ].concat();
        fs::write(&path, start).unwrap();
        let first = assert_same_usage(&parser, None).unwrap();
        let before: Checkpoint = serde_json::from_slice(&first).unwrap();
        assert!(before.shell.aliases.contains_key("42"));
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let poll = [
            script(5, "poll", r#"text(await tools.write_stdin({session_id:42, chars:""}));"#),
            output(6, "poll", "do-not-save-chunk"),
            tokens(7, 29),
        ].concat();
        file.write_all(poll.as_bytes()).unwrap();
        assert!(Records::open(&path, Some(&first)).unwrap().unwrap().source.resumed());
        let second = assert_same_usage(&parser, Some(&first)).unwrap();
        let after: Checkpoint = serde_json::from_slice(&second).unwrap();
        assert_eq!(after.shell.folds.len(), 1);
        assert_eq!(assert_same_usage(&parser, Some(&second)).unwrap(), second);

        // Keystrokes end folding for both the numeric session and its alias.
        let action = [
            script(8, "keys", r#"text(await tools.write_stdin({session_id:42, chars:"do-not-save-input"}));"#),
            output(9, "keys", "do-not-save-echo"),
            tokens(10, 51),
            row(11, "response_item", json!({"type":"function_call", "name":"wait",
                "call_id":"after", "arguments":{"cell_id":"1a"}})),
            row(12, "response_item", json!({"type":"function_call_output","call_id":"after","output":"done"})),
            tokens(13, 66),
        ].concat();
        file.write_all(action.as_bytes()).unwrap();
        let last = assert_same_usage(&parser, Some(&second)).unwrap();
        assert!(!String::from_utf8_lossy(&last).contains("do-not-save"));
        assert_eq!(assert_same_usage(&parser, Some(&last)).unwrap(), last);
    }

    #[test]
    fn paired_image_prompts_and_direct_mcp_ids_survive_replay() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-11-20T10-30-00-thread.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let image = "data:image/png;base64,do-not-save-image";
        let initial = [
            row(0, "session_meta", json!({"id":"thread"})),
            row(1, "event_msg", json!({"type":"task_started"})),
            row(2, "response_item", json!({"type":"message","role":"user","content":[
                {"type":"input_text","text":"do-not-save-text"},
                {"type":"input_image","image_url":image}
            ]})),
        ].concat();
        fs::write(&path, initial).unwrap();
        let first = assert_same_usage(&parser, None).unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let tail = [
            row(3, "event_msg", json!({"type":"user_message","images":[image],"message":"do-not-save-text"})),
            row(4, "response_item", json!({"type":"function_call","name":"mcp__example__read","call_id":"one"})),
            row(5, "event_msg", json!({"type":"item_completed","item":{
                "type":"McpToolCall", "id":"one","server":"example","tool":"read"
            }})),
            row(6, "response_item", json!({"type":"function_call_output","call_id":"one","output":"do-not-save-data"})),
            tokens(7, 22),
        ].concat();
        file.write_all(tail.as_bytes()).unwrap();
        let next = assert_same_usage(&parser, Some(&first)).unwrap();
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
