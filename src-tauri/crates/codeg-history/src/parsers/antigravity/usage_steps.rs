//! Replay sealed AGY step groups, then use the normal turn projector. Later
//! tool answers, backfilled models, wakeups and ownership can all change how
//! earlier steps are billed. Never append pre-summed totals.
use super::{
    backfill_step_models, decode_step, display_model_name, read_detail_models,
    try_read_trajectory_metadata_from_conn, usage_projection, usage_snapshot, Connection,
    GenModels, ModelInfo, Step, TrajectoryMetadata, TrajectorySteps,
};
use crate::parsers::{
    sqlite_ro::{agy_tail, SqliteHeaderFingerprint},
    usage_blocks,
};
use prost::Message;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

type Frames = BTreeMap<String, Vec<u8>>;
const GROUP: usize = 64;
const MAX_ROWS: usize = GROUP * 128;
const MAX_FRAME: usize = 256 * 1024;
const MAX_BUFFER: usize = 4 * 1024 * 1024;
const HEADER: &str = "agy:main1";
const MODELS: &str = "agy:models2";

#[derive(Serialize, Deserialize)]
struct Index {
    primary: [u8; 32],
    rows: usize,
    tail: Option<agy_tail::Anchor>,
    // Absent on previous checkpoints. None must never mean an empty table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    requests: Option<Vec<Request>>,
}

// Only the few request rows that contribute a model alias. Keep the source
// idx so a rewritten tail can reveal an older value for the very same key.
// Request bodies, response ids and messages never enter this index.
#[derive(Serialize, Deserialize)]
struct Request(i64, String, i32, String);

fn read_models(
    conn: &Connection,
    steps: &[Step],
    prior: Option<Index>,
    tail: Option<&agy_tail::Anchor>,
    invalid: &mut bool,
) -> super::QueryResult<(GenModels, Option<Vec<Request>>)> {
    if !steps.iter().any(super::needs_gen_model) {
        return Ok((GenModels::default(), None));
    }
    // Response-specific overrides apply only to discarded attempts. In
    // that case retain the complete lookup rather than persisting every id.
    let Some(now) = tail.filter(|a| a.tracks_models() && !steps.iter().any(Step::is_discarded_planner_attempt)) else {
        let mut models = read_detail_models(conn, steps, true, invalid)?;
        models.by_response_id = models.by_response_id.into_iter().map(|(key, value)| {
            (format!("{:x}", Sha256::digest(key.as_bytes())), value)
        }).collect();
        return Ok((models, None));
    };
    let mut models = GenModels::default();
    let mut saved = Some(Vec::new());
    let mut through = None;
    if let Some(old) = prior {
        if let (Some(then), Some(mut entries)) = (old.tail, old.requests) {
            if let Some(bound) = agy_tail::models_through(&then, now) {
                entries.retain(|r| r.0 <= bound);
                for Request(_, execution, model, name) in &entries {
                    models.record_request(execution, *model, name);
                }
                saved = Some(entries);
                if bound == i64::MAX {
                    return Ok((models, saved));
                }
                through = Some(bound);
            }
        }
    }
    let mut stmt = conn.prepare(if through.is_some() {
        "SELECT idx, data FROM gen_metadata WHERE idx > ?1 ORDER BY idx"
    } else {
        "SELECT idx, data FROM gen_metadata ORDER BY idx"
    })?;
    let mut rows = match through {
        Some(bound) => stmt.query([bound])?,
        None => stmt.query([])?,
    };
    while let Some(row) = rows.next()? {
        let data: Vec<u8> = row.get(1)?;
        let Ok(gen) = super::GenMetadata::decode(data.as_slice()) else {
            *invalid = true;
            break;
        };
        let Some(request) = gen.request else { continue };
        let name = request.model_name.trim();
        if name.is_empty() {
            continue;
        }
        models.record_request(&gen.execution_id, request.model, name);
        if let Some(entries) = &mut saved {
            if entries.len() < 64
                && (gen.execution_id.is_empty() || usage_snapshot::valid_id(&gen.execution_id))
                && usage_snapshot::valid_model(Some(name))
            {
                entries.push(Request(row.get(0)?, gen.execution_id, request.model, name.to_owned()));
            } else {
                // A large mapping still works; just don't rewrite it on every append.
                saved = None;
            }
        }
    }
    Ok((models, saved))
}

