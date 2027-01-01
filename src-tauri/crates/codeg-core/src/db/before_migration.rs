//! The copy of the database made before a new version changes it.
//!
//! An older program refuses a database with migrations it doesn't know, so
//! going back to one takes the database it left. A server whose upgrade
//! fails gets this copy put back; everywhere else it lies beside the
//! database for whoever needs it.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use sea_orm::{ConnectionTrait, DatabaseConnection, DbBackend, Statement};
use sea_orm_migration::MigratorTrait;

use super::database_file_name;
use super::error::DbError;
use super::migration::Migrator;
use super::service::app_metadata_service::{get_value, get_value_conn, upsert_value};

/// There while migrations run on a database that existed before. Still there
/// at the next start, an attempt was cut short: the database is no longer as
/// the older version left it, and the copy made then is the one to keep.
const MIGRATING_KEY: &str = "migrating_to";

/// The version that last ran migrations on this database.
const MIGRATED_BY_KEY: &str = "migrated_by";

/// What a copy is called while it is written.
const PART: &str = ".part";

static ON_COPY: OnceLock<fn(&Path) -> io::Result<()>> = OnceLock::new();

/// Have `tell` told of every copy this process makes, once it is whole and
/// before anything changes: which one is its own, a file doesn't say. Nothing
/// changes if `tell` fails.
pub fn on_copy(tell: fn(&Path) -> io::Result<()>) {
    let _ = ON_COPY.set(tell);
}

/// The receipt lives in the database being migrated, not beside a possibly
/// replaced copy. A restart must find the exact bytes that passed quick_check.
#[derive(serde::Serialize, serde::Deserialize)]
struct Receipt {
    version: String,
    #[serde(default)]
    nonce: Option<String>,
    sha256: String,
}

const LAST_COPY_KEY: &str = "last_verified_migration_copy";

impl Receipt {
    fn path(&self, dir: &Path) -> io::Result<PathBuf> {
        let path = copy_path(dir, &self.version)?;
        let Some(nonce) = &self.nonce else { return Ok(path) };
        if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::Error::other("invalid backup suffix"));
        }
        Ok(with_suffix(&path, &format!(".{nonce}")))
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

/// The server can put back a copy only for the database that registered
/// it. Prefer an interrupted migration over an older completed upgrade.
pub const CURRENT_RECEIPT_SQL: &str =
    "SELECT value FROM app_metadata WHERE deleted_at IS NULL
     AND key IN ('migrating_to', 'last_verified_migration_copy')
     ORDER BY key = 'migrating_to' DESC LIMIT 1";

pub fn verify_registered_copy(path: &Path, record: &str) -> io::Result<()> {
    let receipt: Receipt = serde_json::from_str(record).map_err(io::Error::other)?;
    let parent = path.parent().ok_or_else(|| io::Error::other("backup has no directory"))?;
    if receipt.path(parent)? != path || snapshot_digest(path)? != receipt.sha256 {
        return Err(io::Error::other("backup does not match the active upgrade"));
    }
    Ok(())
}

fn copy_path(dir: &Path, version: &str) -> io::Result<PathBuf> {
    if version.is_empty() || version.len() > 128
        || !version.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-_".contains(&b))
        || version.ends_with('.') || version.ends_with(PART)
    {
        return Err(io::Error::other("invalid database backup version"));
    }
    Ok(dir.join(format!("{}{version}", copy_prefix())))
}

/// Also used by the server's upgrade trial. Never follow a replacement
/// symlink or accept an overlay that would change the database read by SQLite.
pub fn snapshot_digest(path: &Path) -> io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    if !std::fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::other("the backup is not a regular file"));
    }
    for suffix in ["-wal", "-journal", "-shm"] {
        let mut companion = path.as_os_str().to_owned();
        companion.push(suffix);
        match std::fs::symlink_metadata(companion) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
            Ok(meta) if meta.is_file() && meta.len() == 0 => {}
            Ok(_) => return Err(io::Error::other("unexpected SQLite sidecar beside the backup")),
        }
    }
    let mut file = std::fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0_u8; 128 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

async fn digest(path: &Path) -> io::Result<String> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || snapshot_digest(&path))
        .await.map_err(io::Error::other)?
}

fn paused(path: &Path, reason: impl std::fmt::Display) -> DbError {
    DbError::Io(io::Error::other(format!(
        "Database upgrade paused. Keep the database and its original backup.\n\
         Correct the problem and reopen Codeg to retry. No automatic desktop restore.\n\
         Backup: {}\nReason: {reason}", path.display()
    )))
}

