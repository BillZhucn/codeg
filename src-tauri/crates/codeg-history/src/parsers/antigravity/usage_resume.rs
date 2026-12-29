//! The compact watch is independently recoverable. A damaged replay block
//! may cost a reparse, but must not let a missing worker erase prior usage.
use super::{
    usage_children, usage_snapshot, usage_steps, AgentEnv, AgySubagentDep, AntigravityParser,
    ConversationDetail, DetailMode, ParseError,
};
use crate::parsers::{
    detail_cache::DependencyState, sqlite_ro::{strict_header_fingerprint, SqliteHeaderFingerprint},
    usage_blocks, usage_cursor,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

type Frames = BTreeMap<String, Vec<u8>>;
type Digest = [u8; 32];

// A WAL above the strict validation budget may keep growing. Changes in
// size or modification time can *request* a fresh transaction. This hint is
// never proof that a step group or child can be replayed.
fn change_hint(path: &Path) -> Option<Digest> {
    use sha2::{Digest as _, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"agy-probe");
    for p in [path.to_owned(), crate::parsers::sqlite_ro::wal_path(path)] {
        let meta = match std::fs::metadata(p) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        hash.update(meta.len().to_le_bytes());
        let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        hash.update(modified.as_nanos().to_le_bytes());
    }
    Some(hash.finalize().into())
}

#[derive(Default, Serialize, Deserialize)]
struct Watch(Vec<(String, Option<Digest>, bool)>);

impl Watch {
    fn decode(id: &str, frame: &[u8]) -> Option<Self> {
        let raw = usage_blocks::unpack_block(id, "watch", frame)?;
        let watch: Self = serde_json::from_slice(&raw).ok()?;
        (!watch.0.is_empty() && watch.0.iter().all(|(child, _, _)| usage_snapshot::valid_id(child)))
            .then_some(watch)
    }

    fn changed(&self, parser: &AntigravityParser) -> bool {
        self.0.iter().any(|(child, previous, _)| {
            // decode() accepted only simple IDs. A readable, non-empty
            // primary always wins over a legacy or fallback copy.
            let primary = parser.base_dir.join(format!("{child}.db"));
            if let Some(now) = crate::parsers::sqlite_ro::probe_usage_digest(&primary) {
                return Some(now) != *previous;
            }
            let Some(path) = parser.resolve_db(child) else {
                return previous.is_some();
            };
            match strict_header_fingerprint(&path) {
                DependencyState::Verified(fp) => fp.usage_digest(&path) != *previous,
                DependencyState::Unverifiable => change_hint(&path)
                    .is_some_and(|hint| Some(hint) != *previous),
                DependencyState::Absent => previous.is_some(),
            }
        })
    }
}

/// Check only the registered descendants. A settled missing parent cannot
/// be parsed until its source reappears.
pub fn changed_usage_children(
    env: &AgentEnv,
    rows: &[(i32, String, Vec<u8>)],
) -> HashSet<i32> {
    let parser = AntigravityParser::for_env(env);
    rows.iter().filter_map(|(key, id, data)| {
        if !crate::parsers::is_safe_subagent_id(id)
            || (!parser.base_dir.join(format!("{id}.db")).is_file() && parser.resolve_db(id).is_none())
        {
            return None;
        }
        Watch::decode(id, data).is_none_or(|w| w.changed(&parser)).then_some(*key)
    }).collect()
}

pub(super) struct Replay {
    pub(super) main: usage_steps::Main,
    pub(super) children: usage_children::Cache,
    old: Option<Watch>,
    damaged: bool,
    next: Watch,
}

fn incomplete() -> ParseError {
    ParseError::Io(std::io::Error::other("unstable AGY accounting dependencies"))
}

impl Replay {
    pub(super) fn seed(&self, previous: &mut usage_snapshot::Previous) {
        if let Some(watch) = &self.old {
            for (id, _, owned) in &watch.0 {
                if *owned {
                    previous.owned.insert(id.clone());
                }
            }
        }
    }

    pub(super) fn observe(
        &mut self,
        parser: &AntigravityParser,
        path: &Path,
        primary: &DependencyState<SqliteHeaderFingerprint>,
        deps: &[AgySubagentDep],
    ) -> Result<(), ParseError> {
        if (self.damaged || self.old.is_some()) && super::is_placeholder_db(path) {
            return Err(incomplete());
        }
        for (child, file, state, owned) in deps {
            let stamp = match (file, state) {
                (None, DependencyState::Absent) => None,
                (Some(p), DependencyState::Verified(fp)) => fp.usage_digest(p),
                (Some(p), _) => Some(change_hint(p).ok_or_else(incomplete)?),
                _ => return Err(incomplete()),
            };
            if self.damaged && !*owned && stamp.is_none() {
                return Err(incomplete());
            }
            if parser.resolve_db(child) != *file {
                return Err(incomplete());
            }
            if let Some(p) = file {
                if strict_header_fingerprint(p) != *state {
                    return Err(incomplete());
                }
            }
            self.next.0.push((child.clone(), stamp, *owned));
        }
        if strict_header_fingerprint(path) != *primary {
            return Err(incomplete());
        }
        Ok(())
    }

    fn finish(self, id: &str, raw: Option<Vec<u8>>) -> Option<Vec<u8>> {
        let mut blocks = self.children.finish();
        self.main.emit(&mut blocks, !self.next.0.is_empty());
        if !self.next.0.is_empty() {
            let data = serde_json::to_vec(&self.next).ok()?;
            blocks.insert("watch".into(), usage_blocks::pack_block(id, "watch", &data)?);
        }
        if blocks.is_empty() {
            return usage_cursor::pack(id, raw.as_deref()?, false);
        }
        if let Some(data) = &raw {
            let _ = usage_snapshot::split(id, data, &mut blocks);
        }
        usage_blocks::encode(&blocks).or_else(|| {
            // Never evict dependency evidence to make room for replay data.
            if let Some(watch) = blocks.remove("watch") {
                usage_blocks::watch_only(watch)
            } else {
                usage_cursor::pack(id, raw.as_deref()?, false)
            }
        })
    }
}

pub(super) fn read(
    parser: &AntigravityParser,
    id: &str,
    previous: Option<&[u8]>,
    mode: DetailMode<'_>,
) -> Result<(ConversationDetail, Option<Vec<u8>>), ParseError> {
    let projection = matches!(mode, DetailMode::Projection);
    let mut blocks = Frames::new();
    let mut raw = None;
    if let Some(bytes) = previous {
        if let Some((_, parts)) = usage_blocks::split(bytes) {
            blocks.extend(parts);
            if projection {
                raw = usage_snapshot::join(id, &blocks);
            }
        } else if projection {
            raw = usage_cursor::unpack(id, bytes);
        }
    }
    let old = blocks.get("watch").and_then(|data| Watch::decode(id, data));
    let damaged = old.is_none() && blocks.contains_key("watch");
    if damaged {
        raw = None;
    }
    let mut replay = Replay {
        children: usage_children::Cache::new(&blocks),
        main: usage_steps::Main::new(blocks),
        old,
        damaged,
        next: Watch::default(),
    };
    let (detail, saved) = parser.read_detail(
        id, mode, raw.as_deref(), &ConversationDetail::clone, Some(&mut replay),
    )?;
    if let Some(bytes) = saved.as_deref().filter(|_| saved == raw) {
        // Register children on the first regular hit of a legacy snapshot.
        // No source reparse or global stamp reset is required.
        let upgraded = replay.old.is_none()
            .then(|| usage_snapshot::upgrade(id, bytes)).flatten();
        return Ok((detail, upgraded.or_else(|| previous.map(<[u8]>::to_vec))));
    }
    Ok((detail, replay.finish(id, saved)))
}