#[derive(Default)]
pub(super) struct Main {
    previous: Frames,
    next: Frames,
}

fn key(i: usize) -> String {
    format!("agy:s1:{i}")
}

// The checksum covers the full source bytes, including the ordered rowids,
// not just the reduced fields or AGY's denormalized metadata column.
fn checksum(rows: &[(i64, Vec<u8>)]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for (idx, payload) in rows {
        hash.update(idx.to_le_bytes());
        hash.update((payload.len() as u64).to_le_bytes());
        hash.update(payload);
    }
    hash.finalize().into()
}

fn unpack(
    raw: &[u8],
    digest: Option<[u8; 32]>,
) -> Option<Vec<(i64, Step)>> {
    if raw.len() > MAX_FRAME || digest.is_some_and(|d| !raw.starts_with(&d)) {
        return None;
    }
    let mut input = raw.get(32..)?;
    let mut out = Vec::new();
    while !input.is_empty() {
        if out.len() == GROUP {
            return None;
        }
        let (bytes, rest) = input.split_first_chunk::<8>()?;
        input = rest;
        let idx = i64::from_le_bytes(*bytes);
        if out.last().is_some_and(|(last, _)| *last >= idx) {
            return None;
        }
        out.push((idx, Step::decode_length_delimited(&mut input).ok()?));
    }
    (!out.is_empty()).then_some(out)
}

pub(super) fn response_key(usage: &super::ModelUsageStats) -> Option<String> {
    (!usage.response_id.is_empty()).then(|| usage.response_id.clone())
}

fn fresh(payload: &[u8]) -> Result<Step, prost::DecodeError> {
    let mut step = decode_step(payload)?;
    if let Some(u) = step.metadata.as_mut().and_then(|m| m.model_usage.as_mut()) {
        u.response_id = super::non_empty_response_id(u).unwrap_or_default();
        u.message_id = if u.message_id.trim().is_empty() {
            String::new()
        } else {
            format!("{:x}", Sha256::digest(u.message_id.trim().as_bytes()))
        };
    }
    Ok(step)
}

fn push(read: &mut TrajectorySteps, idx: i64, step: Step) {
    if step.final_answer() || step.error_message.as_ref().is_some_and(|e| e.should_show_user) {
        read.watermark = Some(idx.wrapping_add(1) as u64);
    }
    read.idx.push(idx);
    read.steps.push(step);
}

fn remember(raw: &mut Vec<u8>, idx: i64, step: &Step) -> Option<()> {
    let projected = usage_projection::reduce(step)?;
    if raw.len() + projected.encoded_len() + 18 > MAX_FRAME {
        return None;
    }
    raw.extend_from_slice(&idx.to_le_bytes());
    projected.encode_length_delimited(raw).ok()
}

impl Main {
    pub(super) fn new(previous: Frames) -> Self {
        Self { previous, ..Self::default() }
    }

    pub(super) fn emit(self, frames: &mut Frames, has_children: bool) {
        // At most two groups and no workers: keep a single snapshot.
        // Avoid paying for a separate manifest, model and step pages.
        if (has_children || self.next.contains_key(&key(2)))
            && self.next.contains_key(HEADER)
            && self.next.values().map(Vec::len).sum::<usize>() <= 2 * 1024 * 1024
        {
            frames.extend(self.next);
        }
    }

    fn old(&self, id: &str, key: &str) -> Option<Vec<u8>> {
        usage_blocks::unpack_block(id, key, self.previous.get(key)?)
    }

    fn store(&mut self, id: &str, key: &str, data: &[u8]) {
        if let Some(frame) = usage_blocks::pack_block(id, key, data) {
            self.next.insert(key.to_owned(), frame);
        }
    }

