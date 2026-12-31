//! Content-checked frames for the usage service. The database sees a small
//! manifest and independently writable blobs. The parser API still accepts
//! one opaque byte string, including the previous single-frame format.

use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const MAGIC: &[u8; 8] = b"cgub\x01\x00\x00\x00";
// The partial SQLite index on manifests uses this exact prefix. A
// missing watch row must remain discoverable on an otherwise idle parent.
const WATCHED: &[u8; 8] = b"cgub\x01\x00\x00\x01";
const HEADER: usize = MAGIC.len() + 32;
const LIMIT: usize = 8 * 1024 * 1024;
const MAX_BLOCK: usize = 1024 * 1024;
const MAX_COUNT: usize = 512;
type Blocks = Vec<(String, Vec<u8>)>;

pub fn is_manifest(bytes: &[u8]) -> bool {
    bytes.len() == HEADER && (bytes.starts_with(MAGIC) || bytes.starts_with(WATCHED))
}

pub fn is_watch_manifest(bytes: &[u8]) -> bool {
    bytes.len() == HEADER && bytes.starts_with(WATCHED)
}

pub(super) fn encode(parts: &BTreeMap<String, Vec<u8>>) -> Option<Vec<u8>> {
    if parts.is_empty() || parts.len() > MAX_COUNT {
        return None;
    }
    let mut out = vec![0; HEADER];
    for (key, value) in parts {
        if key.is_empty() || !key.is_ascii() || value.is_empty() || value.len() > MAX_BLOCK {
            return None;
        }
        out.push(u8::try_from(key.len()).ok()?);
        out.extend_from_slice(key.as_bytes());
        out.extend_from_slice(&(value.len() as u32).to_le_bytes());
        out.extend_from_slice(value);
        if out.len() > LIMIT {
            return None;
        }
    }
    let digest = Sha256::digest(&out[HEADER..]);
    let magic = if parts.contains_key("watch") { WATCHED } else { MAGIC };
    out[..MAGIC.len()].copy_from_slice(magic);
    out[MAGIC.len()..HEADER].copy_from_slice(&digest);
    Some(out)
}

pub fn split(bytes: &[u8]) -> Option<(Vec<u8>, Blocks)> {
    if bytes.len() <= HEADER || bytes.len() > LIMIT || !is_manifest(&bytes[..HEADER]) {
        return None;
    }
    let (manifest, mut tail) = bytes.split_at(HEADER);
    if Sha256::digest(tail)[..] != manifest[MAGIC.len()..] {
        return None;
    }
    let mut parts: Blocks = Vec::new();
    while !tail.is_empty() {
        let (n, rest) = tail.split_first()?;
        let (key, rest) = rest.split_at_checked(*n as usize)?;
        let key = std::str::from_utf8(key).ok()?;
        let len = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
        let (block, rest) = rest[4..].split_at_checked(len)?;
        if parts.len() >= MAX_COUNT || key.is_empty() || !key.is_ascii()
            || block.is_empty() || len > MAX_BLOCK
            || parts.last().is_some_and(|(prior, _)| prior.as_str() >= key)
        {
            return None;
        }
        parts.push((key.to_owned(), block.to_vec()));
        tail = rest;
    }
    Some((manifest.to_vec(), parts))
}

pub fn join(manifest: &[u8], blocks: Blocks) -> Option<Vec<u8>> {
    if !is_manifest(manifest) || blocks.len() > MAX_COUNT {
        return None;
    }
    let n = blocks.len();
    let sorted: BTreeMap<_, _> = blocks.into_iter().collect();
    if n != sorted.len() {
        return None;
    }
    let data = encode(&sorted)?;
    (manifest == &data[..HEADER]).then_some(data)
}

/// On a damaged bundle discard replay data, but keep independently
/// verifiable ownership evidence for missing-child protection.
pub fn watch_only(data: Vec<u8>) -> Option<Vec<u8>> {
    let data = if data.is_empty() { vec![0] } else { data };
    encode(&BTreeMap::from([("watch".into(), data)]))
}

/// Only dependency evidence crosses session boundaries. No transcript,
/// counter, path or launch credential belongs in a joined checkpoint.
#[derive(Default)]
pub struct SegmentWatches(BTreeMap<String, Vec<u8>>);

impl SegmentWatches {
    /// Bind to the segment and instance as well as its native session id.
    /// Two accounts can legitimately have a session with the same id.
    pub fn key(label: &str, instance: &str, session: &str) -> String {
        format!("{:x}", Sha256::digest(format!("{label}\0{instance}\0{session}").as_bytes()))
    }

    /// A nested, checksummed manifest lives in the usual indexed watch slot.
    /// A previous client stored only the current segment's ordinary watch.
    pub fn from_watch(data: &[u8]) -> Option<Self> {
        let (_, parts) = split(data)?;
        parts.iter().all(|(key, _)| key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()))
            .then(|| Self(parts.into_iter().collect()))
    }

    pub fn get(&self, key: &str) -> Option<&[u8]> {
        self.0.get(key).map(Vec::as_slice)
    }

    pub fn set(&mut self, key: String, watch: Option<Vec<u8>>) {
        match watch {
            Some(frame) => {
                self.0.insert(key, if frame.is_empty() { vec![0] } else { frame });
            }
            None => {
                self.0.remove(&key);
            }
        }
    }

    pub fn checkpoint(&self) -> Result<Option<Vec<u8>>, &'static str> {
        if self.0.is_empty() {
            return Ok(None);
        }
        encode(&self.0).and_then(watch_only).map(Some)
            .ok_or("joined usage dependency evidence exceeds the checkpoint limit")
    }
}

