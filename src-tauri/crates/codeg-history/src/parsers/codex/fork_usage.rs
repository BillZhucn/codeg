//! Replay the records a by-reference fork actually sees. The checkpoint
//! contains only the ordinary usage projection, ancestor stamps and ranges
//! where the native parser should advance counters without billing them.

use std::collections::HashSet;
use std::io::BufRead;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    extract_trim_spec_from_window, inherited_history_pointer, is_packed, parse_codex_timestamp,
    ParseError, RolloutFileName, RolloutSnapshot, FORK_HEADER_SCAN_LINES,
};
use crate::parsers::usage_cursor::{Cursor, UsageReader};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Fork {
    own_cut: Option<u64>,
    ancestors: Vec<(String, Cursor)>,
    // Half-open indices into the projected events, not physical ordinals.
    foreign: Vec<(usize, usize)>,
}

fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Keep the thread ids that authorize adjacent message twins, but no cwd,
/// instructions, agent identity text or other session metadata.
pub(super) fn project_header(v: &Value) -> Option<Value> {
    let p = &v["payload"];
    if !p["subagent_history_start_ordinal"].is_null() {
        return None;
    }
    let id = p["id"].as_str();
    let base = p["history_base"]["thread_id"].as_str();
    let parent = p["forked_from_id"].as_str();
    if ![id, base, parent].into_iter().flatten().all(identifier) {
        return None;
    }
    Some(json!({
        "type": "session_meta",
        "timestamp": parse_codex_timestamp(v),
        "payload": {
            "id": id,
            "history_base": base.map(|thread| json!({"thread_id":thread})),
            "forked_from_id": parent,
        }
    }))
}

impl Fork {
    pub(super) fn is_fork(&self) -> bool {
        self.own_cut.is_some()
    }

    pub(super) fn inherited(&self, event_index: usize) -> bool {
        let i = self.foreign.partition_point(|&(_, end)| end <= event_index);
        self.foreign.get(i).is_some_and(|&(start, _)| start <= event_index)
    }

    /// Apply only to the live file's unread tail. The initial look-ahead
    /// already went through the same cut in open().
    pub(super) fn accept(&self, value: &Value) -> bool {
        self.own_cut.is_none_or(|cut| value["ordinal"].as_u64().is_none_or(|ord| ord >= cut))
    }