    fn prefix(
        &mut self,
        id: &str,
        read: &mut TrajectorySteps,
        prior_rows: usize,
        through: i64,
    ) {
        for i in 0..prior_rows.div_ceil(GROUP) {
            let name = key(i);
            let Some(rows) = self.old(id, &name).and_then(|raw| unpack(&raw, None)) else {
                break;
            };
            if rows.len() != (prior_rows - i * GROUP).min(GROUP)
                || rows.last().is_none_or(|(idx, _)| *idx > through)
                || read.idx.last().is_some_and(|last| rows[0].0 <= *last)
            {
                break;
            }
            for (idx, step) in rows {
                push(read, idx, step);
            }
            self.next.insert(name.clone(), self.previous[&name].clone());
        }
    }

    fn group(
        &mut self,
        id: &str,
        rows: &[(i64, Vec<u8>)],
        read: &mut TrajectorySteps,
        invalid: &mut bool,
    ) {
        let start = read.idx.len();
        let name = key(start / GROUP);
        let digest = (start < MAX_ROWS).then(|| checksum(rows));
        if let Some(stamp) = digest {
            if let Some(replay) = self.old(id, &name)
                .and_then(|raw| unpack(&raw, Some(stamp)))
                .filter(|r| r.iter().map(|v| v.0).eq(rows.iter().map(|v| v.0)))
            {
                for (idx, step) in replay {
                    push(read, idx, step);
                }
                self.next.insert(name.clone(), self.previous[&name].clone());
                return;
            }
        }
        let mut raw = digest.map(|d| d.to_vec());
        for (idx, payload) in rows {
            let Ok(step) = fresh(payload) else {
                *invalid = true;
                return;
            };
            if let Some(bytes) = &mut raw {
                if remember(bytes, *idx, &step).is_none() {
                    raw = None;
                }
            }
            push(read, *idx, step);
        }
        if let Some(raw) = raw {
            self.store(id, &name, &raw);
        }
    }

    fn rest(
        &mut self,
        conn: &Connection,
        id: &str,
        read: &mut TrajectorySteps,
        invalid: &mut bool,
    ) -> super::QueryResult<()> {
        let last = read.idx.last().copied();
        let mut stmt = conn.prepare(if last.is_some() {
            "SELECT idx, step_payload FROM steps WHERE idx > ?1 ORDER BY idx"
        } else {
            "SELECT idx, step_payload FROM steps ORDER BY idx"
        })?;
        let mut cursor = match last {
            Some(idx) => stmt.query([idx])?,
            None => stmt.query([])?,
        };
        let mut buffer = Vec::with_capacity(GROUP);
        let mut buffered = 0;
        while let Some(row) = cursor.next()? {
            let idx: i64 = row.get(0)?;
            let payload: Vec<u8> = row.get(1)?;
            buffered += payload.len();
            buffer.push((idx, payload));
            if buffered > MAX_BUFFER || read.idx.len() >= MAX_ROWS {
                // Never keep a whole group of large attachments in memory.
                for (idx, payload) in buffer.drain(..) {
                    match fresh(&payload) {
                        Ok(step) => push(read, idx, step),
                        Err(_) => *invalid = true,
                    }
                }
                if read.idx.len().is_multiple_of(GROUP) {
                    buffered = 0;
                }
            } else if buffer.len() == GROUP {
                self.group(id, &buffer, read, invalid);
                buffer.clear();
                buffered = 0;
            }
            if *invalid {
                return Ok(());
            }
        }
        if !buffer.is_empty() {
            self.group(id, &buffer, read, invalid);
        }
        Ok(())
    }

