//! Optional proof that all rows below an AGY tail boundary are byte-identical.
//! Call inside the parser's read transaction. SQLite supplies the actual rows.
//! Only read the ordered pointers of the two table roots and committed frame
//! headers here, using https://sqlite.org/fileformat.html sections 1.6 and 4.
//! Any unproven case falls back to checking the prefix through SQLite.

use super::{
    wal_path, Connection, SqliteHeaderFingerprint, SHM_MX_FRAME_OFFSET, WAL_FRAME_HEADER_BYTES,
    WAL_HEADER_BYTES,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

type Frame = [u8; WAL_FRAME_HEADER_BYTES];
type Divider = (u32, i64);

#[derive(Clone, Debug, Default)]
struct Probe {
    frames: Vec<Frame>,
    cells: Vec<Divider>,
}

// Never persist the pages or their contents. An anchor describes only
// the database generation and which old pages can change independently.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(in crate::parsers) struct Anchor {
    base: [u8; 32],
    pages: u32,
    committed: usize,
    log: [u8; 32],
    sealed: usize,
    prefix: [u8; 32],
    mutable: Vec<u32>,
    #[serde(skip)]
    probe: Probe,
}

fn be(bytes: &[u8]) -> Option<u32> {
    Some(u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?))
}

fn frame_page(frame: &Frame) -> u32 {
    u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]])
}

fn prefix(cells: &[Divider]) -> [u8; 32] {
    let mut h = Sha256::new();
    for (page, key) in cells {
        h.update(page.to_be_bytes());
        h.update(key.to_be_bytes());
    }
    h.finalize().into()
}

fn log_digest(frames: &[Frame]) -> [u8; 32] {
    // Each frame header includes both WAL salts and the rolling checksum.
    Sha256::digest(frames.as_flattened()).into()
}

fn frames(path: &Path, fp: &SqliteHeaderFingerprint, size: u32, pages: u32) -> Option<Vec<Frame>> {
    if fp.wal.token.is_none_or(|(_, len)| len == 0) {
        return Some(Vec::new());
    }
    let header = fp.wal.header?;
    let index = fp.wal.shm_index_hdr?;
    let n = u32::from_ne_bytes(index[SHM_MX_FRAME_OFFSET..][..4].try_into().ok()?) as usize;
    // Bound seeks even when the caller can cheaply fingerprint a bigger WAL.
    if !(1..=1024).contains(&n) || be(&header[8..])? != size {
        return None;
    }
    let mut f = File::open(wal_path(path)).ok()?;
    let mut out = vec![[0; WAL_FRAME_HEADER_BYTES]; n];
    f.seek(SeekFrom::Start(WAL_HEADER_BYTES as u64)).ok()?;
    for frame in &mut out {
        f.read_exact(frame).ok()?;
        if frame_page(frame) == 0 || frame[8..16] != header[16..24] {
            return None;
        }
        f.seek(SeekFrom::Current(i64::from(size))).ok()?;
    }
    (be(&out.last()?[4..])? == pages).then_some(out)
}

// Use the committed version of the page, including when it only exists
// in the WAL. Caller bounds the read to at most one page.
fn page(path: &Path, root: u32, size: u32, log: &[Frame], len: usize) -> Option<Vec<u8>> {
    let (file, offset) = match log.iter().rposition(|f| frame_page(f) == root) {
        Some(i) => (
            wal_path(path),
            WAL_HEADER_BYTES as u64 + i as u64 * (u64::from(size) + WAL_FRAME_HEADER_BYTES as u64)
                + WAL_FRAME_HEADER_BYTES as u64,
        ),
        None => (path.to_owned(), u64::from(root.checked_sub(1)?) * u64::from(size)),
    };
    let mut file = File::open(file).ok()?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0; len.min(size as usize)];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

// Allocating a leaf from the freelist is normal on append. Pages proven
// free in the OLD snapshot cannot have carried any sealed step. Only look
// at the first trunk and a bounded number of entries (file format §1.5).
fn allocation_pages(path: &Path, size: u32, log: &[Frame]) -> Option<Vec<u32>> {
    let header = page(path, 1, size, log, 100)?;
    let mut allowed = Vec::new();
    if be(&header[52..])? != 0 {
        allowed.push(2); // first pointer-map page in auto-vacuum databases
    }
    let first = be(&header[32..])?;
    if first != 0 {
        let trunk = page(path, first, size, log, 8 + 256 * 4)?;
        let n = be(&trunk[4..])?;
        if n >= be(&header[36..])? || n > (size - u32::from(header[20]) - 8) / 4 {
            return None;
        }
        allowed.push(first);
        for ptr in trunk[8..].as_chunks::<4>().0.iter().take(n as usize) {
            allowed.push(u32::from_be_bytes(*ptr));
        }
    }
    Some(allowed)
}

