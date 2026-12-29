//! A usage-only projection of a stable AGY SQLite snapshot. An in-place
//! update can change ANY earlier step, so we validate the entire dependency
//! set for a direct hit. On a miss usage_steps proves which blocks can
//! still be replayed inside the primary SQLite read transaction.
//!
//! Only compiled where strict SQLite header validation is available. Paths,
//! messages, card payloads and uploaded data are never serialized. The outer
//! usage_cursor codec binds this disposable cache to the session id.

use super::{AgyDetailCacheMeta, AntigravityParser, SessionParse};
use crate::models::{ContentBlock, ConversationDetail, MessageTurn, SessionStats, TurnRole, TurnUsage};
use crate::parsers::detail_cache::DependencyState;
use crate::parsers::sqlite_ro::{strict_header_fingerprint, SqliteHeaderFingerprint};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;

// v1 did not distinguish borrowed launches from verified ownership.
// v2 has ownership evidence but predates first-charge timestamps. Reuse
// that evidence, never those dates, when this session is next synced.
const VERSION: u8 = 3;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_TURNS: usize = 4096;
const MAX_CHILDREN: usize = 256;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: u8,
    primary: [u8; 32],
    children: Vec<(String, Option<[u8; 32]>, bool)>,
    model: Option<String>,
    stats: Option<SessionStats>,
    started: DateTime<Utc>,
    ended: Option<DateTime<Utc>>,
    message_count: u32,
    watermark: Option<u64>,
    turns: Vec<Turn>,
}

#[derive(Serialize, Deserialize)]
struct Turn {
    id: String,
    role: TurnRole,
    visible_prompt: bool,
    timestamp: DateTime<Utc>,
    completed_at: Option<DateTime<Utc>>,
    duration_ms: Option<u64>,
    model: Option<String>,
    usage: Option<TurnUsage>,
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(super) fn valid_model(model: Option<&str>) -> bool {
    model.is_none_or(|name| {
        name.len() <= 160
            && name.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b' ' | b'(' | b')')
            })
    })
}

impl Turn {
    fn capture(turn: &MessageTurn) -> Option<Self> {
        if !valid_id(&turn.id) || !valid_model(turn.model.as_deref()) {
            return None;
        }
        Some(Self {
            id: turn.id.clone(),
            role: turn.role.clone(),
            // usage_blocks has already reduced each prompt to its visibility.
            visible_prompt: matches!(turn.role, TurnRole::User) && !turn.blocks.is_empty(),
            timestamp: turn.timestamp,
            completed_at: turn.completed_at,
            duration_ms: turn.duration_ms,
            model: turn.model.clone(),
            usage: turn.usage.clone(),
        })
    }

    fn restore(self) -> MessageTurn {
        MessageTurn {
            id: self.id,
            role: self.role,
            blocks: if self.visible_prompt {
                vec![ContentBlock::Text { text: ".".into() }]
            } else {
                Vec::new()
            },
            timestamp: self.timestamp,
            completed_at: self.completed_at,
            duration_ms: self.duration_ms,
            model: self.model,
            usage: self.usage,
            agent_message_id: None,
            send_id: None,
            extension_appended: Vec::new(),
        }
    }
}

pub(super) fn save(
    db_path: &Path,
    detail: &ConversationDetail,
    meta: &AgyDetailCacheMeta,
) -> Option<Vec<u8>> {
    // A file-backed image can be the only evidence for a prompt. Avoid
    // storing its path: use the existing validated RAM cache in that case.
    if !meta.upload_deps.is_empty()
        || !detail.synthetic_timestamp_turn_ids.is_empty()
        || detail.turns.len() > MAX_TURNS
        || meta.subagents.len() > MAX_CHILDREN
        || !valid_model(detail.summary.model.as_deref())
    {
        return None;
    }

    let primary = meta.primary_fp.usage_digest(db_path)?;
    let mut children = Vec::with_capacity(meta.subagents.len());
    for (id, path, state, owned) in &meta.subagents {
        if !valid_id(id) {
            return None;
        }
        let stamp = match (path, state) {
            (Some(path), DependencyState::Verified(fp)) => Some(fp.usage_digest(path)?),
            (None, DependencyState::Absent) => None,
            _ => return None,
        };
        children.push((id.clone(), stamp, *owned));
    }

    let snapshot = Snapshot {
        version: VERSION,
        primary,
        children,
        model: detail.summary.model.clone(),
        stats: detail.session_stats.clone(),
        started: detail.summary.started_at,
        ended: detail.summary.ended_at,
        message_count: detail.summary.message_count,
        watermark: detail.transcript_watermark,
        turns: detail.turns.iter().map(Turn::capture).collect::<Option<_>>()?,
    };
    let bytes = serde_json::to_vec(&snapshot).ok()?;
    (bytes.len() <= MAX_BYTES).then_some(bytes)
}

// Keep the changing summary out of the sealed turn blocks. Child stamps
// are already available in the independently bound watch.
type Frames = std::collections::BTreeMap<String, Vec<u8>>;

pub(super) fn upgrade(id: &str, raw: &[u8]) -> Option<Vec<u8>> {
    let snapshot: Snapshot = serde_json::from_slice(raw).ok()?;
    if snapshot.children.is_empty() {
        return None;
    }
    let watch = serde_json::to_vec(&snapshot.children).ok()?;
    let mut frames = Frames::new();
    let block = crate::parsers::usage_blocks::pack_block(id, "watch", &watch)?;
    frames.insert("watch".into(), block);
    split(id, raw, &mut frames)?;
    crate::parsers::usage_blocks::encode(&frames)
}

