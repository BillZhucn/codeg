//! Per-child usage checkpoints. The stored records precede cut selection
//! and metering: a replaced or newly extended ancestor must be spliced
//! again before any cumulative-counter deltas are attributed.

use super::*;
use crate::parsers::usage_cursor::{file_stamp, Cursor, UsageReader};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{self, Seek, SeekFrom};

const VERSION: u8 = 1;

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    version: u8,
    // Newest first. The child itself is layer zero, not an ancestor.
    ancestors: Vec<String>,
    layers: Vec<Layer>,
}

#[derive(Serialize, Deserialize)]
struct Layer {
    #[serde(default)]
    rollout_id: Option<String>,
    source: Option<Source>,
    compact: CompactAttributionFile,
    post_trim_idx: usize,
    // A child's copied prefix may itself still be growing at EOF.
    skip_until: Option<u64>,
    // A subsequent header can change the interpretation of an incomplete
    // four-line window. Do not commit to a trim decision prematurely.
    open_window: bool,
}

#[derive(Serialize, Deserialize)]
enum Source {
    Plain(Cursor),
    Packed([u8; 32]),
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

// Only retain a digest of the opaque tool call id. Hash on input, not at
// serialization, so a call and a result split across files or syncs match.
fn call_key(id: &str) -> String {
    format!("{:x}", Sha256::digest(id.as_bytes()))
}

fn valid_call_key(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn cacheable(layer: &Layer) -> bool {
    if layer.source.is_none() || layer.rollout_id.as_deref().is_some_and(|id| !valid_id(id)) {
        return false;
    }
    if let Some(h) = &layer.compact.header {
        if h.parent.as_deref().is_some_and(|id| !valid_id(id))
            || h.inherited_history_pointer.as_ref().is_some_and(|(id, _)| !valid_id(id))
        {
            return false;
        }
    }
    layer.compact.events.iter().all(|e| match &e.kind {
        CompactEventKind::SessionMeta { parent } => parent.as_deref().is_none_or(valid_id),
        CompactEventKind::SubagentActivity { thread_id } => valid_id(thread_id),
        CompactEventKind::SpawnAgentCall { call_id } => valid_call_key(call_id),
        CompactEventKind::SpawnAgentOutput { agent_id, call_id } => {
            valid_id(agent_id) && valid_call_key(call_id)
        }
        CompactEventKind::TokenCount { .. } | CompactEventKind::TurnState { .. } => true,
    })
}

// Packed files have no seekable JSONL offset. Validate the compressed
// bytes themselves (at most 8 KiB), including path identity and size/time.
// As with a plain cursor, the sample is not proof against interior edits
// hidden by deliberately preserving file metadata.
fn archive_stamp(path: &Path) -> io::Result<[u8; 32]> {
    let (mut file, before) = detail_cache::open_checked_regular_file(path)
        .map_err(|e| e.into_io_error())?;
    let mut hash = Sha256::new();
    hash.update(file_stamp(path)?);
    let mut bytes = [0u8; 4096];
    let head = before.len().min(bytes.len() as u64);
    let tail = (before.len() - head).min(bytes.len() as u64);
    for (offset, size) in [(0, head), (before.len() - tail, tail)] {
        if size > 0 {
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut bytes[..size as usize])?;
            hash.update(&bytes[..size as usize]);
        }
    }
    archive::check_archive(path, &file, &before, before.len() == 0)?;
    Ok(hash.finalize().into())
}

/// Recreate the compact reader's coalescing indices from the retained
/// events only. The last retained ordinal per key is its non-dominated
/// minimum. In particular, spawn outputs can arrive after a checkpoint.
fn resume_builder(layer: Layer) -> CompactBuilder {
    let mut b = CompactBuilder::new();
    b.post_trim_idx = layer.post_trim_idx;
    b.header = layer.compact.header;
    b.events = layer.compact.events;
    let cut = b.header.as_ref()
        .and_then(|h| h.inherited_history_pointer.as_ref().map(|(_, cut)| *cut));
    for e in &b.events {
        let region = compact_region(e.ordinal, cut);
        match &e.kind {
            CompactEventKind::SessionMeta { .. } => b.header_seen = true,
            CompactEventKind::TokenCount { info, .. } => {
                b.last_token_by_region[region as usize] = Some((e.ordinal, info.clone()));
            }
            CompactEventKind::SpawnAgentCall { call_id } => {
                b.seen_spawn_call_ids.insert(call_id.clone());
                b.seen_spawn_calls_min.insert((region, call_id.clone()), e.ordinal);
                b.seen_spawn_outputs.retain(|(_, id, _), _| id != call_id);
            }
            CompactEventKind::SpawnAgentOutput { call_id, agent_id } => {
                b.seen_spawn_outputs.insert((region, call_id.clone(), agent_id.clone()), e.ordinal);
            }
            CompactEventKind::SubagentActivity { thread_id } => {
                b.seen_subagent.insert((region, thread_id.clone()), e.ordinal);
            }
            CompactEventKind::TurnState { .. } => {}
        }
    }
    b
}

/// Distinguish a torn final row at the point of reading. A later half
/// line must never excuse a bad newline-terminated record before it.
/// The compact parser validates every complete record, so only a plain
/// file's unterminated last record needs a separate JSON check.
fn next_record<'a>(
    input: &mut UsageReader,
    buffer: &'a mut Vec<u8>,
) -> Result<Option<&'a str>, ParseError> {
    buffer.clear();
    if input.read_until(b'\n', buffer)? == 0 {
        return Ok(None);
    }
    let tail = !input.is_packed() && !buffer.ends_with(b"\n");
    let line = match std::str::from_utf8(buffer) {
        Ok(s) => s,
        Err(e) if tail && e.error_len().is_none() => return Ok(None),
        Err(_) => return Err(ParseError::InvalidData("invalid UTF-8 in child history".into())),
    };
    if tail {
        if let Err(e) = serde_json::from_str::<serde::de::IgnoredAny>(line) {
            if e.is_eof() {
                return Ok(None);
            }
            return Err(e.into());
        }
    }
    Ok(Some(line))
}

