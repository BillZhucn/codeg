//! Storage layout for large Codex checkpoints. The event log is append-only
//! but the cursor at its front and the sorted tool tables at its end are not.
//! Keep the original JSON bytes of the events, including their escaping; a
//! block boundary need not coincide with either an event or a UTF-8 scalar.

use std::collections::BTreeMap;
use std::ops::Range;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

const BLOCK: usize = 96 * 1024;
const LIMIT: usize = 16 * 1024 * 1024;

// Borrow the three growing fields directly from the wire representation.
// This scans the events without allocating and unescaping each JSON string.
#[derive(Deserialize)]
struct Layout<'a> {
    #[serde(borrow)]
    events: &'a RawValue,
    #[serde(borrow)]
    tools: Tools<'a>,
    #[serde(borrow)]
    shell: Shell<'a>,
}

#[derive(Deserialize)]
struct Tools<'a> {
    #[serde(borrow)]
    calls: &'a RawValue,
}

#[derive(Deserialize)]
struct Shell<'a> {
    #[serde(borrow)]
    folds: &'a RawValue,
}

type Table<'a> = BTreeMap<&'a str, &'a RawValue>;

#[derive(Default, Deserialize, Serialize)]
struct Entries<'a> {
    #[serde(borrow)]
    calls: Table<'a>,
    #[serde(borrow)]
    folds: Table<'a>,
}

impl Entries<'_> {
    fn is_empty(&self) -> bool {
        self.calls.is_empty() && self.folds.is_empty()
    }

    // Reserve once. Growing a filled event vector even by a single tool
    // entry would otherwise double the capacity of nearly every block.
    fn encoded_capacity(&self) -> usize {
        if self.is_empty() {
            return 0;
        }
        32 + self.calls.iter().chain(&self.folds)
            .map(|(k, v)| k.len() + v.get().len() + 4)
            .sum::<usize>()
    }

    fn write(&self, out: &mut Vec<u8>) -> Option<()> {
        if !self.is_empty() {
            serde_json::to_writer(out, self).ok()?;
        }
        Some(())
    }
}

fn span(raw: &[u8], field: &RawValue) -> Option<Range<usize>> {
    let text = field.get();
    let start = (text.as_ptr() as usize).checked_sub(raw.as_ptr() as usize)?;
    Some(start..start.checked_add(text.len())?)
}

fn key(index: usize) -> String {
    format!("m{index:03}")
}

/// The header stores the event byte count and the four spans *around*
/// events, tools.calls and shell.folds. This preserves every other field
/// verbatim, including fork evidence, live shell aliases and pending calls.
/// Unrecognized ids stay in the header too: placement is not accounting.
pub(in crate::parsers) fn split(raw: &[u8]) -> Option<Vec<(String, Vec<u8>)>> {
    if raw.len() <= BLOCK || raw.len() > LIMIT {
        return None;
    }
    let view: Layout<'_> = serde_json::from_slice(raw).ok()?;
    let events = view.events.get();
    if !events.starts_with('[') {
        return None;
    }
    let e = span(raw, view.events)?;
    let c = span(raw, view.tools.calls)?;
    let f = span(raw, view.shell.folds)?;
    let mut header = (events.len() as u32).to_le_bytes().to_vec();
    for part in [
        raw.get(..e.start)?,
        raw.get(e.end..c.start)?,
        raw.get(c.end..f.start)?,
        raw.get(f.end..)?,
    ] {
        header.extend_from_slice(&(part.len() as u32).to_le_bytes());
        header.extend_from_slice(part);
    }

    let mut live = Entries {
        calls: serde_json::from_str(view.tools.calls.get()).ok()?,
        folds: serde_json::from_str(view.shell.folds.get()).ok()?,
    };
    let count = events.len().div_ceil(BLOCK);
    let mut grouped: Vec<_> = (0..count).map(|_| Entries::default()).collect();
    // opaque_id is 32 hex digits. Match quoted ids in the *whole* escaped
    // array so an id crossing a chunk boundary is still associated with its
    // first occurrence. The actual map lookup decides what moves.
    for (pos, _) in events.match_indices("\\\"") {
        if live.is_empty() {
            break;
        }
        let start = pos + 2;
        let end = start + 32;
        if events.as_bytes().get(end..end + 2) != Some(b"\\\"".as_slice()) {
            continue;
        }
        let Some(id) = events.get(start..end) else {
            continue;
        };
        let local = &mut grouped[pos / BLOCK];
        if let Some((k, v)) = live.calls.remove_entry(id) {
            local.calls.insert(k, v);
        }
        if let Some((k, v)) = live.folds.remove_entry(id) {
            local.folds.insert(k, v);
        }
    }

    live.write(&mut header)?;
    let mut blocks = Vec::with_capacity(count + 1);
    blocks.push((key(0), header));
    for (chunk, entries) in events.as_bytes().chunks(BLOCK).zip(grouped) {
        let mut bytes = Vec::with_capacity(chunk.len() + entries.encoded_capacity());
        bytes.extend_from_slice(chunk);
        entries.write(&mut bytes)?;
        blocks.push((key(blocks.len()), bytes));
    }
    let encoded = blocks.iter().map(|(_, bytes)| bytes.len()).sum::<usize>();
    (encoded <= LIMIT).then_some(blocks)
}

fn take<'a>(rest: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (data, tail) = rest.split_at_checked(len)?;
    *rest = tail;
    Some(data)
}

fn length(rest: &mut &[u8]) -> Option<usize> {
    Some(u32::from_le_bytes(take(rest, 4)?.try_into().ok()?) as usize)
}

