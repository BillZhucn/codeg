//! Read-only SQLite snapshot helpers and SQLite-aware cache fingerprints.

#[cfg(not(unix))]
pub(crate) mod agy_tail;

use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

const BUSY_TIMEOUT: Duration = Duration::from_millis(200);
const DB_HEADER_BYTES: usize = 100;
const DB_CHANGE_COUNTER_OFFSET: usize = 24;
const DB_VERSION_VALID_FOR_OFFSET: usize = 92;
const WAL_HEADER_BYTES: usize = 32;
const WAL_FRAME_HEADER_BYTES: usize = 24;
const WAL_MAGIC_LE: [u8; 4] = [0x37, 0x7f, 0x06, 0x82];
const WAL_MAGIC_BE: [u8; 4] = [0x37, 0x7f, 0x06, 0x83];
const SHM_INDEX_HDR_BYTES: usize = 48;
const SHM_INDEX_HDR_PAIR_BYTES: usize = SHM_INDEX_HDR_BYTES * 2;
const SHM_IS_INIT_OFFSET: usize = 12;
const SHM_MX_FRAME_OFFSET: usize = 16;
const SHM_SALT_OFFSET: usize = 32;
const MAX_WAL_FINGERPRINT_FRAMES: u64 = 4096;

/// Sibling `-wal` path for `db_path` (`foo.db` -> `foo.db-wal`).
///
/// Always appends to the raw `OsString` rather than calling `with_extension`,
/// which would replace `.db` when the filename contains extra dots.
pub(super) fn wal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

/// Sibling `-shm` WAL-index path for `db_path` (`foo.db` -> `foo.db-shm`).
pub(super) fn shm_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-shm");
    PathBuf::from(os)
}

/// Sibling `-journal` rollback path for `db_path` (`foo.db` -> `foo.db-journal`).
pub(super) fn journal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-journal");
    PathBuf::from(os)
}

/// Returns `true` when `db_path` has a rollback `-journal` that may hold
/// unrecovered pre-crash pages (`DELETE`, non-empty `TRUNCATE`, or unzeroed
/// `PERSIST` header).
pub(super) fn has_hot_journal(db_path: &Path) -> bool {
    let path = journal_path(db_path);
    match std::fs::metadata(&path) {
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(meta) if meta.len() == 0 => false,
        Ok(meta) => !(meta.len() >= 8 && read_bytes_at::<8>(&path, 0) == Some([0u8; 8])),
    }
}

/// Outcome of [`with_read_tx_tracked`], recording exact open attempts and
/// whether a read transaction actually executed.
#[derive(Debug)]
pub(super) struct ReadTxOutcome<T> {
    pub value: Option<T>,
    #[allow(dead_code)]
    pub physical_open_attempts: usize,
    #[cfg_attr(unix, allow(dead_code))]
    pub had_open_or_probe_failure: bool,
    #[cfg_attr(unix, allow(dead_code))]
    pub tx_completed: bool,
}

fn try_open_with_probe<P>(
    db_path: &Path,
    flags: OpenFlags,
    begin_read_tx: bool,
    probe: &P,
) -> Option<Connection>
where
    P: Fn(&Connection) -> bool,
{
    #[cfg(test)]
    let after_hook = {
        let (res, hook) = super::detail_cache::test_hooks::before_open(db_path, None);
        if res.is_err() {
            return None;
        }
        hook
    };
    let conn = Connection::open_with_flags(db_path, flags).ok()?;
    #[cfg(test)]
    if let Some(hook) = after_hook {
        hook();
    }
    let _ = conn.busy_timeout(BUSY_TIMEOUT);
    if begin_read_tx && conn.execute_batch("BEGIN DEFERRED;").is_err() {
        return None;
    }
    if !probe(&conn) {
        if begin_read_tx {
            let _ = conn.execute_batch("ROLLBACK;");
        }
        return None;
    }
    let _ = conn.pragma_update(None, "query_only", true);
    Some(conn)
}

fn open_with_fallback_tracked<P>(
    db_path: &Path,
    begin_read_tx: bool,
    probe: &P,
) -> (Option<Connection>, usize, bool)
where
    P: Fn(&Connection) -> bool,
{
    let meta = match super::detail_cache::hook_path_metadata(db_path) {
        Ok(meta) => meta,
        Err(_) => return (None, 0, true),
    };
    if meta.len() == 0 {
        return (None, 0, false);
    }

    if let Some(conn) = try_open_with_probe(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        begin_read_tx,
        probe,
    ) {
        return (Some(conn), 1, false);
    }
    let conn = try_open_with_probe(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        begin_read_tx,
        probe,
    );
    let failed = conn.is_none();
    (conn, 2, failed)
}

fn open_with_fallback<P>(db_path: &Path, begin_read_tx: bool, probe: &P) -> Option<Connection>
where
    P: Fn(&Connection) -> bool,
{
    open_with_fallback_tracked(db_path, begin_read_tx, probe).0
}