/// Read the actual schema first. A missing or unreadable migration ledger
/// in a populated database must never look like the first start.
async fn counts(conn: &DatabaseConnection) -> Result<(usize, usize), DbError> {
    let row = conn.query_one_raw(Statement::from_string(
        DbBackend::Sqlite,
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='seaql_migrations'),
                EXISTS(SELECT 1 FROM sqlite_master WHERE type='table'
                       AND name NOT GLOB 'sqlite_*' AND name <> 'seaql_migrations')".to_owned(),
    )).await?.ok_or_else(|| DbError::Migration("cannot inspect database tables".into()))?;
    let ledger = row.try_get_by_index::<i64>(0)? != 0;
    let populated = row.try_get_by_index::<i64>(1)? != 0;
    if !ledger && !populated {
        return Ok((0, Migrator::migrations().len()));
    }
    if !ledger {
        return Err(DbError::Migration("missing migration ledger in an existing database".into()));
    }
    let applied = Migrator::get_applied_migrations_read_only(conn).await?.len();
    let pending = Migrator::get_pending_migrations_read_only(conn).await?.len();
    if populated && applied == 0 {
        return Err(DbError::Migration("empty migration ledger in an existing database".into()));
    }
    Ok((applied, pending))
}

/// Inspect a separate, read-only copy. New backups are checked before
/// publication. For legacy interruptions, the two databases must also
/// agree on the installation's original creation stamp.
async fn inspect_copy(
    path: &Path,
    expected: Option<usize>,
    original: Option<&str>,
) -> Result<(), DbError> {
    use sea_orm::sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use sea_orm::sqlx::ConnectOptions as _;

    let options = SqliteConnectOptions::new().filename(path).read_only(true)
        .disable_statement_logging();
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options)
        .await.map_err(io::Error::other)?;
    let check = sea_orm::SqlxSqliteConnector::from_sqlx_sqlite_pool(pool);
    let result = async {
        let row = check.query_one_raw(Statement::from_string(
            DbBackend::Sqlite, "PRAGMA quick_check(1)".to_owned(),
        )).await?.ok_or_else(|| DbError::Migration("empty backup".into()))?;
        if row.try_get_by_index::<String>(0)? != "ok" {
            return Err(DbError::Migration("SQLite backup integrity check failed".into()));
        }
        let (applied, pending) = counts(&check).await?;
        if applied == 0 || pending == 0 || expected.is_some_and(|n| n != applied) {
            return Err(DbError::Migration("wrong schema in migration backup".into()));
        }
        if let Some(stamp) = original {
            if get_value(&check, "db_initialized_at").await?.as_deref() != Some(stamp) {
                return Err(DbError::Migration("backup belongs to another database".into()));
            }
        }
        Ok(())
    }.await;
    check.close().await?;
    result
}

async fn resume(
    conn: &DatabaseConnection, dir: &Path, recorded: &str,
) -> Result<Receipt, DbError> {
    if let Ok(receipt) = serde_json::from_str::<Receipt>(recorded) {
        let path = receipt.path(dir).map_err(|e| paused(dir, e))?;
        if digest(&path).await.map_err(|e| paused(&path, e))? != receipt.sha256 {
            return Err(paused(&path, "the original backup was changed or replaced"));
        }
        return Ok(receipt);
    }

    // Older builds recorded only a version. Never trust such a filename by
    // itself, or let a new executable replace the original target version.
    let path = copy_path(dir, recorded).map_err(|e| paused(dir, e))?;
    let stamp = get_value(conn, "db_initialized_at").await.map_err(|e| paused(&path, e))?
        .filter(|s| !s.is_empty())
        .ok_or_else(|| paused(&path, "cannot identify the original database"))?;
    let sha256 = digest(&path).await.map_err(|e| paused(&path, e))?;
    inspect_copy(&path, None, Some(&stamp)).await.map_err(|e| paused(&path, e))?;
    let receipt = Receipt { version: recorded.to_owned(), nonce: None, sha256 };
    save_receipt(conn, &receipt).await.map_err(|e| paused(&path, e))?;
    Ok(receipt)
}