pub(super) fn split(id: &str, raw: &[u8], blocks: &mut Frames) -> Option<()> {
    use crate::parsers::usage_blocks::pack_block;
    let mut snapshot: Snapshot = serde_json::from_slice(raw).ok()?;
    let turns = std::mem::take(&mut snapshot.turns);
    let watched = !snapshot.children.is_empty();
    snapshot.children.clear();
    let header = serde_json::to_vec(&(snapshot, turns.len(), watched)).ok()?;
    for (i, chunk) in turns.chunks(64).enumerate() {
        let key = format!("agy:t{i}");
        let data = serde_json::to_vec(chunk).ok()?;
        blocks.insert(key.clone(), pack_block(id, &key, &data)?);
    }
    blocks.insert("agy:summary".into(), pack_block(id, "agy:summary", &header)?);
    Some(())
}

pub(super) fn join(id: &str, blocks: &Frames) -> Option<Vec<u8>> {
    let unpack = |key: &str| crate::parsers::usage_blocks::unpack_block(id, key, blocks.get(key)?);
    let (mut snapshot, count, watched): (Snapshot, usize, bool) =
        serde_json::from_slice(&unpack("agy:summary")?).ok()?;
    if count > MAX_TURNS || watched != blocks.contains_key("watch") {
        return None;
    }
    if watched {
        snapshot.children = serde_json::from_slice(&unpack("watch")?).ok()?;
    }
    let mut size = 0;
    for i in 0..count.div_ceil(64) {
        let data = unpack(&format!("agy:t{i}"))?;
        size += data.len();
        if size > MAX_BYTES {
            return None;
        }
        let chunk: Vec<Turn> = serde_json::from_slice(&data).ok()?;
        snapshot.turns.extend(chunk);
    }
    if snapshot.turns.len() != count {
        return None;
    }
    serde_json::to_vec(&snapshot).ok()
}

/// Keep ownership evidence separate from the cached totals. A changed
/// sibling invalidates the totals but cannot excuse a missing billed child.
#[derive(Default)]
pub(super) struct Previous {
    pub(super) owned: std::collections::HashSet<String>,
}

fn unavailable() -> super::ParseError {
    super::ParseError::Io(std::io::Error::other(
        "previously billed antigravity database is unavailable",
    ))
}

impl Previous {
    pub(super) fn remember(&mut self, deps: &[super::AgySubagentDep]) {
        for (id, _, state, owned) in deps {
            if *owned && state.is_verified() {
                self.owned.insert(id.clone());
            }
        }
    }

    /// Check the NEW dependency graph before accepting either a cache hit or
    /// a fresh parse. Edges removed by a parent edit are no longer required.
    pub(super) fn check(&self, deps: &[super::AgySubagentDep]) -> Result<(), super::ParseError> {
        for (id, path, _, _) in deps {
            if self.owned.contains(id)
                && !path.as_ref().is_some_and(|p| {
                    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 0)
                })
            {
                return Err(unavailable());
            }
        }
        Ok(())
    }

    pub(super) fn restore(
        &mut self,
        parser: &AntigravityParser,
        id: &str,
        db_path: &Path,
        live: Option<&SqliteHeaderFingerprint>,
        bytes: &[u8],
    ) -> Result<Option<ConversationDetail>, super::ParseError> {
        if bytes.len() > MAX_BYTES {
            return Ok(None);
        }
        let Ok(snapshot) = serde_json::from_slice::<Snapshot>(bytes) else {
            return Ok(None);
        };
        if !matches!(snapshot.version, 2 | VERSION)
            || snapshot.turns.len() > MAX_TURNS
            || snapshot.children.len() > MAX_CHILDREN
            || snapshot.children.iter().any(|(child, _, _)| !valid_id(child))
        {
            return Ok(None);
        }
        let parent_matches = live.and_then(|fp| fp.usage_digest(db_path)) == Some(snapshot.primary);
        if !parent_matches && super::is_placeholder_db(db_path) {
            return Err(unavailable());
        }
        let mut matches = parent_matches && snapshot.version == VERSION;
        for (child, stamp, owned) in &snapshot.children {
            if *owned && stamp.is_some() {
                self.owned.insert(child.clone());
            }
            if !parent_matches || snapshot.version != VERSION {
                // The fresh graph will re-resolve whichever edges survived.
                continue;
            }
            // Check all dependencies even after a miss. A missing grandchild
            // may no longer be referenced if its own parent was rewritten.
            matches &= match (parser.resolve_db(child), stamp) {
                (None, None) => true,
                (Some(path), Some(expected)) => match strict_header_fingerprint(&path) {
                    DependencyState::Verified(fp) => fp.usage_digest(&path) == Some(*expected),
                    _ => false,
                },
                _ => false,
            };
        }
        if !matches {
            return Ok(None);
        }

        let parsed = SessionParse {
            first_ts: Some(snapshot.started),
            last_ts: snapshot.ended,
            message_count: snapshot.message_count,
            model: snapshot.model,
            ..Default::default()
        };
        Ok(Some(ConversationDetail {
            summary: parser.summary_from(id, &parsed),
            session_stats: snapshot.stats,
            turns: snapshot.turns.into_iter().map(Turn::restore).collect(),
            transcript_watermark: snapshot.watermark,
            synthetic_timestamp_turn_ids: Vec::new(),
        }))
    }
}