/// Open `db_path` for a read under standard SQLite locking without leaving an
/// active transaction open (safe for long-lived `PRAGMA data_version` polling).
pub(super) fn open_snapshot<P>(db_path: &Path, probe: P) -> Option<Connection>
where
    P: Fn(&Connection) -> bool,
{
    open_with_fallback(db_path, false, &probe)
}

/// Run `f` inside an isolated `BEGIN DEFERRED` read transaction started before
/// `probe`, preventing concurrent writers from locking or interleaving between
/// `probe` and subsequent queries.
pub(super) fn with_read_tx<P, F, T>(db_path: &Path, probe: P, f: F) -> Option<T>
where
    P: Fn(&Connection) -> bool,
    F: FnOnce(&Connection) -> T,
{
    let conn = open_with_fallback(db_path, true, &probe)?;
    let out = f(&conn);
    let _ = conn.execute_batch("ROLLBACK;");
    Some(out)
}

/// Tracked variant of [`with_read_tx`] that reports physical open attempts,
/// open/probe failures, and whether the closure ran inside a live read tx.
pub(super) fn with_read_tx_tracked<P, F, T>(db_path: &Path, probe: P, f: F) -> ReadTxOutcome<T>
where
    P: Fn(&Connection) -> bool,
    F: FnOnce(&Connection) -> T,
{
    let (conn, physical_open_attempts, had_open_or_probe_failure) =
        open_with_fallback_tracked(db_path, true, &probe);
    let Some(conn) = conn else {
        return ReadTxOutcome {
            value: None,
            physical_open_attempts,
            had_open_or_probe_failure,
            tx_completed: false,
        };
    };
    let out = f(&conn);
    let _ = conn.execute_batch("ROLLBACK;");
    ReadTxOutcome {
        value: Some(out),
        physical_open_attempts,
        had_open_or_probe_failure,
        tx_completed: true,
    }
}

/// SQLite-aware fingerprint for a database and its `-wal` / `-shm` state.
///
/// Captures the main DB change counter (`bytes 24..28`) and `version-valid-for`
/// (`bytes 92..96`). When a non-empty `-wal` is present, also captures the WAL
/// 32-byte header, a digest of all WAL frame headers, and the committed
/// `WalIndexHdr` (`-shm` bytes `0..96`, excluding reader marks at `96..136`),
/// catching paused WAL commits and recycled WAL appends without touching `-shm`
/// on dormant 0-byte WAL databases.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SqliteHeaderFingerprint {
    // Keep file identity in the in-process key as well as the disk digest.
    // A replacement can preserve length, modification time and SQLite counters.
    #[cfg(not(unix))]
    db_created: Option<SystemTime>,
    db_mtime: Option<SystemTime>,
    db_size: u64,
    db_change_tokens: Option<([u8; 4], [u8; 4])>,
    wal: WalFingerprint,
}

/// Stable key for an already verified Windows usage snapshot. Require both
/// file identity metadata and all the evidence for an active WAL. Empty DBs,
/// incomplete stamps and live changes are never persisted. Unlike a cached
/// path, the digest does not disclose the AGY store's location.
#[cfg(not(unix))]
impl SqliteHeaderFingerprint {
    pub(super) fn usage_digest(&self, path: &Path) -> Option<[u8; 32]> {
        let meta = std::fs::metadata(path).ok()?;
        let modified = self.db_mtime?;
        let created = self.db_created?;
        if !meta.is_file() || meta.len() != self.db_size
            || meta.modified().ok()? != modified || meta.created().ok()? != created
        {
            return None;
        }
        self.digest(path)
    }