    fn restore_models(&self, id: &str, read: &mut TrajectorySteps) -> Option<()> {
        let raw = self.old(id, MODELS)?;
        let names: Vec<(usize, Option<String>)> = serde_json::from_slice(&raw).ok()?;
        if names.first()?.0 != 0 || names.last()?.0 >= read.steps.len()
            || names.windows(2).any(|pair| pair[0].0 >= pair[1].0)
        {
            return None;
        }
        let mut runs = names.into_iter().peekable();
        let mut current = None;
        for (i, step) in read.steps.iter_mut().enumerate() {
            if runs.peek().is_some_and(|(start, _)| *start == i) {
                current = runs.next()?.1;
            }
            if let (Some(meta), Some(model_name)) = (&mut step.metadata, &current) {
                meta.model_info = Some(ModelInfo { model_name: model_name.clone(), ..Default::default() });
            }
        }
        Some(())
    }

    fn project(
        &mut self,
        conn: &Connection,
        id: &str,
        path: &Path,
        fp: &SqliteHeaderFingerprint,
        invalid: &mut bool,
    ) -> super::QueryResult<TrajectorySteps> {
        let primary = fp.usage_digest(path);
        let prior = self.old(id, HEADER)
            .and_then(|raw| serde_json::from_slice::<Index>(&raw).ok())
            .filter(|old| old.rows <= MAX_ROWS);
        let unchanged = prior.as_ref().is_some_and(|old| Some(old.primary) == primary);
        let mut read = TrajectorySteps::default();
        if let Some(old) = prior.as_ref().filter(|_| unchanged) {
            // A worker-only change: no primary step or generation payloads.
            self.prefix(id, &mut read, old.rows, i64::MAX);
            if read.steps.len() == old.rows && self.restore_models(id, &mut read).is_some() {
                for name in [HEADER, MODELS] {
                    self.next.insert(name.into(), self.previous[name].clone());
                }
                return Ok(read);
            }
            read = TrajectorySteps::default();
            self.next.clear();
        }
        let tail = agy_tail::capture(conn, path, fp);
        if let (Some(old), Some(now)) = (&prior, &tail) {
            if let Some(bound) = old.tail.as_ref().and_then(|then| agy_tail::through(then, now)) {
                // Re-read the incomplete group: a new row can extend it.
                self.prefix(id, &mut read, old.rows / GROUP * GROUP, bound);
            }
        }
        self.rest(conn, id, &mut read, invalid)?;
        // Later generations can backfill an earlier response. Resolve names
        // across the complete projection whenever the primary DB changed.
        let (models, requests) = read_models(conn, &read.steps, prior, tail.as_ref(), invalid)?;
        backfill_step_models(&mut read.steps, &models);
        if let Some(primary) = primary.filter(|_| !self.next.is_empty() && read.steps.len() <= MAX_ROWS) {
            let info = Index { primary, rows: read.steps.len(), tail, requests };
            if let Ok(header) = serde_json::to_vec(&info) {
                self.store(id, HEADER, &header);
            }
            // The end of the last run is implicit. Appending steps using
            // the same model must not dirty the model block.
            let mut names: Vec<(usize, Option<String>)> = Vec::new();
            for (i, step) in read.steps.iter().enumerate() {
                let name = step.metadata.as_ref().and_then(|m| m.model_info.as_ref())
                    .and_then(display_model_name);
                if names.last().is_none_or(|(_, prev)| *prev != name) {
                    names.push((i, name));
                }
            }
            if names.iter().all(|(_, v)| usage_snapshot::valid_model(v.as_deref())) {
                if let Ok(raw) = serde_json::to_vec(&names) {
                    self.store(id, MODELS, &raw);
                }
            }
        }
        Ok(read)
    }

    pub(super) fn read(
        &mut self,
        conn: &Connection,
        id: &str,
        path: &Path,
        fp: &SqliteHeaderFingerprint,
        invalid: &mut bool,
    ) -> (TrajectorySteps, GenModels, Option<TrajectoryMetadata>) {
        let steps = self.project(conn, id, path, fp, invalid).unwrap_or_else(|_| {
            *invalid = true;
            TrajectorySteps::default()
        });
        let meta = try_read_trajectory_metadata_from_conn(conn, invalid).unwrap_or_else(|_| {
            *invalid = true;
            None
        });
        (steps, GenModels::default(), meta)
    }
}
