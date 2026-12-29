//! Compact payload inside the existing session-bound, compressed watch block.
//! Store each child ID once, followed by its optional stamp and owner. Empty
//! IDs terminate the children and base lists. No counts from disk drive allocations.
use super::{safe, usage_blocks, Stamp, Watch};

const MAGIC: &[u8] = b"CGW\x01";

fn put_id(out: &mut Vec<u8>, id: &str) -> Option<()> {
    if !safe(id) {
        return None;
    }
    out.push(id.len() as u8);
    out.extend_from_slice(id.as_bytes());
    Some(())
}

fn take_id(input: &mut &[u8]) -> Option<String> {
    let (&len, rest) = input.split_first()?;
    let (bytes, rest) = rest.split_at_checked(len.into())?;
    let id = std::str::from_utf8(bytes).ok()?;
    *input = rest;
    (id.is_empty() || safe(id)).then(|| id.to_owned())
}

fn take_stamp(input: &mut &[u8]) -> Option<Stamp> {
    let (stamp, rest) = input.split_first_chunk::<32>()?;
    *input = rest;
    Some(*stamp)
}

impl Watch {
    pub(super) fn encode(&self, id: &str) -> Option<Vec<u8>> {
        // Unusual identifiers or an unrepresentable owner must never silently
        // disappear. Keep the original encoding as a lossless fallback.
        self.compact()
            .and_then(|raw| usage_blocks::pack_block(id, "watch", &raw))
            .or_else(|| {
                let raw = serde_json::to_vec(self).ok()?;
                usage_blocks::pack_block(id, "watch", &raw)
            })
    }

    fn compact(&self) -> Option<Vec<u8>> {
        let mut out = MAGIC.to_vec();
        let mut owners = 0;
        for (child, stamp) in &self.children {
            put_id(&mut out, child)?;
            out.push(u8::from(stamp.is_some()));
            if let Some(stamp) = stamp {
                out.extend_from_slice(stamp);
            }
            if let Some(owner) = self.owners.get(child) {
                put_id(&mut out, owner)?;
                owners += 1;
            } else {
                out.push(0);
            }
        }
        if owners != self.owners.len() {
            return None;
        }
        out.push(0);
        for (base, stamp) in &self.bases {
            put_id(&mut out, base)?;
            out.extend_from_slice(stamp);
        }
        out.push(0);
        Some(out)
    }

    pub(super) fn decode(id: &str, frame: &[u8]) -> Option<Self> {
        let raw = usage_blocks::unpack_block(id, "watch", frame)?;
        if let Some(input) = raw.strip_prefix(MAGIC) {
            Self::from_compact(input)
        } else {
            // Upgrade lazily on a normal sync. Idle reads never rewrite rows.
            serde_json::from_slice(&raw).ok()
        }
    }

    fn from_compact(mut input: &[u8]) -> Option<Self> {
        let mut watch = Self::default();
        loop {
            let child = take_id(&mut input)?;
            if child.is_empty() {
                break;
            }
            let (&tag, rest) = input.split_first()?;
            input = rest;
            let stamp = match tag {
                0 => None,
                1 => Some(take_stamp(&mut input)?),
                _ => return None,
            };
            let owner = take_id(&mut input)?;
            if !owner.is_empty() {
                watch.owners.insert(child.clone(), owner);
            }
            if watch.children.insert(child, stamp).is_some() {
                return None;
            }
        }
        loop {
            let base = take_id(&mut input)?;
            if base.is_empty() {
                break;
            }
            let stamp = take_stamp(&mut input)?;
            if watch.bases.insert(base, stamp).is_some() {
                return None;
            }
        }
        (input.is_empty() && !watch.children.is_empty()).then_some(watch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_and_new_frames_preserve_missing_borrowed_and_nested_workers() {
        let mut watch = Watch::default();
        watch.children.insert("missing".into(), None);
        watch.children.insert("borrowed".into(), Some([5; 32]));
        watch.children.insert("mine".into(), Some([8; 32]));
        watch.owners.insert("mine".into(), "nested".into());
        watch.bases.insert("base".into(), [9; 32]);

        let legacy = serde_json::to_vec(&watch).unwrap();
        let old = usage_blocks::pack_block("root", "watch", &legacy).unwrap();
        let new = watch.encode("root").unwrap();
        let raw = usage_blocks::unpack_block("root", "watch", &new).unwrap();
        assert!(raw.starts_with(MAGIC) && raw.len() < legacy.len());
        for frame in [old, new] {
            let decoded = Watch::decode("root", &frame).unwrap();
            assert_eq!(decoded.children, watch.children);
            assert_eq!(decoded.bases, watch.bases);
            assert_eq!(decoded.owners, watch.owners);
            assert!(Watch::decode("other", &frame).is_none());
        }
        for end in MAGIC.len()..raw.len() {
            assert!(Watch::from_compact(&raw[MAGIC.len()..end]).is_none());
        }
    }

    #[test]
    fn rejects_invalid_flags_duplicate_ids_and_trailing_data() {
        for bytes in [
            &b"\x01x\x02\0\0\0"[..],
            b"\x01x\0\0\x01x\0\0\0\0",
            b"\x01x\0\0\0\0!",
        ] {
            assert!(Watch::from_compact(bytes).is_none());
        }
    }
}
