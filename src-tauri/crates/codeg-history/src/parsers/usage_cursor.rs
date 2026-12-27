//! Resumption for append-only JSONL. A cursor belongs to a specific source,
//! not a conversation id (imports can move, fork or replace a transcript).
//! As in the detail cache, edge samples verify the append-only contract;
//! they cannot establish equality for arbitrary edits in the interior.

use std::fs::{File, Metadata};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Take};
use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::detail_cache;

const EDGE: u64 = 4096;
const MAX_RAW: usize = 8 * 1024 * 1024;
const MAX_STORED: usize = 512 * 1024;

/// Bound both sides of compression. Bind a disposable cache to the external
/// session too, so a rebind or a damaged frame is simply a cold read.
pub(super) fn pack(id: &str, raw: &[u8]) -> Option<Vec<u8>> {
    if raw.is_empty() || raw.len() > MAX_RAW {
        return None;
    }
    let compressed = zstd::bulk::compress(raw, 1).ok()?;
    if compressed.len() + 32 > MAX_STORED {
        return None;
    }
    let mut bytes = Sha256::new().chain_update(id).chain_update(&compressed).finalize().to_vec();
    bytes.extend_from_slice(&compressed);
    Some(bytes)
}

pub(super) fn unpack(id: &str, bytes: &[u8]) -> Option<Vec<u8>> {
    if !(33..=MAX_STORED).contains(&bytes.len()) {
        return None;
    }
    let (digest, compressed) = bytes.split_at(32);
    if Sha256::new().chain_update(id).chain_update(compressed).finalize()[..] != *digest {
        return None;
    }
    zstd::bulk::decompress(compressed, MAX_RAW).ok()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Cursor {
    source: [u8; 32],
    modified: SystemTime,
    offset: u64,
    edges: [u8; 32],
}

fn source_key(path: &Path, meta: &Metadata) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(path.as_os_str().as_encoded_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hash.update(meta.dev().to_le_bytes());
        hash.update(meta.ino().to_le_bytes());
    }
    if let Ok(created) = meta.created().and_then(|t| {
        t.duration_since(SystemTime::UNIX_EPOCH).map_err(io::Error::other)
    }) {
        hash.update(created.as_nanos().to_le_bytes());
    }
    hash.finalize().into()
}

// Hash at the OLD boundary, including its terminating newline. No raw
// bytes (possibly user content) are retained in the database.
fn edges(file: &mut File, end: u64) -> io::Result<Option<[u8; 32]>> {
    if end == 0 {
        return Ok(None);
    }
    let mut bytes = [0; EDGE as usize * 2];
    let head = end.min(EDGE);
    let tail = (end - head).min(EDGE);
    file.rewind()?;
    file.read_exact(&mut bytes[..head as usize])?;
    if tail > 0 {
        file.seek(SeekFrom::Start(end - tail))?;
        file.read_exact(&mut bytes[head as usize..(head + tail) as usize])?;
    }
    let sample = &bytes[..(head + tail) as usize];
    Ok(sample.ends_with(b"\n").then(|| Sha256::digest(sample).into()))
}

pub(super) struct UsageReader {
    input: Take<BufReader<File>>,
    source: [u8; 32],
    modified: SystemTime,
    len: u64,
    start: u64,
    path: std::path::PathBuf,
}

impl UsageReader {
    pub(super) fn open(path: &Path, previous: Option<&Cursor>) -> io::Result<Self> {
        let (mut file, meta) = detail_cache::open_checked_regular_file(path)
            .map_err(|error| error.into_io_error())?;
        let modified = meta.modified()?;
        let source = source_key(path, &meta);
        let len = meta.len();
        let mut start = 0;
        if let Some(old) = previous {
            if old.source == source
                && old.offset <= len
                && old.modified <= modified
                && (old.offset < len || old.modified == modified)
                && edges(&mut file, old.offset)? == Some(old.edges)
            {
                start = old.offset;
            }
        }
        file.seek(SeekFrom::Start(start))?;
        Ok(Self {
            input: BufReader::new(file).take(len - start),
            source,
            modified,
            len,
            start,
            path: path.to_owned(),
        })
    }

    pub(super) fn resumed(&self) -> bool {
        self.start > 0
    }

    /// Never bless a short read, an unterminated last record, or a snapshot
    /// changing as we parse it. The caller commits facts and state together.
    pub(super) fn finish(self) -> io::Result<Option<Cursor>> {
        if self.input.limit() != 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        let mut file = self.input.into_inner().into_inner();
        let digest = edges(&mut file, self.len)?;
        for meta in [file.metadata()?, std::fs::metadata(&self.path)?] {
            if meta.len() != self.len
                || meta.modified()? != self.modified
                || source_key(&self.path, &meta) != self.source
            {
                return Err(io::Error::other("usage source changed while reading"));
            }
        }
        Ok(digest.map(|edges| Cursor {
            source: self.source,
            modified: self.modified,
            offset: self.len,
            edges,
        }))
    }
}

impl Read for UsageReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.input.read(buf)
    }
}

impl BufRead for UsageReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.input.fill_buf()
    }

    fn consume(&mut self, amt: usize) {
        self.input.consume(amt);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn read(path: &Path, previous: Option<&Cursor>) -> (Vec<u8>, Option<Cursor>) {
        let mut reader = UsageReader::open(path, previous).unwrap();
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        (bytes, reader.finish().unwrap())
    }

    #[test]
    fn append_only_reads_suffix_and_incomplete_lines_are_not_checkpointed() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        let mut prefix = vec![b'a'; 64 * 1024];
        prefix.push(b'\n');
        file.write_all(&prefix).unwrap();
        let (first, saved) = read(file.path(), None);
        assert_eq!(first, prefix);
        let cursor = saved.unwrap();
        file.write_all(b"par").unwrap();
        let (suffix, partial) = read(file.path(), Some(&cursor));
        assert_eq!(suffix, b"par");
        assert!(partial.is_none());
        file.write_all(b"t\n").unwrap();
        let (suffix, next) = read(file.path(), Some(&cursor));
        assert_eq!(suffix, b"part\n");
        assert!(next.is_some());
        assert!(read(file.path(), next.as_ref()).0.is_empty());
    }

    #[test]
    fn invalidated_prefix_and_raced_source_are_not_trusted() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"old\n").unwrap();
        let (_, saved) = read(file.path(), None);
        file.as_file_mut().rewind().unwrap();
        file.write_all(b"new\nnewer\n").unwrap();
        let (whole, next) = read(file.path(), saved.as_ref());
        assert_eq!(whole, b"new\nnewer\n");
        file.as_file().set_len(4).unwrap();
        assert_eq!(read(file.path(), next.as_ref()).0, b"new\n");
        let mut raced = UsageReader::open(file.path(), None).unwrap();
        io::copy(&mut raced, &mut io::sink()).unwrap();
        file.write_all(b"later\n").unwrap();
        assert!(raced.finish().is_err());
    }

    #[test]
    fn damaged_or_misbound_state_falls_back_to_cold_read() {
        let mut frame = pack("id", b"state").unwrap();
        assert_eq!(unpack("id", &frame).unwrap(), b"state");
        assert!(unpack("other", &frame).is_none());
        frame[32] ^= 1;
        assert!(unpack("id", &frame).is_none());
        assert!(unpack("id", b"").is_none());
    }
}