fn section<'a>(rest: &mut &'a [u8]) -> Option<&'a [u8]> {
    let size = length(rest)?;
    take(rest, size)
}

fn merge<'a>(all: &mut Entries<'a>, bytes: &'a [u8]) -> Option<()> {
    if !bytes.is_empty() {
        let part: Entries<'_> = serde_json::from_slice(bytes).ok()?;
        for (target, entries) in [(&mut all.calls, part.calls), (&mut all.folds, part.folds)] {
            for (id, value) in entries {
                if target.insert(id, value).is_some() {
                    return None;
                }
            }
        }
    }
    Some(())
}

/// The outer codec checks the complete block set. Reject holes,
/// duplicate table entries and malformed lengths before reassembly.
pub(in crate::parsers) fn join(mut blocks: Vec<(String, Vec<u8>)>) -> Option<Vec<u8>> {
    if blocks.len() < 2 || blocks.len() > LIMIT.div_ceil(BLOCK) + 1 {
        return None;
    }
    blocks.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let mut size = 0_usize;
    for (i, (name, bytes)) in blocks.iter().enumerate() {
        size = size.checked_add(bytes.len())?;
        if size > LIMIT || *name != key(i) {
            return None;
        }
    }
    let mut header = blocks[0].1.as_slice();
    let mut remaining = length(&mut header)?;
    if remaining > LIMIT || remaining.div_ceil(BLOCK) != blocks.len() - 1 {
        return None;
    }
    let before_events = section(&mut header)?;
    let before_calls = section(&mut header)?;
    let before_folds = section(&mut header)?;
    let tail = section(&mut header)?;
    let mut entries = Entries::default();
    merge(&mut entries, header)?;

    let mut raw = Vec::with_capacity(size);
    raw.extend_from_slice(before_events);
    for (_, bytes) in &blocks[1..] {
        let (events, tables) = bytes.split_at_checked(remaining.min(BLOCK))?;
        remaining -= events.len();
        raw.extend_from_slice(events);
        merge(&mut entries, tables)?;
    }
    raw.extend_from_slice(before_calls);
    serde_json::to_writer(&mut raw, &entries.calls).ok()?;
    raw.extend_from_slice(before_folds);
    serde_json::to_writer(&mut raw, &entries.folds).ok()?;
    raw.extend_from_slice(tail);
    (raw.len() <= LIMIT).then_some(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // An id straddles the first boundary. The new id sorts *before* all
    // existing calls and folds, so splitting the raw tool tables by offset
    // would invalidate their old chunks.
    fn fixture(append: bool) -> Vec<u8> {
        let old = "e".repeat(32);
        let new = "0".repeat(32);
        let mut events = vec![
            format!("{}\"{old}\"", "a".repeat(BLOCK - 16)),
            "b".repeat(BLOCK + 512),
        ];
        let mut calls = BTreeMap::from([
            (old.clone(), json!("Shell")),
            ("f".repeat(32), json!({"Question": 3})),
        ]);
        let mut folds = BTreeMap::from([(old, "2".repeat(32))]);
        if append {
            events.push(format!("\"{new}\""));
            calls.insert(new.clone(), json!("Script"));
            folds.insert(new, "5".repeat(32));
        }
        serde_json::to_vec(&json!({
            "version":2,
            "cursor":{"offset": if append { 1234567 } else { 90345 }},
            "fork":{"foreign":[[2,8]]},
            "events":events,
            "tools":{"calls":calls,"running":["314"],"pending_scripts":[],"pending_polls":[]},
            "shell":{"aliases":{"abc":"23"},"folds":folds,"partial":append}
        })).unwrap()
    }

    #[test]
    fn balanced_append_changes_only_header_and_tail() {
        let before = fixture(false);
        let after = fixture(true);
        let old = split(&before).unwrap();
        let mut new = split(&after).unwrap();
        assert_eq!(old.len(), 4);
        assert_eq!(old[1..3], new[1..3]);
        assert_ne!(old[0], new[0]);
        assert_ne!(old[3], new[3]);
        let placed: Entries<'_> = serde_json::from_slice(&old[1].1[BLOCK..]).unwrap();
        assert_eq!((placed.calls.len(), placed.folds.len()), (1, 1));
        assert_eq!(join(old).unwrap(), before);
        new.reverse();
        assert_eq!(join(new).unwrap(), after);
    }

    #[test]
    fn event_chunks_are_bytes_not_json_or_character_boundaries() {
        let raw = serde_json::to_vec(&json!({
            "events":[format!("{}界", "a".repeat(BLOCK - 4))],
            "tools":{"calls":{}},
            "shell":{"folds":{}}
        })).unwrap();
        let parts = split(&raw).unwrap();
        assert!(std::str::from_utf8(&parts[1].1).is_err());
        assert_eq!(join(parts).unwrap(), raw);
        assert!(split(&vec![b'x'; BLOCK]).is_none());
        assert!(split(&vec![b'x'; BLOCK + 1]).is_none());
    }

    #[test]
    fn rejects_missing_duplicate_or_malformed_blocks() {
        let parts = split(&fixture(true)).unwrap();
        assert!(join(parts[..3].to_vec()).is_none());
        let mut broken = parts.clone();
        broken[2].0 = key(1);
        assert!(join(broken).is_none());
        let mut broken = parts.clone();
        broken[0].1[..4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(join(broken).is_none());
        let mut broken = parts.clone();
        broken[1].1.truncate(BLOCK - 1);
        assert!(join(broken).is_none());
        let mut broken = parts.clone();
        broken[2].1.extend_from_slice(&parts[1].1[BLOCK..]);
        assert!(join(broken).is_none());
    }
}