/// Extract just the dependency frame, never an accounting replay.
pub fn watch_frame(checkpoint: &[u8]) -> Option<Vec<u8>> {
    split(checkpoint)?.1.into_iter().find(|(key, _)| key == "watch").map(|(_, data)| data)
}

#[cfg(any(test, feature = "test-utils"))]
pub fn fixture(last: u8) -> Vec<u8> {
    encode(&BTreeMap::from([
        ("m000".into(), vec![1; 4096]),
        ("m001".into(), vec![2; 4096]),
        ("m002".into(), vec![last; 4096]),
    ])).unwrap()
}

use super::{codex::main_blocks, usage_cursor};

/// Bind every independently compressed block to its session and position.
pub(super) fn pack_block(id: &str, key: &str, data: &[u8]) -> Option<Vec<u8>> {
    usage_cursor::pack(&format!("{id}\0{key}"), data, true)
}

pub(super) fn unpack_block(id: &str, key: &str, data: &[u8]) -> Option<Vec<u8>> {
    usage_cursor::unpack(&format!("{id}\0{key}"), data)
}

pub(super) fn decode(id: &str, data: &[u8]) -> (Option<Vec<u8>>, BTreeMap<String, Vec<u8>>) {
    let Some((_, parts)) = split(data) else {
        return (usage_cursor::unpack(id, data), BTreeMap::new());
    };
    let mut children = BTreeMap::new();
    let mut main = Vec::new();
    let mut total = 0usize;
    for (key, bytes) in parts {
        if key == "watch" || key.starts_with("c:") {
            children.insert(key, bytes);
        } else {
            let Some(raw) = unpack_block(id, &key, &bytes) else {
                return (None, BTreeMap::new());
            };
            total += raw.len();
            if total > 16 * 1024 * 1024 {
                return (None, BTreeMap::new());
            }
            main.push((key, raw));
        }
    }
    let raw = if main.len() == 1 && main[0].0 == "parent" {
        Some(main.remove(0).1)
    } else {
        main_blocks::join(main)
    };
    (raw, children)
}

pub(super) fn store(
    id: &str,
    raw: Option<Vec<u8>>,
    mut parts: BTreeMap<String, Vec<u8>>,
) -> Option<Vec<u8>> {
    if let Some(data) = raw {
        let chunks = main_blocks::split(&data).and_then(|chunks| {
            let mut compressed = BTreeMap::new();
            let mut total = 0;
            for (key, bytes) in chunks {
                let frame = pack_block(id, &key, &bytes)?;
                total += frame.len();
                if total > MAX_BLOCK {
                    return None;
                }
                compressed.insert(key, frame);
            }
            (compressed.len() > 1).then_some(compressed)
        });
        if let Some(chunks) = chunks {
            parts.extend(chunks);
        } else if parts.is_empty() {
            return usage_cursor::pack(id, &data, true);
        } else if let Some(frame) = pack_block(id, "parent", &data) {
            parts.insert("parent".into(), frame);
        }
    }
    // An oversized worker set must not evict the watch or main state.
    // Retain as many independent workers as fit. Uncached ones are read
    // from source the next time their parent needs reconciliation.
    let mut size = HEADER + parts.iter().map(|(k, v)| 5 + k.len() + v.len()).sum::<usize>();
    let mut count = parts.len();
    parts.retain(|key, value| {
        if key.starts_with("c:") && (count > MAX_COUNT || size > LIMIT) {
            size -= 5 + key.len() + value.len();
            count -= 1;
            false
        } else {
            true
        }
    });
    encode(&parts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_require_the_exact_set_and_content() {
        let bytes = fixture(9);
        let (manifest, mut parts) = split(&bytes).unwrap();
        parts.reverse();
        assert_eq!(join(&manifest, parts.clone()), Some(bytes));
        assert!(join(&manifest, parts[1..].to_vec()).is_none());
        let mut duplicate = parts.clone();
        duplicate.push(parts[0].clone());
        assert!(join(&manifest, duplicate).is_none());
        parts[0].1[0] ^= 1;
        assert!(join(&manifest, parts).is_none());
    }

    #[test]
    fn legacy_frames_and_child_only_frames_are_independent() {
        let old = usage_cursor::pack("x", b"legacy", true).unwrap();
        assert_eq!(decode("x", &old).0.unwrap(), b"legacy");
        let child = pack_block("x", "c:1", b"counts").unwrap();
        let bundle = store("x", None, BTreeMap::from([("c:1".into(), child)])).unwrap();
        let (main, parts) = decode("x", &bundle);
        assert!(main.is_none());
        assert_eq!(unpack_block("x", "c:1", &parts["c:1"]).unwrap(), b"counts");
        assert!(unpack_block("x", "c:2", &parts["c:1"]).is_none());
    }
}