    /// A base is a dependency, not an append stream. Even a pure append
    /// invalidates it: a later unnumbered record would survive every cut.
    pub(super) fn valid(&self, snapshot: &RolloutSnapshot) -> Result<bool, ParseError> {
        for (id, cursor) in &self.ancestors {
            let path = snapshot.by_rollout_id.get(id).ok_or_else(|| {
                ParseError::InvalidData("previous Codex fork base is missing".into())
            })?;
            if is_packed(path) {
                return Ok(false);
            }
            let mut reader = UsageReader::open(path, Some(cursor))?;
            if !reader.resumed() || !reader.fill_buf()?.is_empty() {
                return Ok(false);
            }
            if reader.finish()?.is_none() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Equivalent to rollout_lines_tagged_with_initial, but filter before
    /// retaining ancestor lines. Each continuation contributes its header
    /// first (newest to oldest), then its retained rows (oldest to newest).
    /// An outer cut applies to all rows including inner headers, while an
    /// inner cut never applies to its own header. Missing ordinals survive.
    pub(super) fn open(
        path: &Path,
        mut header: Vec<String>,
        snapshot: &RolloutSnapshot,
    ) -> Result<Option<(Self, Vec<String>)>, ParseError> {
        if extract_trim_spec_from_window(&header).is_some() {
            return Ok(None);
        }
        let Some((index, mut base, mut upper)) = inherited_history_pointer(&header) else {
            return Ok(Some((Self::default(), header)));
        };
        let Some(root) = RolloutFileName::parse(path) else {
            return Ok(None);
        };
        let mut state = Self { own_cut: Some(upper), ..Self::default() };
        let mut visited = HashSet::from([root.rollout_id.to_owned()]);
        let mut prefix = vec![header.remove(index)];
        for line in &header {
            if !line.trim().is_empty() && serde_json::from_str::<Value>(line).is_err() {
                return Ok(None);
            }
        }
        header.retain(|line| !line.trim().is_empty()
            && super::codex_line_ordinal(line).is_none_or(|ord| ord >= upper));
        let mut layers = vec![(header, false)];
        loop {
            if !identifier(&base) || !visited.insert(base.clone()) {
                return Ok(None);
            }
            let Some(path) = snapshot.by_rollout_id.get(&base) else {
                return Ok(None);
            };
            // Packed ancestors have no seekable JSONL cursor. Keep the
            // native decoder and its error handling for that whole lineage.
            let Some(name) = RolloutFileName::parse(path).filter(|_| !is_packed(path)) else {
                return Ok(None);
            };
            let foreign = name.thread_id != root.thread_id;
            let mut source = UsageReader::open(path, None)?;
            let mut lines = (&mut source).lines();
            let mut window = Vec::with_capacity(FORK_HEADER_SCAN_LINES);
            for item in lines.by_ref().take(FORK_HEADER_SCAN_LINES) {
                match item {
                    Ok(line) => window.push(line),
                    Err(e) if e.kind() == std::io::ErrorKind::InvalidData => return Ok(None),
                    Err(e) => return Err(e.into()),
                }
            }
            if extract_trim_spec_from_window(&window).is_some() {
                return Ok(None);
            }
            let next = inherited_history_pointer(&window);
            let mut part = Vec::new();
            for (idx, line) in window.into_iter().map(Ok).chain(lines).enumerate() {
                let line = match line {
                    Ok(line) => line,
                    Err(e) if e.kind() == std::io::ErrorKind::InvalidData => return Ok(None),
                    Err(e) => return Err(e.into()),
                };
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return Ok(None);
                };
                let ordinal = value["ordinal"].as_u64();
                if ordinal.is_some_and(|ord| ord >= upper) {
                    continue;
                }
                if let Some((header_idx, _, lower)) = &next {
                    if idx == *header_idx {
                        state.extend(&mut prefix, vec![line], foreign);
                        continue;
                    }
                    if ordinal.is_some_and(|ord| ord < *lower) {
                        continue;
                    }
                }
                part.push(line);
            }
            let Some(cursor) = source.finish()? else {
                return Ok(None);
            };
            state.ancestors.push((base, cursor));
            layers.push((part, foreign));
            let Some((_, ancestor, cut)) = next else {
                break;
            };
            upper = upper.min(cut);
            base = ancestor;
        }
        for (part, foreign) in layers.into_iter().rev() {
            state.extend(&mut prefix, part, foreign);
        }
        Ok(Some((state, prefix)))
    }

    fn extend(&mut self, prefix: &mut Vec<String>, rows: Vec<String>, foreign: bool) {
        let start = prefix.len();
        prefix.extend(rows);
        if foreign && prefix.len() != start {
            self.foreign.push((start, prefix.len()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parsers::{codex::CodexParser, AgentParser};
    use std::fs;
    use std::io::Write;

    fn row(n: u64, kind: &str, payload: Value) -> String {
        json!({
            "timestamp": format!("2026-12-10T00:00:{n:02}Z"),
            "ordinal":n, "type":kind, "payload":payload
        }).to_string()
    }

    fn header(n: u64, thread: &str, base: Option<&str>) -> String {
        row(n, "session_meta", json!({
            "id":thread,
            "cwd":"do-not-store-directory",
            "history_base":base.map(|id| json!({"thread_id":id,"end_ordinal_exclusive":n})),
        }))
    }

    fn tokens(n: u64, input: u64) -> String {
        row(n, "event_msg", json!({"type":"token_count","info":{
            "total_token_usage":{"input_tokens":input, "output_tokens":5}
        }}))
    }

    fn save(path: &Path, rows: &[String]) {
        fs::write(path, format!("{}\n", rows.join("\n"))).unwrap();
    }

    #[test]
    fn nested_fork_and_revert_match_native_splices_even_across_earlier_cuts() {
        let temp = tempfile::tempdir().unwrap();
        let parser = CodexParser::with_base_dir(temp.path().to_owned());
        let file = |ts: u8, key: &str| temp.path().join(
            format!("rollout-2026-12-10T00-00-{ts:02}-{key}.jsonl")
        );
        save(&file(0, "base"), &[
            header(0, "base", None),
            tokens(1, 10),
            String::new(),
            json!({"type":"world_state", "payload":{}}).to_string(),
            tokens(4, 99),
        ]);
        save(&file(1, "child"), &[
            header(3, "child", Some("base")),
            tokens(1, 99), // neither side of this inner splice owns this copy
            tokens(4, 20),
            tokens(5, 30),
        ]);
        let path = file(2, "child_revert");
        for cut in [2, 5, 6] {
            let window = vec![
                tokens(1, 100),
                header(cut, "child", Some("child")),
                tokens(cut + 1, 40),
            ];
            save(&path, &window);
            let snapshot = parser.usage_snapshot().unwrap();
            let (fork, rows) = Fork::open(&path, window, &snapshot).unwrap().unwrap();
            let expected: Vec<_> = parser.rollout_lines_tagged(&path).unwrap()
                .into_iter().filter(|(line, _)| !line.trim().is_empty()).collect();
            let actual: Vec<_> = rows.into_iter().enumerate()
                .map(|(i, row)| (row, fork.inherited(i))).collect();
            assert_eq!(actual, expected);
            assert!(fork.valid(&snapshot).unwrap());
            assert!(!fork.accept(&json!({"ordinal":cut-1})));
            assert!(fork.accept(&json!({"ordinal":cut})));
            assert!(fork.accept(&json!({})));
        }
    }

    fn check_usage(parser: &CodexParser, saved: Option<&[u8]>, expected: u64) -> Vec<u8> {
        let (actual, next) = parser.get_usage_conversation("child", saved).unwrap();
        // Match the Full accounting path, which bypasses the chat cache.
        // Its Windows metadata hits cannot distinguish the deliberate
        // same-length, same-mtime ancestor replacement below.
        let native = CodexParser::with_base_dir(parser.base_dir.clone())
            .with_usage_batch(super::super::UsageBatch::default())
            .get_conversation("child")
            .unwrap();
        assert_eq!(actual.turns.len(), native.turns.len());
        for (a, b) in actual.turns.iter().zip(&native.turns) {
            assert_eq!((&a.id, a.timestamp, a.completed_at, a.duration_ms, &a.model, &a.usage),
                (&b.id, b.timestamp, b.completed_at, b.duration_ms, &b.model, &b.usage));
        }
        assert_eq!(json!(actual.session_stats), json!(native.session_stats));
        let total = actual.session_stats.unwrap().total_usage.unwrap();
        assert_eq!(total.input_tokens, expected);
        let next = next.unwrap();
        assert!(!String::from_utf8_lossy(&next).contains("do-not-store"));
        next
    }

    #[test]
    fn resumed_fork_replays_foreign_baseline_and_rechecks_the_ancestor() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-10T00-00-05-child.jsonl");
        let base = root.path().join("rollout-2026-12-10T00-00-00-base.jsonl");
        let parser = || CodexParser::with_base_dir(root.path().to_owned());
        let message = |n, kind| row(n, "event_msg", json!({
            "type":kind, "message":format!("do-not-store message {n}")
        }));
        let write_base = |input| save(&base, &[
            header(0, "base", None),
            message(1, "user_message"),
            message(2, "agent_message"),
            tokens(3, input),
            tokens(5, 200),
        ]);
        write_base(10);
        save(&path, &[
            header(4, "child", Some("base")),
            message(5, "user_message"),
            message(6, "agent_message"),
            tokens(7, 30),
        ]);
        let previous = check_usage(&parser(), None, 20);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", tokens(2, 99)).unwrap(); // below the child's cut
        writeln!(file, "{}", tokens(8, 45)).unwrap();
        drop(file);
        let previous = check_usage(&parser(), Some(&previous), 35);
        let mtime = base.metadata().unwrap().modified().unwrap();
        write_base(15);
        fs::OpenOptions::new().write(true).open(&base).unwrap().set_modified(mtime).unwrap();
        let updated = check_usage(&parser(), Some(&previous), 30);
        fs::remove_file(&base).unwrap();
        assert!(parser().get_usage_conversation("child", Some(&updated)).is_err());
        // A first-time import has no prior ownership evidence.
        assert!(parser().get_usage_conversation("child", None).unwrap().1.is_none());
    }

    #[test]
    fn invalid_utf8_in_unpacked_ancestor_falls_back_to_native_reader() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-10T00-00-05-child.jsonl");
        let base = root.path().join("rollout-2026-12-10T00-00-00-base.jsonl");
        let message = |n, kind| row(n, "event_msg", json!({
            "type": kind, "message": format!("msg {n}")
        }));
        save(&base, &[
            header(0, "base", None),
            message(1, "user_message"),
            message(2, "agent_message"),
            tokens(3, 10),
        ]);
        // Append a torn UTF-8 scalar at EOF of the plain ancestor rollout.
        fs::OpenOptions::new()
            .append(true)
            .open(&base)
            .unwrap()
            .write_all(b"{\"text\":\"\xe4\xb8")
            .unwrap();
        save(&path, &[
            header(4, "child", Some("base")),
            message(5, "user_message"),
            message(6, "agent_message"),
            tokens(7, 30),
        ]);
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let (detail, checkpoint) = parser.get_usage_conversation("child", None).unwrap();
        let total = detail.session_stats.unwrap().total_usage.unwrap();
        assert_eq!(total.input_tokens, 20);
        assert!(checkpoint.is_none());
    }
}