    fn digest(&self, path: &Path) -> Option<[u8; 32]> {
        let created = self.db_created?;
        let modified = self.db_mtime?;
        let (counter, valid_for) = self.db_change_tokens?;
        let nanos = |t: SystemTime| t.duration_since(SystemTime::UNIX_EPOCH).ok().map(|d| d.as_nanos());
        let mut digest = Sha256::new();
        digest.update(Sha256::digest(path.as_os_str().as_encoded_bytes()));
        digest.update(nanos(created)?.to_le_bytes());
        digest.update(nanos(modified)?.to_le_bytes());
        digest.update(self.db_size.to_le_bytes());
        digest.update(counter);
        digest.update(valid_for);
        if let Some((mtime, size)) = self.wal.token {
            digest.update(nanos(mtime?)?.to_le_bytes());
            digest.update(size.to_le_bytes());
            if size > 0 {
                digest.update(self.wal.header?);
                digest.update(self.wal.frames_digest?);
                digest.update(self.wal.shm_index_hdr?);
            }
        }
        Some(digest.finalize().into())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct WalFingerprint {
    token: Option<(Option<SystemTime>, u64)>,
    header: Option<[u8; WAL_HEADER_BYTES]>,
    frames_digest: Option<[u8; 32]>,
    shm_index_hdr: Option<[u8; SHM_INDEX_HDR_BYTES]>,
}

fn read_bytes_at<const N: usize>(path: &Path, offset: u64) -> Option<[u8; N]> {
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = [0u8; N];
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn read_wal_index_header(
    shm: &Path,
    wal_header: &[u8; WAL_HEADER_BYTES],
    num_frames: u64,
) -> Option<[u8; SHM_INDEX_HDR_BYTES]> {
    let pair = read_bytes_at::<SHM_INDEX_HDR_PAIR_BYTES>(shm, 0)?;
    let copy1 = &pair[..SHM_INDEX_HDR_BYTES];
    let copy2 = &pair[SHM_INDEX_HDR_BYTES..];
    if copy1 != copy2 || copy1[SHM_IS_INIT_OFFSET] != 1 {
        return None;
    }
    if copy1[SHM_SALT_OFFSET..SHM_SALT_OFFSET + 8] != wal_header[16..24] {
        return None;
    }
    let mx_frame = u32::from_ne_bytes(
        copy1[SHM_MX_FRAME_OFFSET..SHM_MX_FRAME_OFFSET + 4]
            .try_into()
            .ok()?,
    );
    if u64::from(mx_frame) > num_frames {
        return None;
    }
    copy1.try_into().ok()
}

fn fingerprint_wal(db_path: &Path) -> Option<WalFingerprint> {
    let wal = wal_path(db_path);
    let wal_meta = match std::fs::metadata(&wal) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Some(WalFingerprint::default()),
        Err(_) => return None,
    };
    let wal_size = wal_meta.len();
    let token = Some((wal_meta.modified().ok(), wal_size));
    if wal_size == 0 {
        // Dormant zero-byte WAL: avoid extra file opens (and never touch -shm).
        return Some(WalFingerprint {
            token,
            ..Default::default()
        });
    }
    if wal_size < WAL_HEADER_BYTES as u64 {
        return None;
    }

    let mut wal_file = File::open(&wal).ok()?;
    let mut wal_header = [0u8; WAL_HEADER_BYTES];
    wal_file.read_exact(&mut wal_header).ok()?;

    let magic = &wal_header[0..4];
    if magic != WAL_MAGIC_LE && magic != WAL_MAGIC_BE {
        return None;
    }
    let page_size = u32::from_be_bytes(wal_header[8..12].try_into().ok()?);
    if !(512..=65536).contains(&page_size) || !page_size.is_power_of_two() {
        return None;
    }

    let frame_stride = WAL_FRAME_HEADER_BYTES as u64 + u64::from(page_size);
    let frames_bytes = wal_size - WAL_HEADER_BYTES as u64;
    if !frames_bytes.is_multiple_of(frame_stride) {
        return None;
    }
    let num_frames = frames_bytes / frame_stride;
    if num_frames > MAX_WAL_FINGERPRINT_FRAMES {
        return None;
    }

    let shm_index_hdr = read_wal_index_header(&shm_path(db_path), &wal_header, num_frames)?;
    let mx_frame = u32::from_ne_bytes(
        shm_index_hdr[SHM_MX_FRAME_OFFSET..SHM_MX_FRAME_OFFSET + 4]
            .try_into()
            .ok()?,
    );

    let mut hasher = Sha256::new();
    hasher.update(wal_header);
    hasher.update(shm_index_hdr);
    hasher.update(num_frames.to_le_bytes());
    hasher.update(mx_frame.to_le_bytes());
    let mut frame_hdr = [0u8; WAL_FRAME_HEADER_BYTES];
    if mx_frame > 0 {
        wal_file.seek(SeekFrom::Start(WAL_HEADER_BYTES as u64)).ok()?;
        wal_file.read_exact(&mut frame_hdr).ok()?;
        hasher.update(frame_hdr);
        if mx_frame > 1 {
            let last_offset =
                WAL_HEADER_BYTES as u64 + (u64::from(mx_frame) - 1) * frame_stride;
            wal_file.seek(SeekFrom::Start(last_offset)).ok()?;
            wal_file.read_exact(&mut frame_hdr).ok()?;
            hasher.update(frame_hdr);
        }
    } else if num_frames > 0 {
        wal_file.seek(SeekFrom::Start(WAL_HEADER_BYTES as u64)).ok()?;
        wal_file.read_exact(&mut frame_hdr).ok()?;
        hasher.update(frame_hdr);
    }

    Some(WalFingerprint {
        token,
        header: Some(wal_header),
        frames_digest: Some(hasher.finalize().into()),
        shm_index_hdr: Some(shm_index_hdr),
    })
}

pub(super) fn header_fingerprint(db_path: &Path) -> Option<SqliteHeaderFingerprint> {
    if has_hot_journal(db_path) {
        return None;
    }

    let db_meta = std::fs::metadata(db_path).ok()?;
    let db_size = db_meta.len();
    if db_size == 0 {
        return None;
    }

    let db_change_tokens = if db_size >= DB_HEADER_BYTES as u64 {
        let header = read_bytes_at::<DB_HEADER_BYTES>(db_path, 0)?;
        let change_counter: [u8; 4] = header
            [DB_CHANGE_COUNTER_OFFSET..DB_CHANGE_COUNTER_OFFSET + 4]
            .try_into()
            .ok()?;
        let version_valid_for: [u8; 4] = header
            [DB_VERSION_VALID_FOR_OFFSET..DB_VERSION_VALID_FOR_OFFSET + 4]
            .try_into()
            .ok()?;
        Some((change_counter, version_valid_for))
    } else {
        None
    };

    let wal = fingerprint_wal(db_path)?;

    Some(SqliteHeaderFingerprint {
        #[cfg(not(unix))]
        db_created: db_meta.created().ok(),
        db_mtime: db_meta.modified().ok(),
        db_size,
        db_change_tokens,
        wal,
    })
}

/// Strict three-state SQLite header fingerprint used by `detail_cache`.
///
/// - **Unix**: calls `symlink_metadata` ONLY (**0 file opens**), returning
///   `Absent` on `NotFound` and `Unverifiable` otherwise.
/// - **Windows**: returns `Absent` on `NotFound`; `Unverifiable` on stat error,
///   hot `-journal`, nonempty `< 100B` DB, or `db_size == 0 && (wal_size > 0 || -wal stat err)`;
///   `Verified(db_size = 0, wal = 0)` for a genuine empty placeholder
///   (`db_size == 0` with absent or 0-byte `-wal`); and `Verified` for nonempty
///   `>= 100B` DBs with a verified WAL/SHM fingerprint.
///
/// Boundary documented for Windows: an in-place rewrite whose `db_size`,
/// `db_mtime`, `change_counter`, `version_valid_for`, and WAL/SHM fingerprints
/// are all bit-for-bit identical is indistinguishable without reading all DB pages.
#[cfg_attr(unix, allow(dead_code))]
pub(super) fn strict_header_fingerprint(
    db_path: &Path,
) -> super::detail_cache::DependencyState<SqliteHeaderFingerprint> {
    use super::detail_cache::DependencyState;

    #[cfg(unix)]
    {
        match super::detail_cache::hook_symlink_metadata(db_path) {
            Err(err) if err.kind() == ErrorKind::NotFound => DependencyState::Absent,
            _ => DependencyState::Unverifiable,
        }
    }

    #[cfg(not(unix))]
    {
        if has_hot_journal_fp(db_path) {
            return DependencyState::Unverifiable;
        }

        let db_meta = match super::detail_cache::hook_path_metadata(db_path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return DependencyState::Absent,
            Err(_) => return DependencyState::Unverifiable,
        };
        if !db_meta.file_type().is_file() {
            return DependencyState::Unverifiable;
        }

        let db_size = db_meta.len();
        if db_size == 0 {
            let wal = wal_path(db_path);
            return match super::detail_cache::hook_path_metadata(&wal) {
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    DependencyState::Verified(SqliteHeaderFingerprint {
                        db_created: db_meta.created().ok(),
                        db_mtime: db_meta.modified().ok(),
                        db_size: 0,
                        db_change_tokens: None,
                        wal: WalFingerprint::default(),
                    })
                }
                Ok(wm) if wm.file_type().is_file() && wm.len() == 0 => {
                    DependencyState::Verified(SqliteHeaderFingerprint {
                        db_created: db_meta.created().ok(),
                        db_mtime: db_meta.modified().ok(),
                        db_size: 0,
                        db_change_tokens: None,
                        wal: WalFingerprint {
                            token: Some((wm.modified().ok(), 0)),
                            ..Default::default()
                        },
                    })
                }
                _ => DependencyState::Unverifiable,
            };
        }

        if db_size < DB_HEADER_BYTES as u64 {
            return DependencyState::Unverifiable;
        }

        let Some(header) = read_bytes_at_fp::<DB_HEADER_BYTES>(db_path, 0) else {
            return DependencyState::Unverifiable;
        };
        match verified_header(db_path, &db_meta, &header) {
            Some(fp) => DependencyState::Verified(fp),
            None => DependencyState::Unverifiable,
        }
    }
}

#[cfg(not(unix))]
fn verified_header(
    path: &Path,
    meta: &std::fs::Metadata,
    header: &[u8; DB_HEADER_BYTES],
) -> Option<SqliteHeaderFingerprint> {
    let counter = header[DB_CHANGE_COUNTER_OFFSET..DB_CHANGE_COUNTER_OFFSET + 4].try_into().ok()?;
    let valid = header[DB_VERSION_VALID_FOR_OFFSET..DB_VERSION_VALID_FOR_OFFSET + 4].try_into().ok()?;
    Some(SqliteHeaderFingerprint {
        db_created: meta.created().ok(),
        db_mtime: meta.modified().ok(),
        db_size: meta.len(),
        db_change_tokens: Some((counter, valid)),
        wal: fingerprint_wal_fp(path)?,
    })
}

/// An idle probe never authorizes replay. In the common case one handle
/// supplies file identity, length, timestamps and both SQLite counters.
/// Check companions just as strictly as the parser. On any uncertainty
/// the caller resolves placeholders, legacy roots and failure states.
#[cfg(not(unix))]
pub(super) fn probe_usage_digest(path: &Path) -> Option<[u8; 32]> {
    let mut file = open_fp(path)?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() < DB_HEADER_BYTES as u64 || has_hot_journal_fp(path) {
        return None;
    }
    let mut header = [0; DB_HEADER_BYTES];
    file.read_exact(&mut header).ok()?;
    verified_header(path, &meta, &header)?.digest(path)
}

#[cfg(not(unix))]
fn has_hot_journal_fp(db_path: &Path) -> bool {
    let path = journal_path(db_path);
    match super::detail_cache::hook_path_metadata(&path) {
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(meta) if meta.len() == 0 => false,
        Ok(meta) => !(meta.len() >= 8 && read_bytes_at_fp::<8>(&path, 0) == Some([0u8; 8])),
    }
}

#[cfg(not(unix))]
fn open_fp(path: &Path) -> Option<File> {
    #[cfg(test)]
    {
        let (res, _hook) = super::detail_cache::test_hooks::before_open(
            path,
            Some(super::detail_cache::test_hooks::ReaderTag::WindowsFingerprint),
        );
        res.ok()?;
    }
    File::open(path).ok()
}

#[cfg(not(unix))]
fn read_bytes_at_fp<const N: usize>(path: &Path, offset: u64) -> Option<[u8; N]> {
    let mut file = open_fp(path)?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = [0u8; N];
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

#[cfg(not(unix))]
fn fingerprint_wal_fp(db_path: &Path) -> Option<WalFingerprint> {
    let wal = wal_path(db_path);
    let wal_meta = match super::detail_cache::hook_path_metadata(&wal) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Some(WalFingerprint::default()),
        Err(_) => return None,
    };
    let wal_size = wal_meta.len();
    let token = Some((wal_meta.modified().ok(), wal_size));
    if wal_size == 0 {
        return Some(WalFingerprint {
            token,
            ..Default::default()
        });
    }
    if wal_size < WAL_HEADER_BYTES as u64 {
        return None;
    }
    #[cfg(test)]
    {
        let (res, _hook) = super::detail_cache::test_hooks::before_open(
            &wal,
            Some(super::detail_cache::test_hooks::ReaderTag::WindowsFingerprint),
        );
        res.ok()?;
    }
    let mut wal_file = File::open(&wal).ok()?;
    let mut wal_header = [0u8; WAL_HEADER_BYTES];
    wal_file.read_exact(&mut wal_header).ok()?;
    let magic = &wal_header[0..4];
    if magic != WAL_MAGIC_LE && magic != WAL_MAGIC_BE {
        return None;
    }
    let page_size = u32::from_be_bytes(wal_header[8..12].try_into().ok()?);
    if !(512..=65536).contains(&page_size) || !page_size.is_power_of_two() {
        return None;
    }
    let frame_stride = WAL_FRAME_HEADER_BYTES as u64 + u64::from(page_size);
    let frames_bytes = wal_size - WAL_HEADER_BYTES as u64;
    if !frames_bytes.is_multiple_of(frame_stride) {
        return None;
    }
    let num_frames = frames_bytes / frame_stride;
    if num_frames > MAX_WAL_FINGERPRINT_FRAMES {
        return None;
    }
    let shm = shm_path(db_path);
    let pair = read_bytes_at_fp::<SHM_INDEX_HDR_PAIR_BYTES>(&shm, 0)?;
    let copy1 = &pair[..SHM_INDEX_HDR_BYTES];
    let copy2 = &pair[SHM_INDEX_HDR_BYTES..];
    if copy1 != copy2 || copy1[SHM_IS_INIT_OFFSET] != 1 {
        return None;
    }
    if copy1[SHM_SALT_OFFSET..SHM_SALT_OFFSET + 8] != wal_header[16..24] {
        return None;
    }
    let mx_frame = u32::from_ne_bytes(
        copy1[SHM_MX_FRAME_OFFSET..SHM_MX_FRAME_OFFSET + 4]
            .try_into()
            .ok()?,
    );
    if u64::from(mx_frame) > num_frames {
        return None;
    }
    let shm_index_hdr: [u8; SHM_INDEX_HDR_BYTES] = copy1.try_into().ok()?;
    let mut hasher = Sha256::new();
    hasher.update(wal_header);
    hasher.update(shm_index_hdr);
    hasher.update(num_frames.to_le_bytes());
    hasher.update(mx_frame.to_le_bytes());
    let mut frame_hdr = [0u8; WAL_FRAME_HEADER_BYTES];
    if mx_frame > 0 {
        wal_file.seek(SeekFrom::Start(WAL_HEADER_BYTES as u64)).ok()?;
        wal_file.read_exact(&mut frame_hdr).ok()?;
        hasher.update(frame_hdr);
        if mx_frame > 1 {
            let last_offset =
                WAL_HEADER_BYTES as u64 + (u64::from(mx_frame) - 1) * frame_stride;
            wal_file.seek(SeekFrom::Start(last_offset)).ok()?;
            wal_file.read_exact(&mut frame_hdr).ok()?;
            hasher.update(frame_hdr);
        }
    } else if num_frames > 0 {
        wal_file.seek(SeekFrom::Start(WAL_HEADER_BYTES as u64)).ok()?;
        wal_file.read_exact(&mut frame_hdr).ok()?;
        hasher.update(frame_hdr);
    }
    Some(WalFingerprint {
        token,
        header: Some(wal_header),
        frames_digest: Some(hasher.finalize().into()),
        shm_index_hdr: Some(shm_index_hdr),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wal_path_preserves_extra_dots_in_stem() {
        let p = Path::new("/tmp/my.session.v2.db");
        assert_eq!(wal_path(p), PathBuf::from("/tmp/my.session.v2.db-wal"));
    }

    #[test]
    fn journal_path_preserves_extra_dots_in_stem() {
        let p = Path::new("/tmp/my.session.v2.db");
        assert_eq!(
            journal_path(p),
            PathBuf::from("/tmp/my.session.v2.db-journal")
        );
    }

    #[test]
    fn open_snapshot_recovers_hot_rollback_journal() {
        let dir = tempfile::tempdir().unwrap();
        let src_db = dir.path().join("source.db");
        let crashed_db = dir.path().join("crashed.db");
        let crashed_journal = journal_path(&crashed_db);

        let conn = Connection::open(&src_db).unwrap();
        conn.pragma_update(None, "page_size", 1024).unwrap();
        conn.pragma_update(None, "journal_mode", "DELETE").unwrap();
        conn.pragma_update(None, "cache_size", 1).unwrap();
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)", [])
            .unwrap();
        let pad = "x".repeat(200);
        {
            let tx = conn.unchecked_transaction().unwrap();
            for id in 1..=200 {
                tx.execute(
                    "INSERT INTO items (id, val) VALUES (?1, ?2)",
                    rusqlite::params![id, format!("orig-{id:03}-{pad}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        for id in 1..=199 {
            conn.execute(
                "UPDATE items SET val = ?1 WHERE id = ?2",
                rusqlite::params![format!("dirty-{id:03}-{pad}"), id],
            )
            .unwrap();
        }
        let src_journal = journal_path(&src_db);
        assert!(src_journal.exists(), "expected active rollback journal");
        std::fs::copy(&src_db, &crashed_db).unwrap();
        std::fs::copy(&src_journal, &crashed_journal).unwrap();
        let _ = conn.execute_batch("ROLLBACK;");
        drop(conn);

        assert!(
            crashed_journal.exists() && std::fs::metadata(&crashed_journal).unwrap().len() > 0,
            "expected non-empty hot rollback journal on crashed copy"
        );

        let snap = open_snapshot(&crashed_db, |c| {
            c.query_row("SELECT 1 FROM items LIMIT 1", [], |_| Ok(()))
                .is_ok()
        })
        .expect("snapshot should recover crashed db with hot journal");
        let recovered_orig: i64 = snap
            .query_row(
                "SELECT count(*) FROM items WHERE val LIKE 'orig-%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let recovered_dirty: i64 = snap
            .query_row(
                "SELECT count(*) FROM items WHERE val LIKE 'dirty-%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(recovered_orig, 200);
        assert_eq!(recovered_dirty, 0);
    }

    #[test]
    fn open_snapshot_does_not_read_uncommitted_rollback_writer() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("locked.db");
        let conn = Connection::open(&db).unwrap();
        conn.pragma_update(None, "page_size", 1024).unwrap();
        conn.pragma_update(None, "journal_mode", "DELETE").unwrap();
        conn.pragma_update(None, "cache_size", 1).unwrap();
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)", [])
            .unwrap();
        let pad = "x".repeat(200);
        {
            let tx = conn.unchecked_transaction().unwrap();
            for id in 1..=200 {
                tx.execute(
                    "INSERT INTO items (id, val) VALUES (?1, ?2)",
                    rusqlite::params![id, format!("orig-{id:03}-{pad}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        // Hold an active transaction with spilled dirty pages.
        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        for id in 1..=199 {
            conn.execute(
                "UPDATE items SET val = ?1 WHERE id = ?2",
                rusqlite::params![format!("dirty-{id:03}-{pad}"), id],
            )
            .unwrap();
        }

        assert!(
            open_snapshot(&db, |c| {
                c.query_row("SELECT 1 FROM items LIMIT 1", [], |_| Ok(()))
                    .is_ok()
            })
            .is_none(),
            "open_snapshot must respect SQLite locks and refuse uncommitted spilled pages"
        );
        assert!(
            header_fingerprint(&db).is_none(),
            "hot rollback journal must prevent caching uncommitted state"
        );

        conn.execute_batch("ROLLBACK;").unwrap();
        drop(conn);

        let snap = open_snapshot(&db, |c| {
            c.query_row("SELECT 1 FROM items LIMIT 1", [], |_| Ok(()))
                .is_ok()
        })
        .expect("snapshot should succeed once writer rolls back");
        let recovered_orig: i64 = snap
            .query_row(
                "SELECT count(*) FROM items WHERE val LIKE 'orig-%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let recovered_dirty: i64 = snap
            .query_row(
                "SELECT count(*) FROM items WHERE val LIKE 'dirty-%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(recovered_orig, 200);
        assert_eq!(recovered_dirty, 0);
    }

    #[cfg(not(unix))]
    #[test]
    fn a_snapshot_cannot_bind_to_a_replacement_with_a_different_creation_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY)").unwrap();
        let live = header_fingerprint(&path).unwrap();
        assert!(live.usage_digest(&path).is_some());
        let mut different_file = live.clone();
        different_file.db_created = Some(std::time::SystemTime::UNIX_EPOCH);
        assert_ne!(different_file, live);
        assert!(different_file.usage_digest(&path).is_none());
    }

    #[cfg(not(unix))]
    #[test]
    fn idle_probe_agrees_with_strict_identity_and_rejects_hot_companions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("worker.db");
        let probe = || {
            let strict = strict_header_fingerprint(&path);
            let fast = probe_usage_digest(&path);
            assert_eq!(fast, strict.verified().and_then(|fp| fp.usage_digest(&path)));
            fast
        };
        assert!(probe().is_none());
        std::fs::write(&path, []).unwrap();
        assert!(probe().is_none());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE t(v INTEGER); INSERT INTO t VALUES(0);").unwrap();
        let pin = || {
            let file = File::options().write(true).open(&path).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000)).unwrap();
        };
        pin();
        let before = probe().unwrap();
        db.execute_batch("UPDATE t SET v=1").unwrap();
        pin();
        assert_ne!(probe().unwrap(), before);
        db.execute_batch("PRAGMA journal_mode=WAL; UPDATE t SET v=2;").unwrap();
        let wal = probe().unwrap();
        db.execute_batch("UPDATE t SET v=3;").unwrap();
        assert_ne!(probe().unwrap(), wal);
        drop(db);
        std::fs::write(journal_path(&path), [1; 8]).unwrap();
        assert!(probe().is_none());
    }

    #[test]
    fn header_fingerprint_detects_in_place_update() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("index.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", [])
            .unwrap();
        conn.execute("INSERT INTO t (id, v) VALUES (1, 'aaaa')", [])
            .unwrap();

        let sentinel_time =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let pin_mtime = || {
            let f = std::fs::OpenOptions::new().write(true).open(&db).unwrap();
            f.set_modified(sentinel_time).unwrap();
        };

        pin_mtime();
        let fp1 = header_fingerprint(&db).expect("fp1");
        conn.execute("UPDATE t SET v = 'bbbb' WHERE id = 1", [])
            .unwrap();
        pin_mtime();
        let fp2 = header_fingerprint(&db).expect("fp2");
        assert_ne!(fp1, fp2);
    }

    #[test]
    fn header_fingerprint_detects_recycled_wal_updates_with_preserved_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("recycled.db");
        let wal = wal_path(&db);
        let conn = Connection::open(&db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", [])
            .unwrap();
        for id in 1..=10 {
            conn.execute(
                "INSERT INTO t (id, v) VALUES (?1, ?2)",
                rusqlite::params![id, format!("init-{id:03}-aaaa")],
            )
            .unwrap();
        }
        conn.execute_batch("PRAGMA wal_checkpoint(RESTART);")
            .unwrap();

        let sentinel_time =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let pin_mtime = |path: &Path| {
            let f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
            f.set_modified(sentinel_time).unwrap();
        };

        conn.execute("UPDATE t SET v = 'init-001-bbbb' WHERE id = 1", [])
            .unwrap();
        pin_mtime(&db);
        pin_mtime(&wal);
        let wal_size_1 = std::fs::metadata(&wal).unwrap().len();
        let fp1 = header_fingerprint(&db).expect("fp1");

        conn.execute("UPDATE t SET v = 'init-002-cccc' WHERE id = 2", [])
            .unwrap();
        pin_mtime(&db);
        pin_mtime(&wal);
        let wal_size_2 = std::fs::metadata(&wal).unwrap().len();
        let fp2 = header_fingerprint(&db).expect("fp2");
        assert_eq!(wal_size_1, wal_size_2);
        assert_ne!(
            fp1, fp2,
            "same-size recycled WAL append with preserved mtime must change fingerprint"
        );

        conn.execute_batch("PRAGMA wal_checkpoint(RESTART);")
            .unwrap();
        conn.execute("UPDATE t SET v = 'init-003-dddd' WHERE id = 3", [])
            .unwrap();
        pin_mtime(&db);
        pin_mtime(&wal);
        let wal_size_3 = std::fs::metadata(&wal).unwrap().len();
        let fp3 = header_fingerprint(&db).expect("fp3");
        assert_eq!(wal_size_2, wal_size_3);
        assert_ne!(
            fp2, fp3,
            "restarted WAL cycle with preserved mtime must change fingerprint"
        );
    }

    #[test]
    fn with_read_tx_holds_lock_across_probe_and_queries() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("read-tx.db");
        let writer = Connection::open(&db).unwrap();
        writer
            .execute("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)", [])
            .unwrap();
        writer
            .execute("INSERT INTO items (id, val) VALUES (1, 'ok')", [])
            .unwrap();
        writer.busy_timeout(Duration::from_millis(0)).unwrap();

        let val: String = with_read_tx(
            &db,
            |c| c.query_row("SELECT 1 FROM items LIMIT 1", [], |_| Ok(())).is_ok(),
            |conn| {
                assert!(
                    writer.execute_batch("BEGIN EXCLUSIVE;").is_err(),
                    "writer must not acquire EXCLUSIVE lock while with_read_tx is active"
                );
                conn.query_row("SELECT val FROM items WHERE id = 1", [], |r| r.get(0))
                    .unwrap()
            },
        )
        .expect("with_read_tx succeeds");
        assert_eq!(val, "ok");

        writer
            .execute_batch("BEGIN EXCLUSIVE; ROLLBACK;")
            .expect("read lock must be released after with_read_tx returns");
    }

    #[test]
    fn shm_path_preserves_extra_dots_in_stem() {
        let p = Path::new("/tmp/my.session.v2.db");
        assert_eq!(shm_path(p), PathBuf::from("/tmp/my.session.v2.db-shm"));
    }

    #[test]
    fn header_fingerprint_changes_when_wal_index_publishes_commit() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("publish.db");
        let shm = shm_path(&db);
        let conn = Connection::open(&db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", [])
            .unwrap();
        conn.execute("INSERT INTO t (id, v) VALUES (1, 'a'), (2, 'b')", [])
            .unwrap();

        let old_hdr = read_bytes_at::<SHM_INDEX_HDR_PAIR_BYTES>(&shm, 0).expect("old shm hdr");

        conn.execute("INSERT INTO t (id, v) VALUES (3, 'c')", [])
            .unwrap();
        let new_hdr = read_bytes_at::<SHM_INDEX_HDR_PAIR_BYTES>(&shm, 0).expect("new shm hdr");
        assert_ne!(old_hdr, new_hdr);

        let write_shm_hdr = |bytes: &[u8; SHM_INDEX_HDR_PAIR_BYTES]| {
            let mut f = std::fs::OpenOptions::new().write(true).open(&shm).unwrap();
            f.seek(SeekFrom::Start(0)).unwrap();
            f.write_all(bytes).unwrap();
            f.flush().unwrap();
        };

        // Simulate writer paused at fdatasync: -wal already holds txn #3, while
        // -shm still advertises txn #2's WalIndexHdr.
        write_shm_hdr(&old_hdr);
        let fp_pre_publish = header_fingerprint(&db).expect("pre-publish fp");
        #[cfg(not(unix))]
        let probe_before = probe_usage_digest(&db).unwrap();

        // Publish txn #3 in -shm without modifying .db or -wal.
        write_shm_hdr(&new_hdr);
        let fp_post_publish = header_fingerprint(&db).expect("post-publish fp");
        #[cfg(not(unix))]
        assert_ne!(probe_before, probe_usage_digest(&db).unwrap());
        assert_ne!(
            fp_pre_publish, fp_post_publish,
            "publishing WAL commit in -shm WalIndexHdr must invalidate fingerprint"
        );

        // Torn copy1 != copy2 in -shm must bypass caching (return None).
        let mut torn_hdr = new_hdr;
        torn_hdr[SHM_INDEX_HDR_BYTES] ^= 0xff;
        write_shm_hdr(&torn_hdr);
        #[cfg(not(unix))]
        assert!(probe_usage_digest(&db).is_none());
        assert!(
            header_fingerprint(&db).is_none(),
            "inconsistent WalIndexHdr pair must bypass cache"
        );

        write_shm_hdr(&new_hdr);
    }
}