fn header_rows(input: &mut UsageReader, count: usize) -> Result<Vec<String>, ParseError> {
    let mut rows = Vec::with_capacity(count);
    let mut buffer = Vec::new();
    while rows.len() < count {
        let Some(line) = next_record(input, &mut buffer)? else { break };
        rows.push(line.to_owned());
    }
    Ok(rows)
}

/// As in trim_subagent_replay_prefix, skip only the contiguous seeded
/// prefix, retaining the child's own header even if no new record exists.
fn start_builder(input: &mut UsageReader) -> Result<(CompactBuilder, Option<u64>, bool), ParseError> {
    let window = header_rows(input, FORK_HEADER_SCAN_LINES)?;
    let mut b = CompactBuilder::new();
    let mut skip_until = None;
    let short = window.len() < FORK_HEADER_SCAN_LINES;
    if let Some((header, cut)) = extract_trim_spec_from_window(&window) {
        let boundary = window.iter()
            .position(|s| codex_line_ordinal(s).is_none_or(|n| n >= cut));
        if boundary.is_none_or(|i| i > header) {
            b.feed_post_trim_with(&window[header], call_key);
            if let Some(first) = boundary {
                for line in &window[first..] {
                    b.feed_post_trim_with(line, call_key);
                }
            } else {
                skip_until = Some(cut);
            }
            return Ok((b, skip_until, false));
        }
    }
    for line in &window {
        b.feed_post_trim_with(line, call_key);
    }
    // Before the first session header the compact parser may temporarily
    // disable coalescing. Reparse such unusual preambles on extension.
    let preamble = !matches!(
        b.events.first().map(|e| &e.kind),
        Some(CompactEventKind::SessionMeta { .. })
    );
    Ok((b, skip_until, short || preamble))
}