async fn save_receipt(conn: &DatabaseConnection, receipt: &Receipt) -> Result<(), DbError> {
    let record = serde_json::to_string(receipt).map_err(io::Error::other)?;
    upsert_value(conn, MIGRATING_KEY, &record).await?;
    if get_value(conn, MIGRATING_KEY).await?.as_deref() != Some(record.as_str()) {
        return Err(DbError::Migration("could not confirm migration receipt".into()));
    }
    Ok(())
}

async fn prepare(
    conn: &DatabaseConnection, dir: &Path, version: &str, applied: usize,
) -> Result<Receipt, DbError> {
    let base = copy_path(dir, version).map_err(|e| paused(dir, e))?;
    let mut receipt = Receipt { version: version.to_owned(), nonce: None, sha256: String::new() };
    // A power loss may leave a whole copy or a part without a receipt.
    // Neither can be assumed to be ours. Leave it and pick a fresh name.
    for candidate in [base.clone(), with_suffix(&base, PART)].into_iter().flat_map(|name| {
        ["", "-wal", "-journal", "-shm"].map(|suffix| with_suffix(&name, suffix))
    }) {
        match std::fs::symlink_metadata(&candidate) {
            Ok(meta) if meta.is_dir() => return Err(paused(&candidate, "a directory occupies the backup path")),
            Ok(_) => receipt.nonce = Some(uuid::Uuid::new_v4().simple().to_string()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(paused(&candidate, e)),
        }
    }
    let path = receipt.path(dir).map_err(|e| paused(dir, e))?;
    let part = with_suffix(&path, PART);
    let initial = get_value(conn, "db_initialized_at").await.map_err(|e| paused(&path, e))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    drop(options.open(&part).map_err(|e| paused(&part, e))?);
    let written = async {
        write_copy(conn, dir, &part).await?;
        inspect_copy(&part, Some(applied), initial.as_deref()).await?;
        receipt.sha256 = digest(&part).await?;
        // Publish without clobbering a file that appeared during the copy.
        if let Err(error) = std::fs::hard_link(&part, &path) {
            if error.kind() == io::ErrorKind::AlreadyExists {
                return Err(DbError::Io(error));
            }
            // Some external volumes do not support links. Publish into a
            // newly reserved file only, and verify the copy before use.
            let src = part.clone();
            let dest = path.clone();
            tokio::task::spawn_blocking(move || -> io::Result<()> {
                let mut source = std::fs::File::open(src)?;
                let mut out = options.open(&dest)?;
                let copied = std::io::copy(&mut source, &mut out)
                    .and_then(|_| out.set_permissions(source.metadata()?.permissions()))
                    .and_then(|_| out.sync_all());
                if copied.is_err() {
                    // The create_new above acquired this name. Do not leave
                    // an ever-growing set of short copies on a full volume.
                    drop(out);
                    let _ = std::fs::remove_file(&dest);
                }
                copied
            }).await.map_err(io::Error::other)??;
            if digest(&path).await? != receipt.sha256 {
                return Err(DbError::Io(io::Error::other("incomplete backup publication")));
            }
        }
        Ok::<_, DbError>(receipt)
    }.await;
    let _ = std::fs::remove_file(&part);
    let receipt = written.map_err(|e| paused(&path, e))?;
    let noted = async {
        codeg_extension::atomic::sync_dir(dir)?;
        if let Some(tell) = ON_COPY.get() {
            tell(&path)?;
        }
        save_receipt(conn, &receipt).await?;
        Ok::<_, DbError>(())
    }.await;
    if let Err(e) = noted {
        // No migration has run. Only retire the file we just produced,
        // and only if the marker definitely did not make it to disk.
        if matches!(get_value(conn, MIGRATING_KEY).await, Ok(None)) {
            retire(dir, &receipt).await;
        }
        return Err(paused(&path, e));
    }
    tracing::info!(target: "codeg_lib::db", "[db] verified migration backup {}", path.display());
    Ok(receipt)
}

// Exactly the previously published copy, never a directory scan or glob.
// An unrecognized, edited or replaced file is not ours to clean up.
async fn retire(dir: &Path, receipt: &Receipt) {
    let Ok(path) = receipt.path(dir) else { return };
    if digest(&path).await.is_ok_and(|bytes| bytes == receipt.sha256) {
        if let Err(error) = std::fs::remove_file(&path) {
            tracing::warn!(target: "codeg_lib::db", %error, "[db] kept previous backup {}", path.display());
        }
    }
}

/// Run only after establishing whether there is a previous database.
/// The migration lock spans preparation, any resumed work and finalization.
pub(super) async fn migrate(
    conn: &DatabaseConnection,
    data_dir: &Path,
    version: &str,
) -> Result<(), DbError> {
    let (applied, pending) = counts(conn).await.map_err(|error| {
        paused(&data_dir.join(database_file_name()), error)
    })?;
    let interrupted = if applied > 0 {
        get_value(conn, MIGRATING_KEY).await
            .map_err(|e| paused(&data_dir.join(database_file_name()), e))?
    } else {
        None
    };
    if pending == 0 && interrupted.is_none() {
        return Ok(());
    }
    let previous = if applied > 0 {
        get_value(conn, LAST_COPY_KEY).await
            .map_err(|e| paused(&data_dir.join(database_file_name()), e))?
            .and_then(|text| serde_json::from_str::<Receipt>(&text).ok())
    } else {
        None
    };
    let receipt = match interrupted {
        Some(recorded) => Some(resume(conn, data_dir, &recorded).await?),
        None if applied > 0 => Some(prepare(conn, data_dir, version, applied).await?),
        None => None,
    };
    if pending > 0 {
        Migrator::up(conn, None)
            .await
            .map_err(|e| DbError::Migration(e.to_string()))?;
    }

    // A process can die after the last migration was registered. Finish
    // the bookkeeping even when there is no pending migration on restart.
    let txn = super::begin_write(conn).await?;
    upsert_value(&txn, MIGRATED_BY_KEY, version).await?;
    if let Some(receipt) = &receipt {
        let record = serde_json::to_string(receipt).map_err(io::Error::other)?;
        upsert_value(&txn, LAST_COPY_KEY, &record).await?;
        if get_value_conn(&txn, LAST_COPY_KEY).await?.as_deref() != Some(record.as_str()) {
            return Err(paused(&receipt.path(data_dir)?, "could not register the verified backup"));
        }
        txn.execute_raw(Statement::from_sql_and_values(
            DbBackend::Sqlite, "DELETE FROM app_metadata WHERE key = ?", [MIGRATING_KEY.into()],
        )).await?;
    }
    txn.commit().await?;
    if let (Some(old), Some(current)) = (previous, &receipt) {
        if old.version != current.version || old.nonce != current.nonce {
            retire(data_dir, &old).await;
        }
    }
    if pending > 0 {
        if let Err(e) = give_back_free_pages(conn).await {
            tracing::warn!(
                target: "codeg_lib::db",
                "[db] the space the migrations freed stays in the database file: {e}"
            );
        }
    }
    Ok(())
}

/// Rewrite the database without its free pages when they are most of it, as
/// after a migration that dropped a large table: SQLite reuses them but never
/// gives them back to the disk by itself.
async fn give_back_free_pages(conn: &DatabaseConnection) -> Result<(), DbError> {
    let row = conn
        .query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT page_count AS pages, freelist_count AS free \
             FROM pragma_page_count, pragma_freelist_count"
                .to_owned(),
        ))
        .await?;
    let Some(row) = row else { return Ok(()) };
    let (pages, free): (i64, i64) = (row.try_get("", "pages")?, row.try_get("", "free")?);
    if free * 2 > pages {
        conn.execute_unprepared("VACUUM").await?;
        conn.execute_unprepared("PRAGMA wal_checkpoint(TRUNCATE)").await?;
    }
    Ok(())
}