// Read an interior table root in the pinned database generation. Ignore
// leaf payloads entirely. Atypical rowids (negative / nine bytes) fall back.
fn dividers(path: &Path, root: u32, size: u32, log: &[Frame]) -> Option<(Vec<Divider>, u32)> {
    let bytes = page(path, root, size, log, size as usize)?;
    if bytes[0] != 5 {
        return None;
    }
    let n = u16::from_be_bytes([bytes[3], bytes[4]]) as usize;
    let pointers = bytes.get(12..12 + 2 * n)?;
    let mut cells = Vec::with_capacity(n);
    for ptr in pointers.as_chunks::<2>().0 {
        let offset = u16::from_be_bytes(*ptr) as usize;
        if offset < 12 + 2 * n {
            return None;
        }
        let cell = bytes.get(offset..)?;
        let child = be(cell)?;
        let key = rowid(cell.get(4..)?)?;
        if child <= 1 || cells.last().is_some_and(|&(_, prev)| prev >= key) {
            return None;
        }
        cells.push((child, key));
    }
    Some((cells, be(&bytes[8..])?))
}

fn rowid(bytes: &[u8]) -> Option<i64> {
    let mut key = 0;
    for &byte in bytes.iter().take(8) {
        key = (key << 7) | i64::from(byte & 127);
        if byte < 128 {
            return Some(key);
        }
    }
    None
}

/// Capture after SQLite has pinned its snapshot. The caller must verify the
/// same strict fingerprint again after reading and before accepting a result.
pub(in crate::parsers) fn capture(
    conn: &Connection,
    path: &Path,
    fp: &SqliteHeaderFingerprint,
) -> Option<Anchor> {
    let scalar = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, u32>(0)).ok();
    let size = scalar("PRAGMA main.page_size")?;
    let pages = scalar("PRAGMA main.page_count")?;
    if !(512..=65536).contains(&size) || !size.is_power_of_two() || pages < 6 {
        return None;
    }
    // The rowid divider must be an idx divider. Exclude composite keys,
    // INTEGER PRIMARY KEY DESC and WITHOUT ROWID, as well as computed payloads.
    let (steps, ddl): (u32, String) = conn.query_row(
        "SELECT rootpage, sql FROM main.sqlite_schema
         WHERE name = 'steps' AND type = 'table' AND rootpage > 1
           AND EXISTS (SELECT 1 FROM pragma_table_xinfo('steps')
                       WHERE name='idx' AND upper(type)='INTEGER' AND pk=1)
           AND EXISTS (SELECT 1 FROM pragma_table_xinfo('steps')
                       WHERE name='step_payload' AND hidden=0)
           AND NOT EXISTS (SELECT 1 FROM pragma_index_list('steps') WHERE origin='pk')",
        [], |row| Ok((row.get(0)?, row.get(1)?)),
    ).ok()?;
    let mut main = fp.clone();
    main.wal = Default::default();
    let base = Sha256::new()
        .chain_update(main.usage_digest(path)?)
        .chain_update(size.to_be_bytes())
        .chain_update(steps.to_be_bytes())
        .chain_update(scalar("PRAGMA main.schema_version")?.to_be_bytes())
        .chain_update(ddl)
        .finalize().into();
    let frames = frames(path, fp, size, pages)?;
    let (cells, right) = dividers(path, steps, size, &frames)?;
    // Leave the three rightmost subtrees for replay (including rebalancing).
    let sealed = cells.len().checked_sub(2).filter(|n| *n > 0)?;
    let mut mutable = vec![1, right];
    mutable.extend(cells[sealed..].iter().map(|&(p, _)| p));
    let mut stmt = conn.prepare(
        "SELECT rootpage, name FROM main.sqlite_schema WHERE rootpage>1 LIMIT 65",
    ).ok()?;
    let mut rows = stmt.query([]).ok()?;
    while let Some(row) = rows.next().ok()? {
        let root = row.get::<_, u32>(0).ok()?;
        mutable.push(root);
        if row.get::<_, String>(1).ok()? == "gen_metadata" {
            // The parser independently refreshes the model mapping.
            if let Some((dividers, last)) = dividers(path, root, size, &frames) {
                mutable.push(last);
                mutable.extend(dividers.iter().rev().take(2).map(|&(p, _)| p));
            }
        }
    }
    if mutable.len() > 64 {
        return None;
    }
    mutable.extend(allocation_pages(path, size, &frames)?);
    if mutable.iter().any(|&p| p == 0 || p > pages)
        || cells[..sealed].iter().any(|&(p, _)| p > pages || mutable.contains(&p))
    {
        return None;
    }
    Some(Anchor {
        base,
        pages,
        committed: frames.len(),
        log: log_digest(&frames),
        sealed,
        prefix: prefix(&cells[..sealed]),
        mutable,
        probe: Probe { frames, cells },
    })
}

