//! Independent, post-fork charge lists. Re-run ownership and response-ID
//! deduplication against the live graph on every replay. Never persist cards,
//! tool arguments, messages, paths or a pre-folded parent total.
use super::AntigravityChild;
use crate::models::TurnUsage;
use crate::parsers::usage_blocks;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;

const PREFIX: &str = "c:agy:";
const VERSION: u8 = 1;
const MAX_CHILDREN: usize = 256;
const MAX_ROUNDS: usize = 4096;
const MAX_RAW: usize = 1024 * 1024;
const MAX_STORED: usize = 2 * 1024 * 1024;

type Frames = BTreeMap<String, Vec<u8>>;
type Round = (Option<DateTime<Utc>>, Option<String>, TurnUsage);
type Record = (Option<String>, Vec<Round>, Vec<String>);

#[derive(Default)]
pub(super) struct Cache {
    previous: Frames,
    next: Frames,
    next_bytes: usize,
}

fn key(child: &str) -> String {
    format!("{PREFIX}{:x}", Sha256::digest(child.as_bytes()))
}

fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn cacheable(value: &AntigravityChild) -> bool {
    !value.empty_source && value.rounds.len() <= MAX_ROUNDS
        && value.spawned.len() <= MAX_CHILDREN
        && value.parent.as_deref().is_none_or(identifier)
        && value.spawned.iter().all(|id| identifier(id))
        && value
            .rounds
            .iter()
            .all(|(_, id, _)| id.as_deref().is_none_or(identifier))
}

impl Cache {
    pub(super) fn new(blocks: &Frames) -> Self {
        let mut cache = Self::default();
        let mut remaining = MAX_STORED;
        for (k, frame) in blocks {
            if k.starts_with(PREFIX) && frame.len() <= remaining {
                remaining -= frame.len();
                cache.previous.insert(k.clone(), frame.clone());
                if cache.previous.len() == MAX_CHILDREN {
                    break;
                }
            }
        }
        cache
    }

    // The same child can be reached again through another ancestor. If its
    // stamp changed between visits, forget the earlier frame even on a miss.
    fn take(&mut self, key: &str) -> Option<Vec<u8>> {
        if let Some(frame) = self.next.remove(key) {
            self.next_bytes -= frame.len();
            Some(frame)
        } else {
            self.previous.remove(key)
        }
    }

    fn keep(&mut self, key: String, frame: Vec<u8>) {
        if self.next.len() < MAX_CHILDREN && frame.len() <= MAX_STORED - self.next_bytes {
            self.next_bytes += frame.len();
            self.next.insert(key, frame);
        }
    }

    pub(super) fn load(
        &mut self,
        root: &str,
        child: &str,
        digest: [u8; 32],
    ) -> Option<Arc<AntigravityChild>> {
        let key = key(child);
        let frame = self.take(&key)?;
        let raw = usage_blocks::unpack_block(root, &key, &frame)?;
        if raw.len() > MAX_RAW || raw.first() != Some(&VERSION) || raw.get(1..33)? != digest {
            return None;
        }
        let (parent, rounds, spawned): Record = serde_json::from_slice(&raw[33..]).ok()?;
        let value = AntigravityChild {
            empty_source: false,
            parent,
            rounds,
            spawned,
            card_stats: None,
        };
        if !cacheable(&value) {
            return None;
        }
        self.keep(key, frame);
        Some(Arc::new(value))
    }

    pub(super) fn record(
        &mut self,
        root: &str,
        child: &str,
        digest: [u8; 32],
        value: &AntigravityChild,
    ) {
        let key = key(child);
        let _ = self.take(&key);
        if !cacheable(value) {
            return;
        }
        let mut raw = vec![VERSION];
        raw.extend_from_slice(&digest);
        let record = (&value.parent, &value.rounds, &value.spawned);
        if serde_json::to_writer(&mut raw, &record).is_err() || raw.len() > MAX_RAW {
            return;
        }
        if let Some(frame) = usage_blocks::pack_block(root, &key, &raw) {
            self.keep(key, frame);
        }
    }

    pub(super) fn finish(self) -> Frames {
        self.next
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn child() -> AntigravityChild {
        let billed = TurnUsage {
            input_tokens: 19,
            output_tokens: 2,
            cache_creation_input_tokens: 31,
            cache_read_input_tokens: u64::MAX,
        };
        let round = (
            Utc.timestamp_opt(1_750_000_000, 123_456_789).single(),
            Some("response-1".into()),
            billed.clone(),
        );
        AntigravityChild {
            empty_source: false,
            parent: Some("ancestor".into()),
            rounds: vec![round.clone(), round, (None, None, billed)],
            spawned: vec!["worker_2".into(), "worker-3".into()],
            card_stats: Some(None),
        }
    }

    #[test]
    fn replay_preserves_rounds_and_only_the_referenced_frame() {
        let original = child();
        let mut cache = Cache::default();
        cache.record("root", "live", [1; 32], &original);
        cache.record("root", "removed", [2; 32], &original);
        let mut saved = cache.finish();
        let mut cache = Cache::new(&saved);
        let hit = cache.load("root", "live", [1; 32]).unwrap();
        assert_eq!(hit.parent, original.parent);
        assert_eq!(hit.rounds, original.rounds);
        assert_eq!(hit.spawned, original.spawned);
        assert!(hit.card_stats.is_none());
        assert!(cache.load("root", "live", [1; 32]).is_some());
        saved.remove(&key("removed"));
        assert_eq!(cache.finish(), saved);
    }

    #[test]
    fn stale_corrupt_or_misbound_frames_miss_independently() {
        let mut cache = Cache::default();
        cache.record("root", "one", [1; 32], &child());
        cache.record("root", "two", [2; 32], &child());
        let mut frames = cache.finish();
        assert!(Cache::new(&frames).load("other", "one", [1; 32]).is_none());
        let mut cache = Cache::new(&frames);
        assert!(cache.load("root", "one", [1; 32]).is_some());
        assert!(cache.load("root", "one", [3; 32]).is_none());
        assert!(cache.finish().is_empty());

        let mut copied = frames[&key("one")].clone();
        frames.insert(key("other"), copied.clone());
        copied[0] ^= 1;
        frames.insert(key("one"), copied);
        let mut cache = Cache::new(&frames);
        assert!(cache.load("root", "one", [1; 32]).is_none());
        assert!(cache.load("root", "other", [1; 32]).is_none());
        assert!(cache.load("root", "two", [2; 32]).is_some());
        assert_eq!(cache.finish().len(), 1);
    }

    #[test]
    fn unsafe_or_oversized_inputs_are_not_partially_recorded() {
        let mut cache = Cache::default();
        let mut bad = child();
        bad.spawned.push("../outside".into());
        cache.record("root", "bad", [1; 32], &bad);
        let mut huge = child();
        huge.rounds
            .resize(MAX_ROUNDS + 1, (None, None, TurnUsage::default()));
        cache.record("root", "huge", [2; 32], &huge);
        assert!(cache.finish().is_empty());
    }
}