fn read_layer(
    path: &Path,
    previous: Option<Layer>,
    previous_bytes: usize,
) -> Result<(Layer, bool), ParseError> {
    let stamp = is_packed(path).then(|| archive_stamp(path)).transpose()?;
    let previous = match previous {
        Some(layer) if matches!(&layer.source, Some(Source::Packed(old)) if stamp == Some(*old)) => {
            return Ok((layer, true));
        }
        other => other,
    };
    let cursor = match previous.as_ref().and_then(|l| l.source.as_ref()) {
        Some(Source::Plain(cursor)) => Some(cursor),
        _ => None,
    };
    let mut input = UsageReader::open(path, cursor)?;
    let (mut b, mut skip_until, open_window) = match previous.filter(|_| input.resumed()) {
        Some(layer) => {
            if input.fill_buf()?.is_empty() {
                input.finish()?;
                return Ok((layer, true));
            }
            let skip = layer.skip_until;
            if layer.open_window {
                // A very short log (often just the header) can still
                // acquire a trim specification within its first four rows.
                let remaining = FORK_HEADER_SCAN_LINES.saturating_sub(layer.post_trim_idx);
                let extra = header_rows(&mut input, remaining)?;
                if layer.compact.header.is_none()
                    || !matches!(layer.compact.events.first().map(|e| &e.kind),
                        Some(CompactEventKind::SessionMeta { .. }))
                    || extract_trim_spec_from_window(&extra).is_some()
                {
                    drop(input);
                    return read_layer(path, None, 0);
                }
                let mut b = resume_builder(layer);
                for line in &extra {
                    b.feed_post_trim_with(line, call_key);
                }
                (b, skip, extra.len() < remaining)
            } else {
                (resume_builder(layer), skip, false)
            }
        }
        None => start_builder(&mut input)?,
    };
    let mut buffer = Vec::new();
    while let Some(line) = next_record(&mut input, &mut buffer)? {
        if let Some(cut) = skip_until {
            if codex_line_ordinal(line).is_some_and(|n| n < cut) {
                continue;
            }
            skip_until = None;
        }
        b.feed_post_trim_with(line, call_key);
    }
    if b.bad_json {
        // A malformed complete record may have contained a usage or
        // lineage event. Do not replace a previously correct ledger.
        return Err(ParseError::InvalidData("invalid complete child record".into()));
    }
    let recent = input.recent_prefix(previous_bytes, false);
    let cursor = input.finish()?;
    let source = match stamp {
        Some(before) => {
            if archive_stamp(path)? != before {
                return Err(ParseError::InvalidData("invalid or changed child archive".into()));
            }
            Some(Source::Packed(before))
        }
        // A writer may be in the middle of its next record. Count only
        // what parsed successfully, without advancing past the partial row.
        None => cursor.map(Source::Plain),
    };
    let compact = CompactAttributionFile {
        header: b.header,
        events: b.events,
        estimated_bytes: 0, // not retained in the UI detail LRU
    };
    Ok((
        Layer {
            rollout_id: None,
            source,
            compact,
            post_trim_idx: b.post_trim_idx,
            skip_until,
            open_window,
        },
        recent,
    ))
}

fn has_meter(file: &CompactAttributionFile) -> bool {
    file.events.iter().any(|e| matches!(e.kind, CompactEventKind::TokenCount { .. }))
}

// Validate even cached files before using them as a cumulative baseline.
// A transit layer can consist solely of a pointer to an older rollout.
fn validate_layer(
    file: &CompactAttributionFile,
    ancestor: bool,
    previously_metered: bool,
) -> Result<(), ParseError> {
    let linked = file.header.as_ref().is_some_and(|h| h.inherited_history_pointer.is_some());
    let has_work = file.events.iter().any(|e| !matches!(
        e.kind,
        CompactEventKind::SessionMeta { .. } | CompactEventKind::TurnState { .. }
    ));
    if file.events.is_empty()
        || (ancestor && !linked && !has_work)
        || (previously_metered && !has_meter(file))
    {
        return Err(ParseError::InvalidData("empty or truncated child history".into()));
    }
    Ok(())
}

type ReadResult = (CodexChildRollout, Option<Vec<u8>>, Vec<String>);