/// Return an inclusive idx bound. Only the right-edge pointers may change:
/// every earlier subtree still has its original root and key range, and
/// every old page reachable from those roots (including overflow pages)
/// is outside the allow-list. On any doubt the caller verifies row contents.
pub(in crate::parsers) fn through(previous: &Anchor, current: &Anchor) -> Option<i64> {
    let frames = &current.probe.frames;
    if previous.base != current.base || previous.committed >= frames.len()
        || previous.log != log_digest(&frames[..previous.committed])
    {
        return None;
    }
    let unchanged = current.probe.cells.get(..previous.sealed)?;
    if prefix(unchanged) != previous.prefix {
        return None;
    }
    for frame in &frames[previous.committed..] {
        let page = frame_page(frame);
        let commit_pages = be(&frame[4..])?;
        if (commit_pages != 0 && commit_pages < previous.pages)
            || (page <= previous.pages && !previous.mutable.contains(&page))
        {
            return None;
        }
    }
    Some(unchanged.last()?.1)
}

#[cfg(test)]
mod tests {
    use super::super::{strict_header_fingerprint, with_read_tx};
    use super::*;

    fn anchor(path: &Path) -> Anchor {
        let fp = strict_header_fingerprint(path);
        let db = fp.verified().unwrap();
        let value = with_read_tx(
            path,
            |c| c.query_row("SELECT 1 FROM steps LIMIT 1", [], |_| Ok(())).is_ok(),
            |c| capture(c, path, db),
        ).flatten().unwrap();
        assert_eq!(strict_header_fingerprint(path).verified(), Some(db));
        value
    }

    #[test]
    fn committed_append_only_accepts_the_untouched_left_subtrees() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.db");
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch(
            "PRAGMA page_size=1024;
             PRAGMA journal_mode=WAL;
             PRAGMA wal_autocheckpoint=0;
             CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB NOT NULL);
             WITH RECURSIVE ids(i) AS (
                SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<120
             ) INSERT INTO steps SELECT i, zeroblob(185) FROM ids;
             PRAGMA wal_checkpoint(TRUNCATE);",
        ).unwrap();
        let initial = anchor(&path);
        assert_eq!(initial.committed, 0);
        // A saved anchor must not include the working WAL header list.
        let bytes = serde_json::to_vec(&initial).unwrap();
        let initial: Anchor = serde_json::from_slice(&bytes).unwrap();
        writer.execute("INSERT INTO steps VALUES (121, zeroblob(185))", []).unwrap();
        let appended = anchor(&path);
        let bound = through(&initial, &appended).unwrap();
        assert!((1..120).contains(&bound));
        writer.execute("UPDATE steps SET step_payload=randomblob(185) WHERE idx=121", []).unwrap();
        let revised = anchor(&path);
        assert!(through(&appended, &revised).is_some_and(|id| id < 121));

        // Rows can be rewritten without changing their size or last idx.
        writer.execute("UPDATE steps SET step_payload=randomblob(185) WHERE idx=2", []).unwrap();
        let overwritten = anchor(&path);
        assert_eq!(through(&revised, &overwritten), None);
        writer.execute_batch(
            "PRAGMA wal_checkpoint(TRUNCATE);
             INSERT INTO steps VALUES (122, zeroblob(185));",
        ).unwrap();
        assert_eq!(through(&appended, &anchor(&path)), None);
    }

    #[test]
    fn oversized_or_truncated_keys_cannot_extend_the_prefix() {
        assert_eq!(rowid(&[0x81, 7]), Some(135));
        assert_eq!(rowid(&[0x81]), None);
        assert_eq!(rowid(&[0xff; 9]), None);
    }
}