/// Whether `version` ran migrations on this database, so that the program
/// before it can no longer open it.
#[codeg_macros::boxed_async]
pub async fn changed_by(conn: &DatabaseConnection, version: &str) -> Result<bool, DbError> {
    let migrated_by = get_value(conn, MIGRATED_BY_KEY).await?;
    Ok(migrated_by.as_deref() == Some(version))
}

fn copy_prefix() -> String {
    format!("{}.before-", database_file_name())
}

async fn write_copy(
    conn: &DatabaseConnection,
    data_dir: &Path,
    part: &Path,
) -> Result<(), DbError> {
    // One consistent snapshot, whatever is still in the write-ahead log.
    let quoted = part.to_str()
        .ok_or_else(|| io::Error::other("backup path is not valid UTF-8"))?
        .replace('\'', "''");
    conn.execute_unprepared(&format!("VACUUM INTO '{quoted}'"))
        .await?;
    let live = std::fs::metadata(data_dir.join(database_file_name()))?;
    std::fs::set_permissions(part, live.permissions())?;
    // Windows flushes only a file open for writing.
    std::fs::OpenOptions::new()
        .write(true)
        .open(part)?
        .sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::init_database_with;
    use sea_orm::{ConnectOptions, Database};

    /// A database file as it is, over one connection, as migrations need it.
    async fn open(path: &Path) -> DatabaseConnection {
        let path = path.to_string_lossy();
        let url = format!("sqlite:{}?mode=rwc", urlencoding::encode(&path));
        let mut options = ConnectOptions::new(url);
        options.max_connections(1);
        Database::connect(options).await.expect("open")
    }

    fn all_but_the_last() -> usize {
        <Migrator as MigratorTrait>::migrations().len() - 1
    }

    /// The database an older version left in `dir`: the newest migration is
    /// not in it yet.
    async fn older_database(dir: &Path) -> DatabaseConnection {
        let conn = open(&dir.join(database_file_name())).await;
        Migrator::up(&conn, Some(all_but_the_last() as u32))
            .await
            .expect("the older version's migrations");
        conn
    }

    async fn start(dir: &Path, version: &str) -> DatabaseConnection {
        init_database_with(dir, version, |_| Ok(()))
            .await
            .expect("start")
            .conn
    }

    fn copy_of(dir: &Path, version: &str) -> PathBuf {
        dir.join(format!("{}{version}", copy_prefix()))
    }

    /// The finished ones.
    fn whole_copies(dir: &Path) -> Vec<PathBuf> {
        let mut found: Vec<_> = std::fs::read_dir(dir).unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with(&copy_prefix()))
            .collect();
        found.retain(|path| !path.to_string_lossy().ends_with(PART));
        found
    }

    static TOLD: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

    /// What every test here is told through; it can't take in one of these.
    const REFUSED: &str = "3.0.0";

    fn tell(copy: &Path) -> io::Result<()> {
        if copy.to_string_lossy().ends_with(REFUSED) {
            return Err(io::Error::other("no space left"));
        }
        TOLD.lock().expect("told").push(copy.to_path_buf());
        Ok(())
    }

    #[tokio::test]
    async fn a_database_is_copied_before_a_new_version_changes_it() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();
        let older = older_database(dir).await;
        upsert_value(&older, "kept", "yes").await.expect("seed");
        // Only the previously registered copy belongs to the application.
        std::fs::write(copy_of(dir, "1.0.0"), "old").expect("older copy");
        std::fs::write(copy_of(dir, "1.0.0.part"), "old").expect("unfinished copy");

        let old_receipt = Receipt {
            version: "1.0.0".into(),
            nonce: None,
            sha256: digest(&copy_of(dir, "1.0.0")).await.unwrap(),
        };
        upsert_value(&older, LAST_COPY_KEY, &serde_json::to_string(&old_receipt).unwrap())
            .await.unwrap();
        older.close().await.expect("close");
        let user_copy = copy_of(dir, "user-notes");
        std::fs::write(&user_copy, "keep").unwrap();
        on_copy(tell);
        let db = start(dir, "2.0.0").await;

        let copy = copy_of(dir, "2.0.0");
        assert!(!copy_of(dir, "1.0.0").exists());
        assert!(copy_of(dir, "1.0.0.part").is_file());
        assert_eq!(std::fs::read_to_string(&user_copy).unwrap(), "keep");
        assert!(TOLD.lock().expect("told").contains(&copy));
        let copied = open(&copy).await;
        let applied = Migrator::get_applied_migrations_read_only(&copied)
            .await
            .expect("the copy's migrations");
        assert_eq!(applied.len(), all_but_the_last());
        let kept = get_value(&copied, "kept").await.expect("read");
        assert_eq!(kept.as_deref(), Some("yes"));
        let cut_short = get_value(&copied, MIGRATING_KEY).await.expect("read");
        assert_eq!(cut_short, None);

        assert!(changed_by(&db, "2.0.0").await.expect("read"));
        let cut_short = get_value(&db, MIGRATING_KEY).await.expect("read");
        assert_eq!(cut_short, None);
    }

    #[tokio::test]
    async fn nothing_changes_when_the_copy_can_not_be_noted() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();
        older_database(dir).await.close().await.expect("close");

        on_copy(tell);
        let started = init_database_with(dir, REFUSED, |_| Ok(())).await;

        assert!(matches!(started, Err(DbError::Io(_))));
        let left = open(&dir.join(database_file_name())).await;
        let applied = Migrator::get_applied_migrations_read_only(&left)
            .await
            .expect("its migrations");
        assert_eq!(applied.len(), all_but_the_last());
    }

    #[tokio::test]
    async fn nothing_is_copied_when_nothing_older_changes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();

        let created = start(dir, "2.0.0").await;
        assert!(whole_copies(dir).is_empty(), "there was nothing to copy");
        assert!(changed_by(&created, "2.0.0").await.expect("read"));
        created.close().await.expect("close");

        let next = start(dir, "2.0.1").await;
        assert!(whole_copies(dir).is_empty(), "no migration was pending");
        assert!(!changed_by(&next, "2.0.1").await.expect("read"));
    }

    #[tokio::test]
    async fn a_database_mostly_free_after_its_migrations_shrinks() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();
        let older = older_database(dir).await;
        // Several times what the schema itself takes, then dropped.
        older
            .execute_unprepared(
                "CREATE TABLE bulk (data blob); \
                 INSERT INTO bulk VALUES (zeroblob(16777216)); \
                 DROP TABLE bulk;",
            )
            .await
            .expect("free pages");
        older.close().await.expect("close");
        let file = dir.join(database_file_name());
        let size = || std::fs::metadata(&file).expect("the database").len();
        assert!(size() > 16 << 20);

        start(dir, "2.0.0").await.close().await.expect("close");

        assert!(size() < 8 << 20, "{} bytes", size());
    }

    async fn interrupted(dir: &Path, version: &str) -> DatabaseConnection {
        let conn = older_database(dir).await;
        upsert_value(&conn, "user-data", "before").await.unwrap();
        prepare(&conn, dir, version, all_but_the_last()).await.unwrap();
        upsert_value(&conn, "user-data", "progress").await.unwrap();
        conn
    }

    async fn startup_error(dir: &Path, version: &str) -> String {
        match init_database_with(dir, version, |_| Ok(())).await {
            Ok(_) => panic!("the migration should have stopped"),
            Err(error) => error.to_string(),
        }
    }

    #[tokio::test]
    async fn a_failed_backup_stops_before_schema_changes_and_retries_on_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let old = older_database(dir).await;
        upsert_value(&old, "keep", "yes").await.unwrap();
        old.close().await.unwrap();
        let obstacle = copy_of(dir, "2.0.0.part");
        std::fs::create_dir(&obstacle).unwrap();

        let reason = startup_error(dir, "2.0.0").await;
        assert!(reason.contains("reopen Codeg"));
        assert!(reason.contains(&obstacle.display().to_string()));
        let left = open(&dir.join(database_file_name())).await;
        assert_eq!(counts(&left).await.unwrap(), (all_but_the_last(), 1));
        assert!(get_value(&left, MIGRATING_KEY).await.unwrap().is_none());
        assert_eq!(get_value(&left, "keep").await.unwrap().as_deref(), Some("yes"));
        left.close().await.unwrap();

        std::fs::remove_dir(&obstacle).unwrap();
        let db = start(dir, "2.0.0").await;
        assert_eq!(counts(&db).await.unwrap().1, 0);
        assert_eq!(get_value(&db, "keep").await.unwrap().as_deref(), Some("yes"));
        assert!(copy_of(dir, "2.0.0").is_file());
    }

    #[tokio::test]
    async fn an_interrupted_upgrade_needs_the_same_valid_copy_and_never_restores_it() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        interrupted(dir, "2.0.0").await.close().await.unwrap();
        let copy = copy_of(dir, "2.0.0");
        let saved = dir.join("safe");
        std::fs::rename(&copy, &saved).unwrap();
        assert!(startup_error(dir, "2.0.1").await.contains("before-2.0.0"));
        std::fs::write(&copy, b"not a database").unwrap();
        assert!(startup_error(dir, "2.0.1").await.contains("replaced"));
        assert_eq!(std::fs::read(&copy).unwrap(), b"not a database");
        std::fs::remove_file(&copy).unwrap();

        // A valid database of exactly the same schema is still the wrong one.
        let other = tempfile::tempdir().unwrap();
        let db = older_database(other.path()).await;
        upsert_value(&db, "user-data", "somebody else").await.unwrap();
        db.close().await.unwrap();
        std::fs::copy(other.path().join(database_file_name()), &copy).unwrap();
        assert!(startup_error(dir, "2.0.1").await.contains("replaced"));
        let left = open(&dir.join(database_file_name())).await;
        assert_eq!(counts(&left).await.unwrap().1, 1);
        assert_eq!(get_value(&left, "user-data").await.unwrap().as_deref(), Some("progress"));
        left.close().await.unwrap();

        std::fs::remove_file(&copy).unwrap();
        std::fs::rename(&saved, &copy).unwrap();
        let db = start(dir, "2.0.1").await;
        assert!(get_value(&db, MIGRATING_KEY).await.unwrap().is_none());
        assert!(changed_by(&db, "2.0.1").await.unwrap());
        assert_eq!(get_value(&db, "user-data").await.unwrap().as_deref(), Some("progress"));
        assert!(!copy_of(dir, "2.0.1").exists());
        let original = open(&copy).await;
        assert_eq!(get_value(&original, "user-data").await.unwrap().as_deref(), Some("before"));
    }

    #[tokio::test]
    async fn a_crash_after_the_last_schema_change_finishes_the_marker_only() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let conn = interrupted(dir, "2.0.0").await;
        Migrator::up(&conn, None).await.unwrap();
        conn.close().await.unwrap();
        let db = start(dir, "2.0.1").await;
        assert_eq!(get_value(&db, MIGRATING_KEY).await.unwrap(), None);
        assert!(changed_by(&db, "2.0.1").await.unwrap());
        assert_eq!(get_value(&db, "user-data").await.unwrap().as_deref(), Some("progress"));
        assert!(!copy_of(dir, "2.0.1").exists());
        assert_eq!(counts(&db).await.unwrap().1, 0);
    }

    #[tokio::test]
    async fn an_unclaimed_part_or_final_file_survives_a_fresh_retry() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        older_database(dir).await.close().await.unwrap();
        let orphan = copy_of(dir, "2.0.0");
        let part = copy_of(dir, "2.0.0.part");
        std::fs::write(&orphan, b"unclaimed").unwrap();
        std::fs::write(&part, b"stopped").unwrap();
        let db = start(dir, "2.0.0").await;
        let raw = get_value(&db, LAST_COPY_KEY).await.unwrap().unwrap();
        let receipt: Receipt = serde_json::from_str(&raw).unwrap();
        assert_eq!(receipt.version, "2.0.0");
        let actual = receipt.path(dir).unwrap();
        assert_ne!(actual, orphan);
        verify_registered_copy(&actual, &raw).unwrap();
        assert_eq!(std::fs::read(orphan).unwrap(), b"unclaimed");
        assert_eq!(std::fs::read(part).unwrap(), b"stopped");
    }

    #[tokio::test]
    async fn a_legacy_interruption_requires_the_original_installation_and_schema() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let conn = older_database(dir).await;
        upsert_value(&conn, "db_initialized_at", "this-install").await.unwrap();
        let original = copy_of(dir, "2.0.0");
        write_copy(&conn, dir, &original).await.unwrap();
        upsert_value(&conn, MIGRATING_KEY, "2.0.0").await.unwrap();
        upsert_value(&conn, "db_initialized_at", "another-install").await.unwrap();
        conn.close().await.unwrap();
        assert!(startup_error(dir, "2.0.1").await.contains("another database"));
        let conn = open(&dir.join(database_file_name())).await;
        upsert_value(&conn, "db_initialized_at", "this-install").await.unwrap();
        conn.close().await.unwrap();
        let db = start(dir, "2.0.1").await;
        let receipt = get_value(&db, LAST_COPY_KEY).await.unwrap().unwrap();
        verify_registered_copy(&original, &receipt).unwrap();
        assert!(get_value(&db, MIGRATING_KEY).await.unwrap().is_none());
    }

    /// The 0.60.0-3 database already contains the two usage migrations,
    /// interleaved with later upstream changes in the merged registry.
    struct Personal060;

    #[async_trait::async_trait]
    impl MigratorTrait for Personal060 {
        fn migrations() -> Vec<Box<dyn sea_orm_migration::MigrationTrait>> {
            Migrator::migrations().into_iter().filter(|migration| {
                migration.name() <= "m20261221_000001_native_push" || matches!(
                    migration.name(),
                    "m20261227_000001_token_usage_checkpoint"
                    | "m20261228_000001_token_usage_checkpoint_block"
                )
            }).collect()
        }
    }

    #[tokio::test]
    async fn a_personal_database_and_its_checkpoint_survive_the_real_startup_path() {
        check_personal_upgrade(false).await;
    }

    #[tokio::test]
    async fn a_personal_database_previously_upgraded_to_061_keeps_its_data() {
        check_personal_upgrade(true).await;
    }

    // Both paths start with a real file and the personal 0.60 migration order.
    // On the stepped path apply exactly the ten missing 0.61 migrations.
    async fn check_personal_upgrade(via_061: bool) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let conn = open(&dir.join(database_file_name())).await;
        Personal060::up(&conn, None).await.unwrap();
        upsert_value(&conn, "db_initialized_at", "personal-install").await.unwrap();
        conn.execute_unprepared(
            "INSERT INTO token_usage_checkpoint VALUES (41, 2, x'0102');
             INSERT INTO token_usage_checkpoint_block VALUES (41, 'watch', x'0304')",
        ).await.unwrap();
        assert_eq!(counts(&conn).await.unwrap().0, 77);
        if via_061 {
            Migrator::up(&conn, Some(10)).await.unwrap();
            assert_eq!(counts(&conn).await.unwrap().0, 87);
            upsert_value(&conn, MIGRATED_BY_KEY, "0.61.0-1").await.unwrap();
        }
        conn.execute_unprepared(
            "INSERT INTO custom_agent
             (registry_id, name, description, version, distribution_kind, spec_json,
              skills_shared_store, source, supports_mcp, created_at, updated_at)
             VALUES ('test-agent', 'Example', '', '1.0.0', 'npx', '{}',
                     0, 'registry', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        ).await.unwrap();
        conn.close().await.unwrap();

        let db = start(dir, "0.62.0-1").await;
        let receipt = get_value(&db, LAST_COPY_KEY).await.unwrap().unwrap();
        let path = copy_of(dir, "0.62.0-1");
        verify_registered_copy(&path, &receipt).unwrap();
        let auto = db.query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT client_capabilities IS NULL FROM custom_agent
             WHERE registry_id='test-agent' AND supports_mcp=1".to_owned(),
        )).await.unwrap().expect("existing agent with automatic capabilities");
        assert_eq!(auto.try_get_by_index::<i64>(0).unwrap(), 1);
        let keep_all_col = db.query_one_raw(Statement::from_string(
            DbBackend::Sqlite,
            "SELECT COUNT(*) FROM pragma_table_info('conversation_source')
             WHERE name='next_keep_all'".to_owned(),
        )).await.unwrap().expect("conversation_source next_keep_all column check");
        assert_eq!(keep_all_col.try_get_by_index::<i64>(0).unwrap(), 1);
        assert_eq!(counts(&db).await.unwrap().1, 0);
        db.close().await.unwrap();
        let db = start(dir, "0.62.0-1").await;
        assert_eq!(get_value(&db, LAST_COPY_KEY).await.unwrap().as_deref(), Some(receipt.as_str()));
        verify_registered_copy(&path, &receipt).unwrap();

        // Restore to another directory, never open the backup for writing.
        let restore = tempfile::tempdir().unwrap();
        let restored = restore.path().join(database_file_name());
        std::fs::copy(&path, &restored).unwrap();
        let copy = open(&restored).await;
        assert_eq!(counts(&copy).await.unwrap().0, if via_061 { 87 } else { 77 });
        assert!(get_value(&copy, MIGRATING_KEY).await.unwrap().is_none());
        for source in [&db, &copy] {
            let watch = source.query_one_raw(Statement::from_string(
                DbBackend::Sqlite,
                "SELECT hex(data) FROM token_usage_checkpoint_block WHERE conversation_id=41 AND block_key='watch'".to_owned(),
            )).await.unwrap().unwrap();
            assert_eq!(watch.try_get_by_index::<String>(0).unwrap(), "0304");
            assert_eq!(get_value(source, "db_initialized_at").await.unwrap().as_deref(), Some("personal-install"));
        }
    }

    #[tokio::test]
    async fn missing_or_unreadable_ledger_in_a_populated_database_is_not_a_fresh_start() {
        for statement in [
            "DROP TABLE seaql_migrations",
            "ALTER TABLE seaql_migrations RENAME COLUMN version TO unrecognized",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            let old = older_database(dir).await;
            upsert_value(&old, "keep", "yes").await.unwrap();
            old.execute_unprepared(statement).await.unwrap();
            old.close().await.unwrap();
            assert!(startup_error(dir, "2.0.0").await.contains("upgrade paused"));
            let left = open(&dir.join(database_file_name())).await;
            assert_eq!(get_value(&left, "keep").await.unwrap().as_deref(), Some("yes"));
            assert!(!copy_of(dir, "2.0.0").exists());
        }
    }
}