/// Return dependencies independently of whether this pass could advance
/// a cursor, e.g. a valid base with a half-written child.
pub(super) fn read(
    _parser: &CodexParser,
    path: &Path,
    snapshot: &RolloutSnapshot,
    previous: Option<&[u8]>,
) -> Result<ReadResult, ParseError> {
    if !snapshot.complete {
        return Err(ParseError::InvalidData("incomplete child inventory".into()));
    }
    let old = previous
        .and_then(|bytes| serde_json::from_slice::<Checkpoint>(bytes).ok())
        .filter(|state| state.version == VERSION
            && state.layers.len() == state.ancestors.len() + 1
            && state.ancestors.iter().all(|id| valid_id(id))
            && state.layers.iter().all(cacheable));
    let mut reuse = old.is_some();
    let (old_ancestors, mut saved_layers) = match old {
        Some(state) => (state.ancestors, state.layers),
        None => (Vec::new(), Vec::new()),
    };
    let old_len = saved_layers.len();
    let any_previously_metered = saved_layers.iter().any(|l| has_meter(&l.compact));
    let had_rollout_ids = saved_layers.iter().all(|l| l.rollout_id.is_some());
    for (layer, ancestor_id) in saved_layers.iter_mut().skip(1).zip(old_ancestors.iter()) {
        if layer.rollout_id.is_none() {
            layer.rollout_id = Some(ancestor_id.clone());
        }
    }
    let mut current = Checkpoint {
        version: VERSION,
        ancestors: Vec::new(),
        layers: Vec::new(),
    };
    let source = RolloutFileName::parse(path);
    let mut visited: HashSet<_> = source.map(|n| n.rollout_id.to_owned()).into_iter().collect();
    let mut continuations = Vec::new();
    let mut file = path;
    let mut foreign = false;
    let mut stamps = Vec::new();
    let previous_bytes = previous.map_or(0, <[u8]>::len);

    // Every layer has its own source identity and append boundary. A cut
    // applies to its entire assembled base, not just to the adjacent file.
    loop {
        stamps.push((file, file_stamp(file)?));
        let file_rollout_id = RolloutFileName::parse(file).map(|n| n.rollout_id.to_owned());
        let prior_idx = file_rollout_id
            .as_deref()
            .and_then(|rid| {
                saved_layers
                    .iter()
                    .position(|layer| layer.rollout_id.as_deref() == Some(rid))
            })
            .or_else(|| {
                saved_layers.iter().position(|layer| {
                    layer.rollout_id.is_none()
                        && match &layer.source {
                            Some(Source::Plain(cursor)) => cursor.matches_path(file),
                            Some(Source::Packed(old_stamp)) => {
                                is_packed(file) && archive_stamp(file).ok() == Some(*old_stamp)
                            }
                            None => false,
                        }
                })
            });
        let prior = prior_idx.map(|idx| saved_layers.remove(idx));
        let metered = prior.as_ref().is_some_and(|layer| has_meter(&layer.compact));
        let (mut layer, unchanged) = read_layer(file, prior, previous_bytes)?;
        layer.rollout_id = file_rollout_id;
        validate_layer(&layer.compact, !current.layers.is_empty(), metered)?;
        reuse &= unchanged;
        let next = layer.compact.header.as_ref()
            .and_then(|h| h.inherited_history_pointer.clone());
        current.layers.push(layer);
        let Some((id, cut)) = next else { break };
        if !valid_id(&id) || !visited.insert(id.clone()) {
            return Err(ParseError::InvalidData("invalid or cyclic child history".into()));
        }
        file = snapshot.by_rollout_id.get(&id)
            .ok_or_else(|| ParseError::InvalidData("missing child history base".into()))?;
        current.ancestors.push(id);
        continuations.push((foreign, cut));
        foreign = source.zip(RolloutFileName::parse(file))
            .is_some_and(|(child, base)| child.thread_id != base.thread_id);
    }
    if any_previously_metered && !current.layers.iter().any(|l| has_meter(&l.compact)) {
        return Err(ParseError::InvalidData("empty or truncated child history".into()));
    }
    reuse &= saved_layers.is_empty() && current.layers.len() == old_len && had_rollout_ids;
    if stamps.len() > 1 {
        for (file, before) in stamps {
            if file_stamp(file)? != before {
                return Err(ParseError::InvalidData("child history changed during sync".into()));
            }
        }
    }
    let first = &current.layers[0].compact;
    let oldest = &current.layers[continuations.len()].compact;
    let chain = current.layers.iter()
        .zip(continuations)
        .rev()
        .map(|(layer, (inherited, cut))| (&layer.compact, inherited, cut))
        .collect();
    let child = evaluate_compact_chain(
        first.header.is_some(),
        first.header.as_ref().and_then(|h| h.parent.clone()),
        oldest,
        foreign,
        chain,
    );
    let next = if !current.layers.iter().all(cacheable) {
        None
    } else if reuse {
        previous.map(<[u8]>::to_vec)
    } else {
        Some(serde_json::to_vec(&current)?)
    };
    Ok((child, next, current.ancestors))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::io::Write;

    fn row(n: u32, kind: &str, payload: Value) -> String {
        format!("{}\n", json!({
            "ordinal": n, "type": kind, "payload": payload,
            "timestamp": format!("2026-12-20T12:00:{n:02}Z")
        }))
    }

    fn count(n: u32, total: u32) -> String {
        row(n, "event_msg", json!({"type":"token_count","info":{"total_token_usage":{
            "input_tokens":total,"output_tokens":5,
            "cache_write_input_tokens":2,"cached_input_tokens":3
        }}}))
    }

    fn header() -> String {
        row(0, "session_meta", json!({"parent_thread_id":"root","cwd":"do-not-save-path"}))
    }

    fn compare(
        path: &Path,
        previous: Option<&[u8]>,
    ) -> (CodexChildRollout, Option<Vec<u8>>) {
        let parser = CodexParser::with_base_dir(path.parent().unwrap().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        let (child, next, bases) = read(&parser, path, &snapshot, previous).unwrap();
        let index = Some(&snapshot.by_rollout_id);
        #[cfg(unix)]
        let reference = parser.read_child_rollout_unix_snapshot(
            path, index, None, None, detail_cache::ReaderTag::AttributionPhaseA,
        ).unwrap();
        #[cfg(not(unix))]
        let reference = parser.read_child_rollout_tracked_win(path, index).unwrap();
        let expected = &reference.rollout;
        assert_eq!(child.parent, expected.parent);
        assert_eq!(child.ended, expected.ended);
        assert_eq!(child.spawned, expected.spawned);
        assert_eq!(child.rounds, expected.rounds);
        if let Some(bytes) = &next {
            assert!(!String::from_utf8_lossy(bytes).contains("do-not-save"));
            let state: Checkpoint = serde_json::from_slice(bytes).unwrap();
            assert_eq!(state.ancestors, bases);
        }
        (child, next)
    }

    #[test]
    fn suffix_only_preserves_spawn_pairing_and_mixed_counter_baselines() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        let last = |n| row(n, "event_msg", json!({"type":"token_count","info":{
            "last_token_usage":{"input_tokens":11, "output_tokens":2}
        }}));
        fs::write(&path, [
            header(),
            row(1, "response_item", json!({"type":"reasoning","body":"x".repeat(200*1024)})),
            count(2, 30),
            last(3),
            row(4, "response_item", json!({
                "type":"function_call","name":"spawn_agent","call_id":"do-not-save-id",
                "arguments":"do-not-save-query"
            })),
        ].concat()).unwrap();
        let (_, previous) = compare(&path, None);
        let previous = previous.unwrap();
        let suffix = [
            last(5),
            count(6, 61),
            row(7, "response_item", json!({
                "type":"function_call_output","call_id":"do-not-save-id",
                "output":{"agent_id":"nested","body":"do-not-save-result"}
            })),
            row(8, "event_msg", json!({"type":"item_completed","item":{
                "type":"SubAgentActivity","agent_thread_id":"nested"
            }})),
            row(9, "event_msg", json!({"type":"task_complete"})),
        ].concat();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(suffix.as_bytes()).unwrap();
        let (child, saved) = compare(&path, Some(&previous));
        assert_eq!(child.ended, Some("completed"));
        assert!(child.spawned.contains("nested"));
        assert_eq!(child.rounds.len(), 3);
        // A small suffix is replayed without writing the whole checkpoint.
        assert_eq!(saved.as_deref(), Some(previous.as_slice()));
        let state: Checkpoint = serde_json::from_slice(&previous).unwrap();
        let Some(Source::Plain(cursor)) = &state.layers[0].source else { panic!() };
        let mut input = UsageReader::open(&path, Some(cursor)).unwrap();
        let mut read_back = String::new();
        input.read_to_string(&mut read_back).unwrap();
        assert_eq!(read_back, suffix);
    }

    #[test]
    fn seeded_history_crosses_checkpoint_and_partial_line_does_not_advance() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        fs::write(&path, [
            row(0, "session_meta", json!({
                "parent_thread_id":"root", "subagent_history_start_ordinal":7
            })),
            count(1, 100), count(2, 200), count(3, 300),
        ].concat()).unwrap();
        let (first, previous) = compare(&path, None);
        assert!(first.rounds.is_empty());
        let saved = previous.unwrap();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(count(4, 400).as_bytes()).unwrap();
        let own = count(7, 20);
        file.write_all(&own.as_bytes()[..12]).unwrap();
        assert!(compare(&path, Some(&saved)).1.is_none());
        file.write_all(&own.as_bytes()[12..]).unwrap();
        file.write_all(row(8, "event_msg", json!({
            "type":"turn_aborted","reason":"interrupted"
        })).as_bytes()).unwrap();
        let (child, next) = compare(&path, Some(&saved));
        assert_eq!(child.rounds.len(), 1);
        assert_eq!(child.ended, Some("interrupted"));
        let next = next.unwrap();
        assert_eq!(compare(&path, Some(&next)).1.unwrap(), next);
    }

    #[test]
    fn mixed_ancestor_chain_revalidates_each_layer_and_fails_on_disappearance() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().join("rollout-2026-12-20T12-00-00-base.jsonl.zst");
        let prior = root.path().join("rollout-2026-12-20T12-00-01-worker_prior.jsonl");
        let path = root.path().join("rollout-2026-12-20T12-00-02-worker_active.jsonl");
        let seed = |total| [header(), count(1, total), count(2, 999)].concat();
        write_packed_usage_fixture(&base, &seed(20));
        let linked = |id, cut| row(0, "session_meta", json!({
            "parent_thread_id":"root",
            "history_base":{"thread_id":id,"end_ordinal_exclusive":cut}
        }));
        fs::write(&prior, [
            linked("base", 2), count(3, 50),
            row(4, "response_item", json!({"type":"function_call","name":"spawn_agent",
                "call_id":"do-not-save-cross-file-id"})),
        ].concat()).unwrap();
        fs::write(&path, [
            linked("prior", 5),
            row(5, "response_item", json!({"type":"function_call_output",
                "call_id":"do-not-save-cross-file-id","output":{"agent_id":"grandchild"}})),
            count(6, 70),
        ].concat()).unwrap();
        let (first, previous) = compare(&path, None);
        let saved = previous.unwrap();
        let state: Checkpoint = serde_json::from_slice(&saved).unwrap();
        assert_eq!(state.ancestors, ["prior", "base"]);
        assert_eq!(first.rounds.len(), 2);
        assert!(first.spawned.contains("grandchild"));
        assert_eq!(compare(&path, Some(&saved)).1.unwrap(), saved);
        write_packed_usage_fixture(&base, &seed(25));
        let (changed, updated) = compare(&path, Some(&saved));
        assert_ne!(first.rounds, changed.rounds);
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let mut snapshot = scan_rollouts(root.path(), true);
        snapshot.by_rollout_id.remove("base");
        assert!(read(&parser, &path, &snapshot, updated.as_deref()).is_err());
    }

    #[test]
    fn bad_records_reject_an_advance_and_a_rewrite_restarts_metering() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        fs::write(&path, [header(), count(1, 45)].concat()).unwrap();
        let (_, old) = compare(&path, None);
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        fs::write(&path, [header(), count(1, 45), "broken\n".to_owned()].concat()).unwrap();
        assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
        fs::write(&path, [header(), count(1, 8)].concat()).unwrap();
        let (new, saved) = compare(&path, old.as_deref());
        assert_eq!(new.rounds.len(), 1);
        assert_eq!(new.rounds[0].1.input_tokens, 3);
        assert_ne!(saved, old);
    }

    #[test]
    fn a_torn_tail_never_excuses_an_earlier_complete_error() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let short = [header(), count(1, 40)].concat();
        let long = [short.clone(), count(2, 50), count(3, 60)].concat();
        for prefix in [short, long] {
            fs::write(&path, &prefix).unwrap();
            let (_, old) = compare(&path, None);
            let snapshot = parser.usage_snapshot().unwrap();
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(b"bad\n{\"ordinal\":").unwrap();
            drop(file);
            // Cold header/body and resumed short-window/body paths.
            assert!(read(&parser, &path, &snapshot, None).is_err());
            assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
            for replacement in ["", " \n", "{}\n", "{\"type\":", "broken\n{"] {
                fs::write(&path, replacement).unwrap();
                assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
            }
            fs::write(&path, header()).unwrap();
            assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
        }
    }

    #[test]
    fn utf8_may_end_mid_character_only_at_the_unterminated_tail() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        fs::write(&path, [header(), count(1, 40)].concat()).unwrap();
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        let (expected, old) = compare(&path, None);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"text\":\"\xe4\xb8").unwrap();
        let (partial, saved, _) = read(&parser, &path, &snapshot, old.as_deref()).unwrap();
        assert_eq!(partial.rounds, expected.rounds);
        assert!(saved.is_none());
        file.write_all(b"\n{").unwrap();
        assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
    }

    #[test]
    fn ancestors_must_be_usable_even_when_child_has_no_new_cursor() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        let base = root.path().join("rollout-2026-12-20T11-00-00-base.jsonl");
        let link = row(0, "session_meta", json!({
            "parent_thread_id":"root",
            "history_base":{"thread_id":"base", "end_ordinal_exclusive":2}
        }));
        fs::write(&path, [link, count(2, 40)].concat()).unwrap();
        fs::write(&base, [header(), count(1, 20)].concat()).unwrap();
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        let (expected, old) = compare(&path, None);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"ordinal\":").unwrap();
        let (now, next, bases) = read(&parser, &path, &snapshot, old.as_deref()).unwrap();
        assert_eq!(expected.rounds, now.rounds);
        assert_eq!(bases, ["base"]);
        assert!(next.is_none());

        let only_header = header();
        for broken in ["", "\n", "{}\n", only_header.as_str(), "broken\n{"] {
            fs::write(&base, broken).unwrap();
            assert!(read(&parser, &path, &snapshot, old.as_deref()).is_err());
            assert!(read(&parser, &path, &snapshot, None).is_err());
        }
    }

    #[test]
    fn archive_reuse_rejects_damage_and_never_writes_untrusted_identifiers() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl.zst");
        write_packed_usage_fixture(&path, &[header(), count(1, 35)].concat());
        let saved = compare(&path, None).1.unwrap();
        assert_eq!(compare(&path, Some(&saved)).1.unwrap(), saved);
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        fs::write(&path, b"not a zstd frame").unwrap();
        assert!(read(&parser, &path, &snapshot, Some(&saved)).is_err());
        write_packed_usage_fixture(&path, &row(0, "session_meta", json!({
            "parent_thread_id":"do-not-save/private/path"
        })));
        // A previously metered worker that loses all its counters is
        // rejected before serialization. A cold import has no such
        // evidence, but even there an unsafe identifier must not persist.
        assert!(read(&parser, &path, &snapshot, Some(&saved)).is_err());
        assert!(compare(&path, None).1.is_none());
    }

    #[test]
    fn metered_worker_continuation_without_new_tokens_reuses_ancestor_layer() {
        let root = tempfile::tempdir().unwrap();
        let v0 = root.path().join("rollout-2026-12-20T12-00-00-worker.jsonl");
        let v1 = root.path().join("rollout-2026-12-20T12-00-05-worker_rev1.jsonl");
        fs::write(&v0, [header(), count(1, 40)].concat()).unwrap();
        let (first, saved_v0) = compare(&v0, None);
        let saved_v0 = saved_v0.unwrap();

        // A continuation/revert file linked to `worker` may not have recorded
        // a new token_count yet. Positional layer matching must not reject it,
        // and the cached `worker` layer must still be enforced at layer 1.
        fs::write(
            &v1,
            [row(
                0,
                "session_meta",
                json!({
                    "parent_thread_id": "root",
                    "history_base": { "thread_id": "worker", "end_ordinal_exclusive": 5 }
                }),
            )]
            .concat(),
        )
        .unwrap();
        let (continued, saved_v1) = compare(&v1, Some(&saved_v0));
        assert_eq!(continued.rounds, first.rounds);
        let saved_v1 = saved_v1.unwrap();
        let state: Checkpoint = serde_json::from_slice(&saved_v1).unwrap();
        assert_eq!(state.ancestors, ["worker"]);
        assert_eq!(
            state.layers[0].rollout_id.as_deref(),
            Some("rev1")
        );
        assert_eq!(state.layers[1].rollout_id.as_deref(), Some("worker"));

        // Truncating the metered ancestor still fails closed.
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        let snapshot = parser.usage_snapshot().unwrap();
        fs::write(&v0, header()).unwrap();
        assert!(read(&parser, &v1, &snapshot, Some(&saved_v1)).is_err());
    }
}
