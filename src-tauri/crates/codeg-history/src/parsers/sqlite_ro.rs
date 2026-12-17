//! Read-only SQLite snapshot helpers and SQLite-aware cache fingerprints.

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

fn try_open_with_probe<P>(
    db_path: &Path,
    flags: OpenFlags,
    begin_read_tx: bool,
    probe: &P,
) -> Option<Connection>
where
    P: Fn(&Connection) -> bool,
{
    let conn = Connection::open_with_flags(db_path, flags).ok()?;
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

fn open_with_fallback<P>(db_path: &Path, begin_read_tx: bool, probe: &P) -> Option<Connection>
where
    P: Fn(&Connection) -> bool,
{
    if std::fs::metadata(db_path).ok()?.len() == 0 {
        return None;
    }

    try_open_with_probe(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        begin_read_tx,
        probe,
    )
    .or_else(|| {
        try_open_with_probe(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            begin_read_tx,
            probe,
        )
    })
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
    db_mtime: Option<SystemTime>,
    db_size: u64,
    db_change_tokens: Option<([u8; 4], [u8; 4])>,
    wal: WalFingerprint,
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

    let mut hasher = Sha256::new();
    let mut frame_hdr = [0u8; WAL_FRAME_HEADER_BYTES];
    for i in 0..num_frames {
        let offset = WAL_HEADER_BYTES as u64 + i * frame_stride;
        wal_file.seek(SeekFrom::Start(offset)).ok()?;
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
        db_mtime: db_meta.modified().ok(),
        db_size,
        db_change_tokens,
        wal,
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

        // Publish txn #3 in -shm without modifying .db or -wal.
        write_shm_hdr(&new_hdr);
        let fp_post_publish = header_fingerprint(&db).expect("post-publish fp");
        assert_ne!(
            fp_pre_publish, fp_post_publish,
            "publishing WAL commit in -shm WalIndexHdr must invalidate fingerprint"
        );

        // Torn copy1 != copy2 in -shm must bypass caching (return None).
        let mut torn_hdr = new_hdr;
        torn_hdr[SHM_INDEX_HDR_BYTES] ^= 0xff;
        write_shm_hdr(&torn_hdr);
        assert!(
            header_fingerprint(&db).is_none(),
            "inconsistent WalIndexHdr pair must bypass cache"
        );

        write_shm_hdr(&new_hdr);
    }
}
