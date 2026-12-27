//! Turn-level Git file checkpoints for **exclusive linked Git worktrees**.
//!
//! Design invariants:
//! 1. **SSD & Main-Workspace Protection**: Active ONLY when `folder_path` is a
//!    linked Git worktree (`git_repo::main_worktree_root(path).is_some()`).
//!    Main repositories, non-git folders, submodules, and worktrees currently
//!    shared with another live session perform zero background index/object writes.
//! 2. **Stat-Cached Persistent Capture Index**: Each conversation reuses a
//!    dedicated temporary index file inside the worktree's private `<git_dir>`
//!    (`codeg-checkpoint-index-<conversation_id>`) via `GIT_INDEX_FILE` +
//!    `-c core.splitIndex=false`, seeded on first capture by copying `<git_dir>/index`
//!    (preserving `mtime`). Unchanged files hit Git's stat cache without
//!    rehashing blobs on subsequent turns, while the user's real `<git_dir>/index`
//!    is never mutated during capture.
//! 3. **GC-Safe Private Refs & Recoverable Restore**: Every checkpoint pins its
//!    tree via a commit under `refs/codeg/checkpoints/<conversation_id>/<id>`
//!    (outside `refs/heads/*` and `refs/tags/*`). Before restoring files for a
//!    `< 1 / 2 >` branching edit, the current worktree state is saved to
//!    `refs/codeg/checkpoints/<conversation_id>/safety-latest`; only tracked and
//!    checkpointed non-ignored files are restored/removed so `.gitignore`d caches
//!    (`node_modules/`, `target/`, `.next/`) remain untouched.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
};

use chrono::{DateTime, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{
    app_error::AppCommandError,
    commands::folders::git_command_error,
    db::service::{conversation_branch_service, conversation_checkpoint_service},
    git_repo::{self, ScratchIndex},
};

/// Skip untracked files larger than 10 MiB so accidental build dumps or binary
/// artifacts never bloat `.git/objects`.
pub const MAX_UNTRACKED_CHECKPOINT_FILE_BYTES: u64 = 10 * 1024 * 1024;

const PATHSPEC_BATCH_SIZE: usize = 200;
const PREVIEW_SAMPLE_PATHS_LIMIT: usize = 8;
pub const SAFETY_REF_SLUG: &str = "safety-latest";
pub const SAFETY_INDEX_REF_SLUG: &str = "safety-index-latest";
const STALE_PREVIEW: &str = "checkpoint_preview_stale";
const ROLLBACK_FAILED: &str = "checkpoint_rollback_failed";

pub fn is_stale_preview(error: &AppCommandError) -> bool {
    error.message == STALE_PREVIEW
}

pub fn is_rollback_failure(error: &AppCommandError) -> bool {
    error.message == ROLLBACK_FAILED
}

fn stale_preview() -> AppCommandError {
    AppCommandError::external_command(STALE_PREVIEW, "Worktree or checkpoint changed after preview")
}

/// Git may reuse a private directory name after deleting and recreating a
/// linked worktree. A marker inside that directory distinguishes generations.
/// Only capture is allowed to create it, once, under the checkpoint mutex.
fn worktree_id(git_dir: &Path, create: bool) -> Result<String, AppCommandError> {
    let dir = fs::canonicalize(git_dir).map_err(AppCommandError::io)?;
    let path = dir.join("codeg-checkpoint-owner");
    if create && !path.try_exists().map_err(AppCommandError::io)? {
        use std::io::Write;
        match fs::File::create_new(&path) {
            Ok(mut file) => {
                file.write_all(uuid::Uuid::new_v4().as_bytes())
                    .map_err(AppCommandError::io)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(AppCommandError::io(e)),
        }
    }
    let marker = fs::read(path).map_err(AppCommandError::io)?;
    if marker.len() != 16 {
        return Err(stale_preview());
    }
    let mut hash = Sha256::new();
    hash.update(dir.as_os_str().as_encoded_bytes());
    hash.update(marker);
    Ok(format!("{:x}", hash.finalize()))
}

static WORKTREE_CHECKPOINT_LOCKS: LazyLock<
    Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn per_worktree_checkpoint_mutex(git_dir_path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = fs::canonicalize(git_dir_path).unwrap_or_else(|_| git_dir_path.to_path_buf());
    let mut map = WORKTREE_CHECKPOINT_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// Fast zero-subprocess check: `true` iff `path` is a linked `git worktree`
/// (`git worktree add`), never the main repository root.
pub fn is_linked_worktree_dir(path: &Path) -> bool {
    git_repo::main_worktree_root(path).is_some()
}

pub fn capture_index_path(git_dir: &Path, conversation_id: i32) -> PathBuf {
    git_dir.join(format!("codeg-checkpoint-index-{conversation_id}"))
}

pub fn checkpoint_ref_name(conversation_id: i32, slug: &str) -> String {
    format!("refs/codeg/checkpoints/{conversation_id}/{slug}")
}

pub fn checkpoint_ref_prefix(conversation_id: i32) -> String {
    format!("refs/codeg/checkpoints/{conversation_id}/")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCheckpointRestorePreview {
    pub eligible: bool,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_created_at: Option<DateTime<Utc>>,
    pub changed_files_count: usize,
    pub restored_or_modified_count: usize,
    pub removed_files_count: usize,
    #[serde(default)]
    pub sample_changed_paths: Vec<String>,
    pub has_external_changes_since_last_turn: bool,
}

impl WorktreeCheckpointRestorePreview {
    pub fn ineligible(reason: &str) -> Self {
        Self {
            eligible: false,
            available: false,
            reason: Some(reason.to_string()),
            user_index: None,
            checkpoint_id: None,
            preview_token: None,
            checkpoint_created_at: None,
            changed_files_count: 0,
            restored_or_modified_count: 0,
            removed_files_count: 0,
            sample_changed_paths: Vec::new(),
            has_external_changes_since_last_turn: false,
        }
    }

    pub fn unavailable(reason: &str, user_index: Option<usize>) -> Self {
        Self {
            eligible: true,
            available: false,
            reason: Some(reason.to_string()),
            user_index,
            checkpoint_id: None,
            preview_token: None,
            checkpoint_created_at: None,
            changed_files_count: 0,
            restored_or_modified_count: 0,
            removed_files_count: 0,
            sample_changed_paths: Vec::new(),
            has_external_changes_since_last_turn: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PreparedCheckpointRestore {
    pub conversation_id: i32,
    pub expected_preview_token: Option<String>,
    worktree_id: String,
    pub user_index: usize,
    pub checkpoint_id: String,
    pub target_tree_oid: String,
    pub target_commit_oid: String,
    pub worktree_root: String,
    pub git_dir_path: PathBuf,
}

type IndexEntries = HashMap<String, (String, String)>;
/// Handle returned by [`apply_checkpoint_restore_to_worktree`]. Keeps every
/// detail required to either record the new branch baseline once the ACP
/// session transition succeeds, or roll the worktree and touched real-index
/// entries cleanly back if the session transition fails.
#[derive(Debug, Clone)]
pub struct AppliedCheckpointRestore {
    pub prepared: PreparedCheckpointRestore,
    pub modified_disk: bool,
    pub pre_restore_capture_tree_oid: String,
    pub safety_tree_oid: String,
    pub touched_paths: Vec<String>,
    saved_real_index_entries: IndexEntries,
    applied_real_index_entries: IndexEntries,
}

async fn run_git_raw(path: &str, args: &[&str]) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
}

async fn run_git_with_stdin(
    path: &str,
    index: Option<&Path>,
    args: &[&str],
    stdin_bytes: &[u8],
) -> Result<std::process::Output, AppCommandError> {
    let mut cmd = crate::process::tokio_command("git");
    if let Some(idx) = index {
        cmd.args(["-c", "core.splitIndex=false"]);
        cmd.env("GIT_INDEX_FILE", idx);
    }
    cmd.args(args)
        .current_dir(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(AppCommandError::io)?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_bytes)
            .await
            .map_err(AppCommandError::io)?;
        drop(stdin);
    }
    child.wait_with_output().await.map_err(AppCommandError::io)
}

async fn run_git_trimmed_ok(path: &str, args: &[&str]) -> Option<String> {
    let out = run_git_raw(path, args).await.ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    (!s.is_empty()).then_some(s)
}

async fn resolve_worktree_toplevel(wt_path: &str) -> Result<String, AppCommandError> {
    let out = run_git_raw(
        wt_path,
        &["-c", "core.quotePath=false", "rev-parse", "--show-toplevel"],
    )
    .await?;
    if !out.status.success() {
        return Err(git_command_error("rev-parse --show-toplevel", &out.stderr));
    }
    let root = String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if root.is_empty() {
        return Err(AppCommandError::external_command(
            "git rev-parse --show-toplevel returned empty path",
            wt_path.to_string(),
        ));
    }
    Ok(root)
}

fn copy_index_preserving_mtime(src: &Path, dst: &Path) -> std::io::Result<()> {
    let mut source = fs::File::open(src)?;
    let metadata = source.metadata()?;
    let mut destination = fs::File::create(dst)?;
    std::io::copy(&mut source, &mut destination)?;
    destination.set_permissions(metadata.permissions())?;
    let _ = destination.set_modified(metadata.modified()?);
    Ok(())
}

fn remove_index_and_lock(index_path: &Path) {
    let _ = fs::remove_file(index_path);
    let mut lock = index_path.as_os_str().to_os_string();
    lock.push(".lock");
    let _ = fs::remove_file(&lock);
    let mut head_sidecar = index_path.as_os_str().to_os_string();
    head_sidecar.push(".head");
    let _ = fs::remove_file(&head_sidecar);
}

fn is_safe_worktree_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.starts_with('\\') || rel.contains('\0') {
        return false;
    }
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => {
                if seg == ".git" {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn is_excluded_heavy_untracked_dir(rel: &str) -> bool {
    Path::new(rel).components().any(|comp| {
        matches!(
            comp,
            Component::Normal(seg) if seg == ".git" || seg == "node_modules" || seg == "target"
        )
    })
}

fn has_intermediate_symlink_ancestor(wt_root: &Path, rel: &str) -> bool {
    let mut cursor = wt_root.to_path_buf();
    let mut comps = Path::new(rel).components().peekable();
    while let Some(comp) = comps.next() {
        if comps.peek().is_none() {
            break;
        }
        let Component::Normal(seg) = comp else {
            return true;
        };
        cursor.push(seg);
        if fs::symlink_metadata(&cursor).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return true;
        }
    }
    false
}

fn top_literal_pathspec(repo_rel: &str) -> String {
    format!(":(top,literal){repo_rel}")
}

async fn seed_index_clean_from_head(
    wt_root: &str,
    index_path: &Path,
    head_oid: Option<&str>,
) -> Result<(), AppCommandError> {
    remove_index_and_lock(index_path);
    if let Some(head) = head_oid {
        let out = git_repo::run_git_with_index(wt_root, index_path, &["read-tree", head]).await?;
        if !out.status.success() {
            return Err(git_command_error("read-tree", &out.stderr));
        }
    } else {
        let out =
            git_repo::run_git_with_index(wt_root, index_path, &["read-tree", "--empty"]).await?;
        if !out.status.success() {
            return Err(git_command_error("read-tree --empty", &out.stderr));
        }
    }
    Ok(())
}

/// Compare against HEAD without hashing any worktree files. This also covers
/// branch changes and a tracked file reappearing after a previous deletion.
async fn index_delta(
    wt_root: &str,
    index: Option<&Path>,
) -> Result<(HashSet<String>, HashSet<String>), AppCommandError> {
    let args = [
        "--no-optional-locks", "diff", "--cached", "--no-renames",
        "--diff-filter=AD", "--name-status", "-z", "--",
    ];
    let out = match index {
        Some(idx) => git_repo::run_git_with_index(wt_root, idx, &args).await?,
        None => run_git_raw(wt_root, &args).await?,
    };
    if !out.status.success() {
        return Err(git_command_error("diff --cached", &out.stderr));
    }
    let mut added = HashSet::new();
    let mut deleted = HashSet::new();
    let raw = std::str::from_utf8(&out.stdout).map_err(|_| {
        AppCommandError::external_command("checkpoint capture blocked", "Non-UTF-8 index path")
    })?;
    let mut fields = raw.split_terminator('\0');
    while let Some(status) = fields.next() {
        let Some(rel) = fields.next() else {
            return Err(AppCommandError::external_command(
                "checkpoint capture blocked", "Incomplete Git index diff",
            ));
        };
        if status == "A" {
            added.insert(rel.to_owned());
        } else if status == "D" {
            deleted.insert(rel.to_owned());
        }
    }
    Ok((added, deleted))
}

async fn stage_worktree_into_index_once(
    wt_root: &str,
    index_path: &Path,
    max_untracked_bytes: u64,
) -> Result<String, AppCommandError> {
    // The capture index promotes previously untracked paths to "tracked".
    // Ask the real index which files are still eligible BEFORE add -u reads
    // them. Existing eligible entries retain their cached stat information.
    let (mut cached_additions, mut missing_tracked) =
        index_delta(wt_root, Some(index_path)).await?;
    let (staged_additions, staged_deletions) = index_delta(wt_root, None).await?;
    // Both diffs use HEAD. After `git rm --cached` a path is untracked even
    // though HEAD still contains it. Only the normal untracked scan below
    // may admit it, and only if it passes the ignore and size checks.
    for path in staged_deletions {
        if !missing_tracked.remove(&path) {
            cached_additions.insert(path);
        }
    }
    let ls_out = run_git_raw(
        wt_root,
        &["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"],
    )
    .await?;
    if !ls_out.status.success() {
        return Err(git_command_error("ls-files --others", &ls_out.stderr));
    }

    let root = Path::new(wt_root);
    let mut eligible = BTreeSet::new();
    for rel in missing_tracked.into_iter().chain(staged_additions) {
        if is_safe_worktree_rel_path(&rel)
            && !has_intermediate_symlink_ancestor(root, &rel)
            && fs::symlink_metadata(root.join(&rel)).is_ok_and(|m| m.is_file() || m.is_symlink())
        {
            eligible.insert(rel);
        }
    }
    for bytes in ls_out.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        let Ok(rel) = std::str::from_utf8(bytes) else {
            continue;
        };
        if !is_safe_worktree_rel_path(rel)
            || is_excluded_heavy_untracked_dir(rel)
            || has_intermediate_symlink_ancestor(root, rel)
        {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(root.join(rel)) else {
            continue;
        };
        if meta.is_symlink() || (meta.is_file() && meta.len() <= max_untracked_bytes) {
            eligible.insert(rel.to_owned());
        }
    }

    let mut remove = Vec::new();
    for path in cached_additions {
        if !eligible.remove(&path) {
            remove.extend_from_slice(path.as_bytes());
            remove.push(0);
        }
    }
    if !remove.is_empty() {
        let out = run_git_with_stdin(
            wt_root, Some(index_path), &["update-index", "--force-remove", "-z", "--stdin"], &remove,
        )
        .await?;
        if !out.status.success() {
            return Err(git_command_error("update-index excluded paths", &out.stderr));
        }
    }
    let add_u = git_repo::run_git_with_index(
        wt_root,
        index_path,
        &["-c", "core.safecrlf=false", "add", "-u", "--", "."],
    )
    .await?;
    if !add_u.status.success() {
        return Err(git_command_error("add -u", &add_u.stderr));
    }

    let new_paths: Vec<String> = eligible.into_iter().collect();
    for chunk in new_paths.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec![
            "-c".to_string(),
            "core.safecrlf=false".to_string(),
            "add".to_string(),
            "-f".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = git_repo::run_git_with_index(wt_root, index_path, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("add untracked", &out.stderr));
        }
    }
    let tree_out = git_repo::run_git_with_index(wt_root, index_path, &["write-tree"]).await?;
    if !tree_out.status.success() {
        return Err(git_command_error("write-tree", &tree_out.stderr));
    }
    let tree_oid = String::from_utf8_lossy(&tree_out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if tree_oid.is_empty() {
        return Err(AppCommandError::external_command(
            "git write-tree returned empty tree oid",
            wt_root.to_string(),
        ));
    }
    Ok(tree_oid)
}

/// Ensure `index_path` exists (seeding from `<git_dir>/index` for warm stat
/// cache on first run), refresh it to match the current worktree, and return
/// the resulting Git `tree_oid`. Self-heals from `HEAD` if `index_path` had
/// unmerged conflict stages or corruption.
async fn refresh_capture_index_to_tree(
    wt_root: &str,
    git_dir_path: &Path,
    index_path: &Path,
) -> Result<String, AppCommandError> {
    refresh_capture_index_to_tree_with_limit(
        wt_root,
        git_dir_path,
        index_path,
        MAX_UNTRACKED_CHECKPOINT_FILE_BYTES,
    )
    .await
}

async fn refresh_capture_index_to_tree_with_limit(
    wt_root: &str,
    git_dir_path: &Path,
    index_path: &Path,
    max_untracked_bytes: u64,
) -> Result<String, AppCommandError> {
    let head_oid =
        run_git_trimmed_ok(wt_root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]).await;

    if !index_path.exists() {
        let real_index = git_dir_path.join("index");
        if !real_index.exists() || copy_index_preserving_mtime(&real_index, index_path).is_err() {
            seed_index_clean_from_head(wt_root, index_path, head_oid.as_deref()).await?;
        }
    }

    match stage_worktree_into_index_once(wt_root, index_path, max_untracked_bytes).await {
        Ok(tree_oid) => Ok(tree_oid),
        Err(first_err) => {
            tracing::debug!(
                target: "codeg_lib::worktree_checkpoint",
                worktree = %wt_root,
                error = %first_err,
                "re-seeding capture index from HEAD after staging/write-tree failure"
            );
            seed_index_clean_from_head(wt_root, index_path, head_oid.as_deref()).await?;
            stage_worktree_into_index_once(wt_root, index_path, max_untracked_bytes).await
        }
    }
}

/// Compute the current worktree `tree_oid` using a read-only [`ScratchIndex`]
/// seeded from `capture_index_path` (or `<git_dir>/index`) so UI previews
/// inherit warm stat cache entries without mutating persistent checkpoint files.
async fn compute_readonly_worktree_tree(
    wt_root: &str,
    git_dir_path: &Path,
    conversation_id: i32,
) -> Result<String, AppCommandError> {
    let scratch = ScratchIndex::empty_in(git_dir_path);
    let persistent = capture_index_path(git_dir_path, conversation_id);
    let real_index = git_dir_path.join("index");
    if persistent.exists() {
        let _ = copy_index_preserving_mtime(&persistent, &scratch.path);
    } else if real_index.exists() {
        let _ = copy_index_preserving_mtime(&real_index, &scratch.path);
    }
    refresh_capture_index_to_tree(wt_root, git_dir_path, &scratch.path).await
}
async fn write_checkpoint_commit_and_ref(
    wt_root: &str,
    conversation_id: i32,
    slug: &str,
    tree_oid: &str,
    message: &str,
) -> Result<String, AppCommandError> {
    let commit_out = crate::process::tokio_command("git")
        .args(["commit-tree", tree_oid, "-m", message])
        .current_dir(wt_root)
        .env("GIT_AUTHOR_NAME", "Codeg Checkpoint")
        .env("GIT_AUTHOR_EMAIL", "checkpoint@codeg.local")
        .env("GIT_COMMITTER_NAME", "Codeg Checkpoint")
        .env("GIT_COMMITTER_EMAIL", "checkpoint@codeg.local")
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if !commit_out.status.success() {
        return Err(git_command_error("commit-tree", &commit_out.stderr));
    }
    let commit_oid = String::from_utf8_lossy(&commit_out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if commit_oid.is_empty() {
        return Err(AppCommandError::external_command(
            "git commit-tree returned empty commit oid",
            wt_root.to_string(),
        ));
    }

    let ref_name = checkpoint_ref_name(conversation_id, slug);
    let ref_out = run_git_raw(wt_root, &["update-ref", &ref_name, &commit_oid]).await?;
    if !ref_out.status.success() {
        return Err(git_command_error("update-ref", &ref_out.stderr));
    }
    Ok(commit_oid)
}

async fn delete_checkpoint_refs_by_slugs(wt_root: &str, conversation_id: i32, slugs: &[String]) {
    for slug in slugs {
        let ref_name = checkpoint_ref_name(conversation_id, slug);
        let _ = run_git_raw(wt_root, &["update-ref", "-d", &ref_name]).await;
    }
}

async fn tree_exists_in_git(wt_root: &str, tree_oid: &str) -> bool {
    run_git_raw(
        wt_root,
        &["cat-file", "-e", &format!("{tree_oid}^{{tree}}")],
    )
    .await
    .is_ok_and(|out| out.status.success())
}

#[derive(Debug, Default)]
struct TreeDiffSummary {
    to_restore_or_modify: Vec<String>,
    to_remove: Vec<String>,
    /// Paths absent in `from_tree_oid` and present in `to_tree_oid` (`A`).
    /// If any such path already exists on disk, it was excluded from automatic
    /// capture (e.g. >10 MiB untracked, `.gitignore`d, or heavy directory) and
    /// must be backed up or refused before overwriting.
    added_from_target: HashSet<String>,
}

/// Compute exact file operations required to transform `from_tree_oid`
/// (current worktree) into `to_tree_oid` (target checkpoint).
async fn diff_trees(
    wt_root: &str,
    from_tree_oid: &str,
    to_tree_oid: &str,
) -> Result<TreeDiffSummary, AppCommandError> {
    if from_tree_oid == to_tree_oid {
        return Ok(TreeDiffSummary::default());
    }
    let out = run_git_raw(
        wt_root,
        &[
            "-c",
            "core.quotePath=false",
            "diff-tree",
            "-r",
            "--no-renames",
            "--name-status",
            "-z",
            from_tree_oid,
            to_tree_oid,
        ],
    )
    .await?;
    if !out.status.success() {
        return Err(git_command_error("diff-tree", &out.stderr));
    }

    let raw = String::from_utf8_lossy(&out.stdout);
    let mut fields = raw.split('\0').filter(|s| !s.is_empty());
    let mut summary = TreeDiffSummary::default();
    while let Some(status) = fields.next() {
        let Some(path) = fields.next() else {
            break;
        };
        if !is_safe_worktree_rel_path(path) {
            continue;
        }
        match status.chars().next().unwrap_or('M') {
            'D' => summary.to_remove.push(path.to_string()),
            'A' => {
                summary.added_from_target.insert(path.to_string());
                summary.to_restore_or_modify.push(path.to_string());
            }
            'M' | 'T' => summary.to_restore_or_modify.push(path.to_string()),
            _ => {}
        }
    }
    Ok(summary)
}

/// Capture a pre-turn Git checkpoint for `(conversation_id, external_id, user_index)`
/// when `folder_path` is a linked Git worktree. No-ops immediately for main
/// workspaces or non-worktree directories.
#[codeg_macros::boxed_async]
pub async fn capture_pre_turn_checkpoint(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: Option<&str>,
    user_index: usize,
    folder_path: &str,
) -> Result<Option<String>, AppCommandError> {
    if !is_linked_worktree_dir(Path::new(folder_path)) {
        return Ok(None);
    }
    let wt_root = resolve_worktree_toplevel(folder_path).await?;
    if !is_linked_worktree_dir(Path::new(&wt_root)) {
        return Ok(None);
    }
    let git_dir_path = git_repo::git_dir(&wt_root).await?;
    let cp_lock = per_worktree_checkpoint_mutex(&git_dir_path);
    let _guard = cp_lock.lock().await;

    let owner = worktree_id(&git_dir_path, true)?;
    let idx_path = capture_index_path(&git_dir_path, conversation_id);
    let tree_oid = refresh_capture_index_to_tree(&wt_root, &git_dir_path, &idx_path).await?;

    let checkpoint_id =
        conversation_checkpoint_service::peek_next_checkpoint_id(db_conn, conversation_id)
            .await
            .map_err(AppCommandError::from)?;
    let msg = format!("codeg checkpoint conv={conversation_id} turn={user_index}");
    let commit_oid =
        write_checkpoint_commit_and_ref(&wt_root, conversation_id, &checkpoint_id, &tree_oid, &msg)
            .await?;

    let evicted = conversation_checkpoint_service::upsert_pre_turn_checkpoint(
        db_conn,
        conversation_id,
        external_id,
        user_index,
        &checkpoint_id,
        &tree_oid,
        &commit_oid,
        &owner,
    )
    .await
    .map_err(AppCommandError::from)?;

    if !evicted.is_empty() {
        delete_checkpoint_refs_by_slugs(&wt_root, conversation_id, &evicted).await;
    }

    Ok(Some(tree_oid))
}

/// Capture the post-turn worktree tree OID when a prompt turn finishes in an
/// exclusive linked worktree so subsequent previews can detect manual/external
/// edits made after the agent finished.
#[codeg_macros::boxed_async]
pub async fn capture_post_turn_checkpoint(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: Option<&str>,
    folder_path: &str,
) -> Result<Option<String>, AppCommandError> {
    if !is_linked_worktree_dir(Path::new(folder_path)) {
        return Ok(None);
    }
    let wt_root = resolve_worktree_toplevel(folder_path).await?;
    if !is_linked_worktree_dir(Path::new(&wt_root)) {
        return Ok(None);
    }
    let git_dir_path = git_repo::git_dir(&wt_root).await?;
    let cp_lock = per_worktree_checkpoint_mutex(&git_dir_path);
    let _guard = cp_lock.lock().await;

    let idx_path = capture_index_path(&git_dir_path, conversation_id);
    let tree_oid = refresh_capture_index_to_tree(&wt_root, &git_dir_path, &idx_path).await?;
    let evicted = conversation_checkpoint_service::record_post_turn_tree(
        db_conn,
        conversation_id,
        external_id,
        &tree_oid,
    )
    .await
    .map_err(AppCommandError::from)?;
    if !evicted.is_empty() {
        delete_checkpoint_refs_by_slugs(&wt_root, conversation_id, &evicted).await;
    }
    Ok(Some(tree_oid))
}

/// The tree alone omits ignored or oversized destinations. Bind the preview
/// to the staging area and any existing file a restore would overwrite even
/// though it was excluded from capture. Never hash ignored caches.
async fn restore_preview_token(
    root: &str,
    owner: &str,
    checkpoint: &str,
    current: &str,
    target: &str,
    diff: &TreeDiffSummary,
) -> Result<String, AppCommandError> {
    let staged = run_git_raw(
        root,
        &["--no-optional-locks", "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", "--"],
    ).await?;
    if !staged.status.success() {
        return Err(git_command_error("diff --cached", &staged.stderr));
    }
    let mut hash = Sha256::new();
    hash.update(format!("{owner}:{checkpoint}:{current}:{target}:"));
    hash.update(&staged.stdout);
    let mut excluded = BTreeSet::new();
    let wt_root = Path::new(root);
    for rel in &diff.added_from_target {
        let mut prefix = String::new();
        for seg in rel.split('/') {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            match fs::symlink_metadata(wt_root.join(&prefix)) {
                Ok(meta) if meta.is_dir() && !meta.is_symlink() => continue,
                Ok(_) => {
                    if !diff.to_remove.contains(&prefix) {
                        excluded.insert(prefix);
                    }
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(e) => return Err(AppCommandError::io(e)),
            }
        }
    }
    for rel in excluded {
        let ignore = run_git_raw(root, &["check-ignore", "-q", "--", &rel]).await?;
        if ignore.status.code() != Some(1) || is_excluded_heavy_untracked_dir(&rel) {
            return Err(stale_preview());
        }
        let path = wt_root.join(&rel);
        let meta = fs::symlink_metadata(&path).map_err(AppCommandError::io)?;
        if !meta.is_file() || meta.is_symlink() {
            return Err(stale_preview());
        }
        // An oversized file is exceptional. Stream just the collisions, with
        // no object writes, so same-size replacement invalidates the preview.
        use std::io::Read;
        let mut file = fs::File::open(path).map_err(AppCommandError::io)?;
        let mut bytes = vec![0; 64 * 1024];
        hash.update(format!("\0{rel}\0{}:", meta.len()));
        loop {
            let n = file.read(&mut bytes).map_err(AppCommandError::io)?;
            if n == 0 {
                break;
            }
            hash.update(&bytes[..n]);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

async fn verify_prepared_worktree(prepared: &PreparedCheckpointRestore) -> Result<(), AppCommandError> {
    let root = &prepared.worktree_root;
    if !is_linked_worktree_dir(Path::new(root))
        || git_repo::git_dir(root).await? != prepared.git_dir_path
        || worktree_id(&prepared.git_dir_path, false).ok().as_ref() != Some(&prepared.worktree_id)
    {
        return Err(stale_preview());
    }
    Ok(())
}

/// Build a read-only preview of restoring `conversation_id` to its pre-turn
/// checkpoint at `user_index`.
#[codeg_macros::boxed_async]
pub async fn preview_checkpoint_restore(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    folder_id: i32,
    folder_path: &str,
    current_external_id: Option<&str>,
    user_index: usize,
    shared_with_active_session: bool,
) -> Result<WorktreeCheckpointRestorePreview, AppCommandError> {
    if !is_linked_worktree_dir(Path::new(folder_path)) {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "not_linked_worktree",
        ));
    }
    if shared_with_active_session {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "shared_worktree",
        ));
    }
    if conversation_checkpoint_service::has_other_in_progress_conversation_in_worktree(
        db_conn,
        folder_id,
        Some(folder_path),
        conversation_id,
    )
    .await
    .map_err(AppCommandError::from)?
    {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "shared_worktree",
        ));
    }

    let Some(store) = conversation_checkpoint_service::load_store(db_conn, conversation_id)
        .await
        .map_err(AppCommandError::from)?
    else {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_not_found",
            Some(user_index),
        ));
    };

    let branch_tree = conversation_branch_service::load_tree(db_conn, conversation_id)
        .await
        .map_err(AppCommandError::from)?;
    let Some(record) = conversation_checkpoint_service::resolve_pre_turn_checkpoint(
        &store,
        branch_tree.as_ref(),
        current_external_id,
        user_index,
    ) else {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_not_found",
            Some(user_index),
        ));
    };

    let wt_root = resolve_worktree_toplevel(folder_path).await?;
    if !is_linked_worktree_dir(Path::new(&wt_root)) {
        return Ok(WorktreeCheckpointRestorePreview::ineligible(
            "not_linked_worktree",
        ));
    }
    if !tree_exists_in_git(&wt_root, &record.pre_turn_tree_oid).await {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_missing_in_git",
            Some(user_index),
        ));
    }

    let git_dir_path = git_repo::git_dir(&wt_root).await?;
    let cp_lock = per_worktree_checkpoint_mutex(&git_dir_path);
    let _guard = cp_lock.lock().await;

    let Ok(owner) = worktree_id(&git_dir_path, false) else {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_worktree_mismatch", Some(user_index),
        ));
    };
    if record.worktree_id.as_ref() != Some(&owner) {
        return Ok(WorktreeCheckpointRestorePreview::unavailable(
            "checkpoint_worktree_mismatch", Some(user_index),
        ));
    }
    let current_tree_oid =
        compute_readonly_worktree_tree(&wt_root, &git_dir_path, conversation_id).await?;
    let diff = diff_trees(&wt_root, &current_tree_oid, &record.pre_turn_tree_oid).await?;
    let token = restore_preview_token(
        &wt_root, &owner, &record.id, &current_tree_oid, &record.pre_turn_tree_oid, &diff,
    ).await?;

    let restored_or_modified_count = diff.to_restore_or_modify.len();
    let removed_files_count = diff.to_remove.len();
    let changed_files_count = restored_or_modified_count + removed_files_count;

    let mut sample_changed_paths: Vec<String> = diff
        .to_restore_or_modify
        .iter()
        .chain(diff.to_remove.iter())
        .take(PREVIEW_SAMPLE_PATHS_LIMIT)
        .cloned()
        .collect();
    sample_changed_paths.sort();

    let tree_drifted_after_turn = store
        .latest_post_turn_tree_oid
        .as_deref()
        .is_some_and(|post_oid| post_oid != current_tree_oid);
    let other_conv_touched =
        conversation_checkpoint_service::has_other_conversation_updated_since_in_worktree(
            db_conn,
            folder_id,
            Some(&wt_root),
            conversation_id,
            record.created_at,
        )
        .await
        .unwrap_or(false);

    Ok(WorktreeCheckpointRestorePreview {
        eligible: true,
        available: true,
        reason: None,
        user_index: Some(user_index),
        checkpoint_id: Some(record.id.clone()),
        preview_token: Some(token),
        checkpoint_created_at: Some(record.created_at),
        changed_files_count,
        restored_or_modified_count,
        removed_files_count,
        sample_changed_paths,
        has_external_changes_since_last_turn: changed_files_count > 0
            && (tree_drifted_after_turn || other_conv_touched),
    })
}

/// Phase-1 preflight validation for a file-restoring edit: verifies that the
/// worktree is a linked worktree and resolves the exact Git tree OID before
/// mutating any ACP session or branch metadata.
#[codeg_macros::boxed_async]
pub async fn prepare_checkpoint_restore(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    current_external_id: Option<&str>,
    user_index: usize,
    folder_path: &str,
) -> Result<PreparedCheckpointRestore, String> {
    if !is_linked_worktree_dir(Path::new(folder_path)) {
        return Err("checkpoint_unavailable".to_string());
    }
    let wt_root = resolve_worktree_toplevel(folder_path)
        .await
        .map_err(|_| "checkpoint_unavailable".to_string())?;
    if !is_linked_worktree_dir(Path::new(&wt_root)) {
        return Err("checkpoint_unavailable".to_string());
    }
    let git_dir_path = git_repo::git_dir(&wt_root)
        .await
        .map_err(|_| "checkpoint_unavailable".to_string())?;

    let store = conversation_checkpoint_service::load_store(db_conn, conversation_id)
        .await
        .map_err(|_| "checkpoint_unavailable".to_string())?
        .ok_or_else(|| "checkpoint_unavailable".to_string())?;
    let branch_tree = conversation_branch_service::load_tree(db_conn, conversation_id)
        .await
        .map_err(|_| "checkpoint_unavailable".to_string())?;
    let record = conversation_checkpoint_service::resolve_pre_turn_checkpoint(
        &store,
        branch_tree.as_ref(),
        current_external_id,
        user_index,
    )
    .ok_or_else(|| "checkpoint_unavailable".to_string())?;

    let owner = worktree_id(&git_dir_path, false)
        .map_err(|_| "checkpoint_unavailable".to_string())?;
    if record.worktree_id.as_ref() != Some(&owner)
        || !tree_exists_in_git(&wt_root, &record.pre_turn_tree_oid).await
    {
        return Err("checkpoint_unavailable".to_string());
    }

    Ok(PreparedCheckpointRestore {
        conversation_id,
        expected_preview_token: None,
        worktree_id: owner,
        user_index,
        checkpoint_id: record.id.clone(),
        target_tree_oid: record.pre_turn_tree_oid.clone(),
        target_commit_oid: record.pre_turn_commit_oid.clone(),
        worktree_root: wt_root,
        git_dir_path,
    })
}

fn prune_empty_parent_dirs(wt_root: &Path, rel_file: &str) {
    let mut parent = wt_root.join(rel_file).parent().map(Path::to_path_buf);
    while let Some(dir) = parent {
        if dir == wt_root || !dir.starts_with(wt_root) {
            break;
        }
        match fs::remove_dir(&dir) {
            Ok(()) => {
                parent = dir.parent().map(Path::to_path_buf);
            }
            Err(_) => break,
        }
    }
}

fn remove_symlink_or_junction(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_dir()) {
                fs::remove_dir(path)
            } else {
                Err(first_err)
            }
        }
    }
}

fn remove_worktree_leaf(wt_root: &Path, rel: &str) -> Result<(), AppCommandError> {
    if !is_safe_worktree_rel_path(rel) || has_intermediate_symlink_ancestor(wt_root, rel) {
        return Ok(());
    }
    let full = wt_root.join(rel);
    match fs::symlink_metadata(&full) {
        Ok(meta) => {
            let ft = meta.file_type();
            if ft.is_symlink() {
                remove_symlink_or_junction(&full).map_err(AppCommandError::io)?;
                prune_empty_parent_dirs(wt_root, rel);
            } else if ft.is_file() {
                fs::remove_file(&full).map_err(AppCommandError::io)?;
                prune_empty_parent_dirs(wt_root, rel);
            } else if ft.is_dir() {
                // Only remove an empty regular directory; never recurse into unbacked content.
                let _ = fs::remove_dir(&full);
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppCommandError::io(e)),
    }
}

/// Inspect a directory `rel_dir` blocking a restored file blob without
/// following symlinks. Returns the first relative path inside `rel_dir` that
/// would be destroyed without being part of `to_remove_set` (e.g. a
/// `.gitignore`d file, oversized untracked file, or nested `.git` repository).
fn find_blocking_dir_unbacked_entry(
    wt_root: &Path,
    rel_dir: &str,
    to_remove_set: &HashSet<&str>,
) -> Result<Option<String>, AppCommandError> {
    let mut stack = vec![(wt_root.join(rel_dir), rel_dir.to_string())];
    while let Some((dir_path, rel_prefix)) = stack.pop() {
        let entries = fs::read_dir(&dir_path).map_err(AppCommandError::io)?;
        for entry_res in entries {
            let entry = entry_res.map_err(AppCommandError::io)?;
            let ft = entry.file_type().map_err(AppCommandError::io)?;
            let name = entry.file_name().to_string_lossy().to_string();
            let child_rel = format!("{rel_prefix}/{name}");
            if name == ".git" {
                return Ok(Some(child_rel));
            }
            if ft.is_symlink() || !ft.is_dir() {
                if !to_remove_set.contains(child_rel.as_str()) {
                    return Ok(Some(child_rel));
                }
            } else {
                stack.push((entry.path(), child_rel));
            }
        }
    }
    Ok(None)
}

/// Remove an empty directory tree bottom-up using only `fs::remove_dir` (never
/// deleting any file). Fails if any unexpected file or non-empty child remains.
fn prune_empty_dir_tree(dir: &Path) -> Result<(), AppCommandError> {
    if !dir.exists() {
        return Ok(());
    }
    let mut dirs_to_visit = vec![dir.to_path_buf()];
    let mut post_order = Vec::new();
    while let Some(cur) = dirs_to_visit.pop() {
        post_order.push(cur.clone());
        let entries = fs::read_dir(&cur).map_err(AppCommandError::io)?;
        for entry_res in entries {
            let entry = entry_res.map_err(AppCommandError::io)?;
            let ft = entry.file_type().map_err(AppCommandError::io)?;
            if ft.is_dir() && !ft.is_symlink() {
                dirs_to_visit.push(entry.path());
            } else {
                return Err(AppCommandError::external_command(
                    "checkpoint restore blocked",
                    format!(
                        "Directory '{}' is no longer empty before file restore",
                        dir.display()
                    ),
                ));
            }
        }
    }
    for cur in post_order.into_iter().rev() {
        fs::remove_dir(&cur).map_err(AppCommandError::io)?;
    }
    Ok(())
}

/// Read exact leaf entries (`blob` or `commit`, never `tree`) for `paths` in
/// `tree_ref` without pulling in unrelated children under directory prefixes.
async fn read_exact_tree_entries(
    wt_root: &str,
    tree_ref: &str,
    paths: &[String],
) -> Result<HashMap<String, (String, String)>, AppCommandError> {
    let mut out_map = HashMap::new();
    for chunk in paths.chunks(PATHSPEC_BATCH_SIZE) {
        let wanted: HashSet<&str> = chunk.iter().map(String::as_str).collect();
        let mut args = vec![
            "--literal-pathspecs".to_string(),
            "-c".to_string(),
            "core.quotePath=false".to_string(),
            "ls-tree".to_string(),
            "-r".to_string(),
            "-z".to_string(),
            tree_ref.to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().cloned());
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_raw(wt_root, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("ls-tree", &out.stderr));
        }
        for rec in String::from_utf8_lossy(&out.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
        {
            let Some((meta, entry_path)) = rec.split_once('\t') else {
                continue;
            };
            if !wanted.contains(entry_path) {
                continue;
            }
            let mut parts = meta.split_whitespace();
            let (Some(mode), Some(obj_type), Some(oid)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if obj_type != "tree" {
                out_map.insert(entry_path.to_string(), (mode.to_string(), oid.to_string()));
            }
        }
    }
    Ok(out_map)
}

/// Snapshot exact stage-0 entries from the repository's real `.git/index` for
/// `paths` so untouched index entries are never altered and touched entries can
/// be rolled back cleanly on error. Refuses before any worktree mutation if any
/// touched path (or child under a touched directory path) carries unresolved
/// merge conflict stages (1/2/3).
async fn read_exact_real_index_entries(
    wt_root: &str,
    git_dir_path: &Path,
    paths: &[String],
) -> Result<IndexEntries, AppCommandError> {
    let mut entries = HashMap::new();
    if paths.is_empty() || !git_dir_path.join("index").exists() {
        return Ok(entries);
    }
    for chunk in paths.chunks(PATHSPEC_BATCH_SIZE) {
        let wanted: HashSet<&str> = chunk.iter().map(String::as_str).collect();
        let mut args = vec![
            "--no-optional-locks".to_string(),
            "--literal-pathspecs".to_string(),
            "-c".to_string(),
            "core.quotePath=false".to_string(),
            "ls-files".to_string(),
            "--stage".to_string(),
            "-z".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().cloned());
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_raw(wt_root, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("ls-files --stage", &out.stderr));
        }
        for rec in String::from_utf8_lossy(&out.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
        {
            let Some((meta, entry_path)) = rec.split_once('\t') else {
                continue;
            };
            let mut parts = meta.split_whitespace();
            let (Some(mode), Some(oid), Some(stage)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if stage != "0" {
                return Err(AppCommandError::external_command(
                    "checkpoint restore blocked",
                    format!(
                        "Cannot restore '{entry_path}': file has unresolved Git merge conflicts in the index"
                    ),
                ));
            }
            if !wanted.contains(entry_path) {
                continue;
            }
            entries.insert(entry_path.to_string(), (mode.to_string(), oid.to_string()));
        }
    }
    Ok(entries)
}
/// Keep external Git writers off the real index while preparing the restore.
/// Failed attempts and dropped futures only unlink a lock we created.
struct IndexLock(PathBuf);

impl IndexLock {
    fn acquire(dir: &Path) -> Result<Self, AppCommandError> {
        let path = dir.join("index.lock");
        fs::File::create_new(&path).map_err(AppCommandError::io)?;
        Ok(Self(path))
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Prepare the entire change off to the side before touching the worktree.
/// Reject file/directory replacements that would silently evict an unrelated
/// staged child or parent. Publication is a single rename under index.lock.
async fn prepare_index_update(
    root: &str,
    paths: &[String],
    from: &IndexEntries,
    to: &IndexEntries,
    backup_conversation: Option<i32>,
) -> Result<Option<ScratchIndex>, AppCommandError> {
    if from == to {
        return Ok(None);
    }
    let scratch = ScratchIndex::copy_of(root, None).await?;
    let tree = git_repo::run_git_with_index(root, &scratch.path, &["write-tree"]).await?;
    if !tree.status.success() {
        return Err(git_command_error("write-tree index backup", &tree.stderr));
    }
    let original_tree = String::from_utf8_lossy(&tree.stdout).trim().to_owned();
    let zeros = "0".repeat(original_tree.len());
    let mut input = Vec::new();
    for p in paths {
        if from.contains_key(p) && !to.contains_key(p) {
            input.extend_from_slice(format!("0 {zeros}\t{p}\0").as_bytes());
        }
    }
    for (p, (mode, oid)) in to {
        if from.get(p) != to.get(p) {
            input.extend_from_slice(format!("{mode} {oid}\t{p}\0").as_bytes());
        }
    }
    let out = run_git_with_stdin(
        root, Some(&scratch.path), &["update-index", "-z", "--index-info"], &input,
    ).await?;
    if !out.status.success() {
        return Err(git_command_error("update-index --index-info", &out.stderr));
    }
    let checked = git_repo::run_git_with_index(
        root, &scratch.path,
        &["diff-index", "--cached", "--no-renames", "--name-only", "-z", &original_tree, "--"],
    ).await?;
    if !checked.status.success() {
        return Err(git_command_error("diff-index staged paths", &checked.stderr));
    }
    let wanted: HashSet<&[u8]> = paths.iter().map(|p| p.as_bytes()).collect();
    if checked.stdout.split(|b| *b == 0).any(|p| !p.is_empty() && !wanted.contains(p)) {
        return Err(AppCommandError::external_command(
            "checkpoint restore blocked", "Index update would replace an unrelated staged path",
        ));
    }
    if let Some(id) = backup_conversation {
        write_checkpoint_commit_and_ref(
            root, id, SAFETY_INDEX_REF_SLUG, &original_tree, "codeg pre-restore staged index backup",
        ).await?;
    }
    Ok(Some(scratch))
}

fn publish_index_update(dir: &Path, scratch: Option<ScratchIndex>) -> Result<(), AppCommandError> {
    if let Some(index) = scratch {
        fs::rename(&index.path, dir.join("index")).map_err(AppCommandError::io)?;
    }
    Ok(())
}
async fn apply_tree_delta_to_disk(
    wt_root: &str,
    git_dir_path: &Path,
    from_tree_oid: &str,
    to_tree_oid: &str,
    dirs_to_prune: &[String],
) -> Result<(), AppCommandError> {
    let wt_root_path = Path::new(wt_root);
    let diff = diff_trees(wt_root, from_tree_oid, to_tree_oid).await?;

    for rel in &diff.to_remove {
        remove_worktree_leaf(wt_root_path, rel)?;
    }

    for dir_rel in dirs_to_prune {
        prune_empty_dir_tree(&wt_root_path.join(dir_rel))?;
    }

    if !diff.to_restore_or_modify.is_empty() {
        let restore_scratch = ScratchIndex::empty_in(git_dir_path);
        let read_out = git_repo::run_git_with_index(
            wt_root,
            &restore_scratch.path,
            &["read-tree", to_tree_oid],
        )
        .await?;
        if !read_out.status.success() {
            return Err(git_command_error("read-tree target", &read_out.stderr));
        }

        let safe_restore_paths: Vec<&String> = diff
            .to_restore_or_modify
            .iter()
            .filter(|rel| {
                is_safe_worktree_rel_path(rel)
                    && !has_intermediate_symlink_ancestor(wt_root_path, rel)
            })
            .collect();

        for rel in &safe_restore_paths {
            let dst = wt_root_path.join(rel.as_str());
            if let Ok(meta) = fs::symlink_metadata(&dst) {
                if meta.file_type().is_symlink() {
                    remove_symlink_or_junction(&dst).map_err(AppCommandError::io)?;
                } else if meta.file_type().is_dir() {
                    prune_empty_dir_tree(&dst)?;
                }
            }
        }

        for chunk in safe_restore_paths.chunks(PATHSPEC_BATCH_SIZE) {
            let mut args = vec!["checkout-index", "-f", "--"];
            args.extend(chunk.iter().map(|s| s.as_str()));
            let out =
                git_repo::run_git_with_index(wt_root, &restore_scratch.path, &args).await?;
            if !out.status.success() {
                return Err(git_command_error("checkout-index", &out.stderr));
            }
        }
    }

    Ok(())
}

/// Phase-2a filesystem execution: validates path collisions before touching
/// disk, backs up EVERY overwritten destination file (including files skipped
/// by automatic capture such as >10 MiB untracked or `.gitignore`d files) into
/// `refs/codeg/checkpoints/<conversation_id>/safety-latest`, applies minimal
/// file deltas without touching `.gitignore`d caches or untouched staged
/// entries in `.git/index`, and returns an [`AppliedCheckpointRestore`] handle
/// that can be rolled back atomically if a subsequent ACP branch/rewind fails.
#[codeg_macros::boxed_async]
pub async fn apply_checkpoint_restore_to_worktree(
    prepared: &PreparedCheckpointRestore,
) -> Result<AppliedCheckpointRestore, AppCommandError> {
    let cp_lock = per_worktree_checkpoint_mutex(&prepared.git_dir_path);
    let _cp_guard = cp_lock.lock().await;
    let commit_lock = git_repo::per_repo_commit_mutex(&prepared.git_dir_path);
    let _commit_guard = commit_lock.lock().await;

    let wt_root = &prepared.worktree_root;
    let wt_root_path = Path::new(wt_root);
    verify_prepared_worktree(prepared).await?;
    if !tree_exists_in_git(wt_root, &prepared.target_tree_oid).await {
        return Err(AppCommandError::external_command(
            "checkpoint tree missing",
            prepared.target_tree_oid.clone(),
        ));
    }

    // 1. Capture current worktree tree with persistent stat-cached index.
    let idx_path = capture_index_path(&prepared.git_dir_path, prepared.conversation_id);
    let current_tree_oid =
        refresh_capture_index_to_tree(wt_root, &prepared.git_dir_path, &idx_path).await?;

    let _index_lock = IndexLock::acquire(&prepared.git_dir_path)?;
    // 2. Compute exact delta BEFORE mutating disk or real `.git/index`.
    let diff = diff_trees(wt_root, &current_tree_oid, &prepared.target_tree_oid).await?;
    let token = restore_preview_token(
        wt_root, &prepared.worktree_id, &prepared.checkpoint_id,
        &current_tree_oid, &prepared.target_tree_oid, &diff,
    ).await?;
    if prepared.expected_preview_token.as_ref().is_some_and(|expected| expected != &token) {
        return Err(stale_preview());
    }
    let to_remove_set: HashSet<&str> = diff.to_remove.iter().map(String::as_str).collect();
    let safe_restore_paths: Vec<String> = diff
        .to_restore_or_modify
        .iter()
        .filter(|rel| {
            is_safe_worktree_rel_path(rel) && !has_intermediate_symlink_ancestor(wt_root_path, rel)
        })
        .cloned()
        .collect();

    // 3. Pre-mutation safety audit:
    //    - Refuse if any restored file collides with a directory containing any
    //      file not already scheduled for removal (e.g. `.gitignore`d or >10 MiB
    //      files that `git checkout-index -f` would recursively destroy).
    //    - Collect every existing destination file/symlink (and blocking
    //      ancestor file/symlink) excluded from `current_tree_oid` so
    //      `safety-latest` ALWAYS captures its exact pre-restore contents.
    let mut dirs_to_prune: Vec<String> = Vec::new();
    let mut extra_safety_backup_paths: BTreeSet<String> = BTreeSet::new();

    for rel in &safe_restore_paths {
        // Check blocking ancestor files (e.g. target restores `a/b.txt`, while `a`
        // is currently a regular file or symlink on disk).
        let mut prefix = String::new();
        let parts: Vec<&str> = rel.split('/').collect();
        for seg in parts.iter().take(parts.len().saturating_sub(1)) {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            if let Ok(meta) = fs::symlink_metadata(wt_root_path.join(&prefix)) {
                let ft = meta.file_type();
                if ft.is_file() || ft.is_symlink() {
                    extra_safety_backup_paths.insert(prefix.clone());
                }
            }
        }

        let dst = wt_root_path.join(rel);
        if let Ok(meta) = fs::symlink_metadata(&dst) {
            let ft = meta.file_type();
            if ft.is_dir() && !ft.is_symlink() {
                if let Some(unbacked) =
                    find_blocking_dir_unbacked_entry(wt_root_path, rel, &to_remove_set)?
                {
                    return Err(AppCommandError::external_command(
                        "checkpoint restore blocked",
                        format!(
                            "Cannot restore file '{rel}': directory contains untracked or ignored entry '{unbacked}' that would be lost"
                        ),
                    ));
                }
                dirs_to_prune.push(rel.clone());
            } else if (ft.is_file() || ft.is_symlink()) && diff.added_from_target.contains(rel) {
                extra_safety_backup_paths.insert(rel.clone());
            }
        }
    }

    // 4. Build `safety_tree_oid` (backing up excluded destination files too) and
    //    pin `safety-latest` BEFORE touching a single file on disk.
    let safety_tree_oid = if extra_safety_backup_paths.is_empty() {
        current_tree_oid.clone()
    } else {
        let safety_scratch = ScratchIndex::empty_in(&prepared.git_dir_path);
        if !idx_path.exists()
            || copy_index_preserving_mtime(&idx_path, &safety_scratch.path).is_err()
        {
            let rt = git_repo::run_git_with_index(
                wt_root,
                &safety_scratch.path,
                &["read-tree", &current_tree_oid],
            )
            .await?;
            if !rt.status.success() {
                return Err(git_command_error("read-tree safety", &rt.stderr));
            }
        }
        let extra_vec: Vec<String> = extra_safety_backup_paths.into_iter().collect();
        for chunk in extra_vec.chunks(PATHSPEC_BATCH_SIZE) {
            let mut args = vec![
                "-c".to_string(),
                "core.safecrlf=false".to_string(),
                "add".to_string(),
                "-f".to_string(),
                "--".to_string(),
            ];
            args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let add_out =
                git_repo::run_git_with_index(wt_root, &safety_scratch.path, &arg_refs).await?;
            if !add_out.status.success() {
                return Err(git_command_error("add safety backup", &add_out.stderr));
            }
        }
        let wt_out =
            git_repo::run_git_with_index(wt_root, &safety_scratch.path, &["write-tree"]).await?;
        if !wt_out.status.success() {
            return Err(git_command_error("write-tree safety", &wt_out.stderr));
        }
        let oid = String::from_utf8_lossy(&wt_out.stdout)
            .trim_end_matches(['\r', '\n'])
            .to_string();
        if oid.is_empty() {
            return Err(AppCommandError::external_command(
                "git write-tree returned empty safety tree oid",
                wt_root.clone(),
            ));
        }
        oid
    };

    let safety_msg = format!(
        "codeg pre-restore safety backup conv={} target={}",
        prepared.conversation_id, prepared.checkpoint_id
    );
    write_checkpoint_commit_and_ref(
        wt_root,
        prepared.conversation_id,
        SAFETY_REF_SLUG,
        &safety_tree_oid,
        &safety_msg,
    )
    .await?;

    // 5. Compute exact set of paths touched on disk. When zero files differ
    //    between current disk and target checkpoint, do NOT mutate disk or the
    //    user's real `.git/index` (preserving staged-only edits completely).
    let mut touched_set: BTreeSet<String> = BTreeSet::new();
    for p in &diff.to_remove {
        touched_set.insert(p.clone());
    }
    for p in &safe_restore_paths {
        touched_set.insert(p.clone());
    }
    let touched_paths: Vec<String> = touched_set.into_iter().collect();

    if touched_paths.is_empty() {
        return Ok(AppliedCheckpointRestore {
            prepared: prepared.clone(),
            modified_disk: false,
            pre_restore_capture_tree_oid: current_tree_oid,
            safety_tree_oid,
            touched_paths,
            saved_real_index_entries: HashMap::new(),
            applied_real_index_entries: HashMap::new(),
        });
    }

    // 6. Check conflicts and stage the index update before any file writes.
    let saved_real_index_entries =
        read_exact_real_index_entries(wt_root, &prepared.git_dir_path, &touched_paths).await?;
    let head = run_git_raw(wt_root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]).await?;
    let applied_real_index_entries = match head.status.code() {
        Some(0) => {
            let oid = String::from_utf8_lossy(&head.stdout);
            read_exact_tree_entries(wt_root, oid.trim(), &touched_paths).await?
        }
        Some(1) => HashMap::new(),
        _ => return Err(git_command_error("rev-parse HEAD", &head.stderr)),
    };
    let index_update = prepare_index_update(
        wt_root, &touched_paths, &saved_real_index_entries, &applied_real_index_entries,
        Some(prepared.conversation_id),
    ).await?;

    // 7. A failed publication leaves the real index intact. Revert disk changes
    // and report both failures if even the safety tree cannot be restored.
    let apply = apply_tree_delta_to_disk(
        wt_root,
        &prepared.git_dir_path,
        &current_tree_oid,
        &prepared.target_tree_oid,
        &dirs_to_prune,
    )
    .await
    .and_then(|()| publish_index_update(&prepared.git_dir_path, index_update));
    if let Err(apply_err) = apply {
        if let Err(rollback_err) = apply_tree_delta_to_disk(
            wt_root,
            &prepared.git_dir_path,
            &prepared.target_tree_oid,
            &safety_tree_oid,
            &[],
        ).await {
            return Err(AppCommandError::external_command(
                ROLLBACK_FAILED, format!("Restore: {apply_err}. Rollback: {rollback_err}"),
            ));
        }
        return Err(apply_err);
    }

    // This cache self-heals on the next capture. Its failure must not turn
    // an already committed filesystem operation into a failed ACP edit.
    refresh_after_restore(wt_root, &idx_path, &prepared.target_tree_oid).await;
    Ok(AppliedCheckpointRestore {
        prepared: prepared.clone(),
        modified_disk: true,
        pre_restore_capture_tree_oid: current_tree_oid,
        safety_tree_oid,
        touched_paths,
        saved_real_index_entries,
        applied_real_index_entries,
    })
}

async fn refresh_after_restore(root: &str, index: &Path, tree: &str) {
    if git_repo::run_git_with_index(root, index, &["read-tree", tree])
        .await
        .is_ok_and(|out| out.status.success())
    {
        let _ = git_repo::run_git_with_index(root, index, &["update-index", "-q", "--refresh"]).await;
    } else {
        remove_index_and_lock(index);
    }
}

/// An editor can save while the agent is deciding whether to accept a branch
/// or rewind. Check only the rollback paths, against the applied tree (not
/// HEAD or the real staging area). A fresh index avoids stale stat entries.
async fn verify_rollback_files(applied: &AppliedCheckpointRestore) -> Result<(), AppCommandError> {
    let prepared = &applied.prepared;
    let root = &prepared.worktree_root;
    let index = ScratchIndex::empty_in(&prepared.git_dir_path);
    let read = git_repo::run_git_with_index(
        root,
        &index.path,
        &["read-tree", &prepared.target_tree_oid],
    )
    .await?;
    if !read.status.success() {
        return Err(git_command_error("read-tree rollback", &read.stderr));
    }

    for chunk in applied.touched_paths.chunks(PATHSPEC_BATCH_SIZE) {
        // An untracked file replacing a missing parent would not be listed
        // by a pathspec naming just its descendant.
        for path in chunk {
            for (i, _) in path.match_indices('/') {
                let ancestor = &path[..i];
                match fs::symlink_metadata(Path::new(root).join(ancestor)) {
                    Ok(meta) if meta.is_dir() && !meta.is_symlink() => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Ok(_) if applied.touched_paths.iter().any(|p| p == ancestor) => break,
                    Ok(_) => return Err(stale_preview()),
                    Err(e) => return Err(AppCommandError::io(e)),
                }
            }
        }
        let mut diff = vec![
            "--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", "--",
        ];
        diff.extend(chunk.iter().map(String::as_str));
        let changed = git_repo::run_git_with_index(root, &index.path, &diff).await?;
        match changed.status.code() {
            Some(0) => {}
            Some(1) => return Err(stale_preview()),
            _ => return Err(git_command_error("diff rollback", &changed.stderr)),
        }

        // A path removed by the restore may have been recreated, including
        // an ignored or oversized file. Deliberately do not apply excludes.
        let mut others = vec!["--literal-pathspecs", "ls-files", "--others", "-z", "--"];
        others.extend(chunk.iter().map(String::as_str));
        let new_files = git_repo::run_git_with_index(root, &index.path, &others).await?;
        if !new_files.status.success() {
            return Err(git_command_error("ls-files rollback", &new_files.stderr));
        }
        if !new_files.stdout.is_empty() {
            return Err(stale_preview());
        }
    }
    Ok(())
}

/// Roll back a previously applied [`AppliedCheckpointRestore`] back to its
/// pre-restore `safety_tree_oid` and saved real `.git/index` entries (used when
/// a subsequent ACP branch fork or rewind fails so disk and history stay atomic).
#[codeg_macros::boxed_async]
pub async fn rollback_applied_checkpoint_restore(
    applied: &AppliedCheckpointRestore,
) -> Result<(), AppCommandError> {
    if !applied.modified_disk {
        return Ok(());
    }
    let cp_lock = per_worktree_checkpoint_mutex(&applied.prepared.git_dir_path);
    let _cp_guard = cp_lock.lock().await;
    let commit_lock = git_repo::per_repo_commit_mutex(&applied.prepared.git_dir_path);
    let _commit_guard = commit_lock.lock().await;

    let wt_root = &applied.prepared.worktree_root;
    verify_prepared_worktree(&applied.prepared).await?;
    let git_dir = &applied.prepared.git_dir_path;
    let _index_lock = IndexLock::acquire(git_dir)?;
    let current_index = read_exact_real_index_entries(wt_root, git_dir, &applied.touched_paths).await?;
    if current_index != applied.applied_real_index_entries {
        return Err(stale_preview());
    }
    let index_update = prepare_index_update(
        wt_root, &applied.touched_paths, &current_index, &applied.saved_real_index_entries, None,
    ).await?;
    verify_rollback_files(applied).await?;
    apply_tree_delta_to_disk(
        wt_root, git_dir, &applied.prepared.target_tree_oid, &applied.safety_tree_oid, &[],
    ).await?;
    publish_index_update(git_dir, index_update)?;
    let idx_path = capture_index_path(git_dir, applied.prepared.conversation_id);
    refresh_after_restore(wt_root, &idx_path, &applied.pre_restore_capture_tree_oid).await;
    Ok(())
}

/// Phase-2b metadata recording: binds the restored baseline tree onto
/// `new_external_id` once the ACP branch fork or rewind has succeeded.
#[codeg_macros::boxed_async]
pub async fn record_restored_checkpoint_baseline(
    db_conn: &DatabaseConnection,
    prepared: &PreparedCheckpointRestore,
    new_external_id: Option<&str>,
) -> Result<(), AppCommandError> {
    let Some(ext) = new_external_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let cp_lock = per_worktree_checkpoint_mutex(&prepared.git_dir_path);
    let _cp_guard = cp_lock.lock().await;
    let wt_root = &prepared.worktree_root;
    verify_prepared_worktree(prepared).await?;

    let next_id = conversation_checkpoint_service::peek_next_checkpoint_id(
        db_conn,
        prepared.conversation_id,
    )
    .await
    .map_err(AppCommandError::from)?;
    let msg = format!(
        "codeg restored checkpoint conv={} turn={}",
        prepared.conversation_id, prepared.user_index
    );
    let commit_oid = write_checkpoint_commit_and_ref(
        wt_root,
        prepared.conversation_id,
        &next_id,
        &prepared.target_tree_oid,
        &msg,
    )
    .await?;
    let evicted = conversation_checkpoint_service::upsert_pre_turn_checkpoint(
        db_conn,
        prepared.conversation_id,
        Some(ext),
        prepared.user_index,
        &next_id,
        &prepared.target_tree_oid,
        &commit_oid,
        &prepared.worktree_id,
    )
    .await
    .map_err(AppCommandError::from)?;
    if !evicted.is_empty() {
        delete_checkpoint_refs_by_slugs(wt_root, prepared.conversation_id, &evicted).await;
    }
    Ok(())
}

/// Combined restore + baseline recording helper (used by unit tests and direct
/// callers that do not interleave an external session transition).
#[codeg_macros::boxed_async]
pub async fn execute_checkpoint_restore(
    db_conn: &DatabaseConnection,
    prepared: &PreparedCheckpointRestore,
    new_external_id: Option<&str>,
) -> Result<(), AppCommandError> {
    let _applied = apply_checkpoint_restore_to_worktree(prepared).await?;
    record_restored_checkpoint_baseline(db_conn, prepared, new_external_id).await
}

/// Best-effort cleanup of a deleted conversation's checkpoint metadata,
/// persistent capture index file, and `refs/codeg/checkpoints/<conversation_id>/*` refs.
#[codeg_macros::boxed_async]
pub async fn cleanup_conversation_checkpoints(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    folder_path: Option<&str>,
) {
    if let Err(e) = conversation_checkpoint_service::delete_store(db_conn, conversation_id).await {
        tracing::warn!(
            target: "codeg_lib::worktree_checkpoint",
            conversation_id,
            error = %e,
            "failed to delete conversation checkpoint metadata"
        );
    }

    let Some(folder_path) = folder_path else {
        return;
    };
    if !is_linked_worktree_dir(Path::new(folder_path)) {
        return;
    }
    let Ok(wt_root) = resolve_worktree_toplevel(folder_path).await else {
        return;
    };
    let Ok(git_dir_path) = git_repo::git_dir(&wt_root).await else {
        return;
    };
    let cp_lock = per_worktree_checkpoint_mutex(&git_dir_path);
    let _guard = cp_lock.lock().await;

    remove_index_and_lock(&capture_index_path(&git_dir_path, conversation_id));

    let prefix = checkpoint_ref_prefix(conversation_id);
    let listed = run_git_raw(
        &wt_root,
        &["for-each-ref", "--format=%(refname)", &prefix],
    )
    .await
    .ok()
    .filter(|out| out.status.success());
    if let Some(out) = listed {
        for ref_name in String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let _ = run_git_raw(&wt_root, &["update-ref", "-d", ref_name]).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;
    use tempfile::TempDir;

    async fn git_ok(dir: &Path, args: &[&str]) {
        let out = crate::process::tokio_command("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .await
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    async fn setup_main_and_linked_worktree() -> (TempDir, PathBuf, PathBuf) {
        let tmp = TempDir::new().expect("tempdir");
        let main_dir = tmp.path().join("main-repo");
        let wt_dir = tmp.path().join("wt-feature");
        fs::create_dir_all(&main_dir).expect("mkdir main");

        git_ok(&main_dir, &["init", "-b", "main"]).await;
        git_ok(&main_dir, &["config", "core.autocrlf", "false"]).await;
        fs::write(main_dir.join(".gitignore"), "node_modules/\ntarget/\n").expect("write gitignore");
        fs::create_dir_all(main_dir.join("src")).expect("mkdir src");
        fs::write(main_dir.join("src/lib.rs"), "pub fn v() -> i32 { 0 }\n").expect("write lib.rs");
        fs::write(main_dir.join("README.md"), "# Initial\n").expect("write readme");
        git_ok(&main_dir, &["add", "."]).await;
        git_ok(&main_dir, &["commit", "-m", "initial"]).await;

        let wt_str = wt_dir.to_string_lossy().to_string();
        git_ok(
            &main_dir,
            &["worktree", "add", "-b", "feat/cp", &wt_str, "main"],
        )
        .await;

        (tmp, main_dir, wt_dir)
    }

    #[tokio::test]
    async fn main_repository_is_ineligible_and_writes_no_capture_index() {
        let (_tmp, main_dir, _wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let main_str = main_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &main_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        let captured =
            capture_pre_turn_checkpoint(&db.conn, conv_id, Some("s1"), 0, &main_str)
                .await
                .expect("main repo no-op");
        assert!(captured.is_none());

        let preview = preview_checkpoint_restore(
            &db.conn,
            conv_id,
            folder_id,
            &main_str,
            Some("s1"),
            0,
            false,
        )
        .await
        .expect("preview");
        assert!(!preview.eligible);
        assert!(!preview.available);
        assert_eq!(preview.reason.as_deref(), Some("not_linked_worktree"));
        assert!(!main_dir
            .join(".git")
            .join(format!("codeg-checkpoint-index-{conv_id}"))
            .exists());
    }

    #[tokio::test]
    async fn exclusive_worktree_captures_restores_and_preserves_gitignored_caches() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &wt_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        // Turn 0 modifies lib.rs and adds an untracked note (plus bracket path) before Turn 1 starts.
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 1 }\n").expect("turn 0 edit");
        fs::write(wt_dir.join("notes.txt"), "kept from turn 0\n").expect("turn 0 untracked");
        fs::create_dir_all(wt_dir.join("src/app/[slug]")).expect("mkdir bracket route");
        fs::write(
            wt_dir.join("src/app/[slug]/route.ts"),
            "export const v = 1;\n",
        )
        .expect("write bracket route");
        fs::create_dir_all(wt_dir.join("node_modules/pkg")).expect("mkdir node_modules");
        fs::write(
            wt_dir.join("node_modules/pkg/index.js"),
            "module.exports = 42;\n",
        )
        .expect("write ignored cache");

        // Capture Turn 1 pre-turn baseline.
        let t1_pre = capture_pre_turn_checkpoint(&db.conn, conv_id, Some("sess-a"), 1, &wt_str)
            .await
            .expect("capture t1")
            .expect("linked worktree");
        assert_eq!(t1_pre.len(), 40);

        // Agent Turn 1 modifies lib.rs + bracket route, deletes README.md, adds a new untracked file,
        // stages a new file in real `.git/index`, and updates gitignored cache.
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 2 }\n").expect("t1 edit");
        fs::write(
            wt_dir.join("src/app/[slug]/route.ts"),
            "export const v = 2;\n",
        )
        .expect("t1 bracket edit");
        fs::remove_file(wt_dir.join("README.md")).expect("t1 delete readme");
        fs::create_dir_all(wt_dir.join("src/extra")).expect("mkdir extra");
        fs::write(wt_dir.join("src/extra/new.rs"), "// created in turn 1\n").expect("t1 new");
        fs::write(wt_dir.join("src/staged_later.rs"), "// staged in turn 1\n")
            .expect("t1 staged");
        git_ok(&wt_dir, &["add", "src/staged_later.rs"]).await;
        fs::write(
            wt_dir.join("node_modules/pkg/index.js"),
            "module.exports = 99;\n",
        )
        .expect("update ignored cache");

        capture_post_turn_checkpoint(&db.conn, conv_id, Some("sess-a"), &wt_str)
            .await
            .expect("post turn")
            .expect("post tree");

        // Preview restore to Turn 1 pre-turn baseline.
        let preview = preview_checkpoint_restore(
            &db.conn,
            conv_id,
            folder_id,
            &wt_str,
            Some("sess-a"),
            1,
            false,
        )
        .await
        .expect("preview");
        assert!(preview.eligible);
        assert!(preview.available);
        assert_eq!(preview.changed_files_count, 5); // lib.rs, [slug]/route.ts, README.md, extra/new.rs, staged_later.rs
        assert_eq!(preview.restored_or_modified_count, 3); // lib.rs + [slug]/route.ts + README.md
        assert_eq!(preview.removed_files_count, 2); // extra/new.rs + staged_later.rs
        assert!(!preview.has_external_changes_since_last_turn);

        // User makes a manual edit after Turn 1 -> preview flags external changes.
        fs::write(wt_dir.join("manual.txt"), "user scratch\n").expect("manual edit");
        let preview_dirty = preview_checkpoint_restore(
            &db.conn,
            conv_id,
            folder_id,
            &wt_str,
            Some("sess-a"),
            1,
            false,
        )
        .await
        .expect("preview dirty");
        assert!(preview_dirty.has_external_changes_since_last_turn);
        assert_eq!(preview_dirty.changed_files_count, 6);

        // Shared worktree refuses preview.
        let shared = preview_checkpoint_restore(
            &db.conn,
            conv_id,
            folder_id,
            &wt_str,
            Some("sess-a"),
            1,
            true,
        )
        .await
        .expect("shared preview");
        assert!(!shared.eligible);
        assert_eq!(shared.reason.as_deref(), Some("shared_worktree"));

        // Execute restore onto branched session `sess-b`.
        let prepared = prepare_checkpoint_restore(&db.conn, conv_id, Some("sess-a"), 1, &wt_str)
            .await
            .expect("prepare");
        execute_checkpoint_restore(&db.conn, &prepared, Some("sess-b"))
            .await
            .expect("restore");

        assert_eq!(
            fs::read_to_string(wt_dir.join("src/lib.rs")).expect("lib.rs"),
            "pub fn v() -> i32 { 1 }\n"
        );
        assert_eq!(
            fs::read_to_string(wt_dir.join("README.md")).expect("README.md"),
            "# Initial\n"
        );
        assert_eq!(
            fs::read_to_string(wt_dir.join("notes.txt")).expect("notes.txt"),
            "kept from turn 0\n"
        );
        assert_eq!(
            fs::read_to_string(wt_dir.join("src/app/[slug]/route.ts")).expect("bracket route"),
            "export const v = 1;\n"
        );
        assert!(!wt_dir.join("src/extra/new.rs").exists());
        assert!(!wt_dir.join("src/extra").exists(), "empty dir pruned");
        assert!(!wt_dir.join("src/staged_later.rs").exists());
        assert!(!wt_dir.join("manual.txt").exists());
        // Gitignored directory must remain completely untouched!
        assert_eq!(
            fs::read_to_string(wt_dir.join("node_modules/pkg/index.js")).expect("ignored"),
            "module.exports = 99;\n"
        );
        // Safety backup ref exists and points to pre-restore state containing `manual.txt`.
        let safety_ref = checkpoint_ref_name(conv_id, SAFETY_REF_SLUG);
        let safety_manual = run_git_trimmed_ok(
            &wt_str,
            &["show", &format!("{safety_ref}:manual.txt")],
        )
        .await
        .expect("manual.txt preserved in safety-latest ref");
        assert_eq!(safety_manual, "user scratch");

        // Cleanup removes metadata, capture index, and all refs/codeg/checkpoints/<conv_id>/* refs.
        cleanup_conversation_checkpoints(&db.conn, conv_id, Some(&wt_str)).await;
        assert!(
            conversation_checkpoint_service::load_store(&db.conn, conv_id)
                .await
                .expect("load after cleanup")
                .is_none()
        );
        let remaining_refs = run_git_trimmed_ok(
            &wt_str,
            &[
                "for-each-ref",
                "--format=%(refname)",
                &checkpoint_ref_prefix(conv_id),
            ],
        )
        .await;
        assert!(remaining_refs.is_none());
    }

    #[tokio::test]
    async fn a_shared_object_store_does_not_authorize_a_different_worktree() {
        let (_tmp, main, wt) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let path = wt.to_string_lossy();
        let folder = seed_folder(&db, &path).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        capture_pre_turn_checkpoint(&db.conn, conv, Some("s"), 0, &path)
            .await
            .expect("checkpoint");
        let mut prepared = prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &path)
            .await
            .expect("prepare in original worktree");
        let other = main.with_file_name("wt-other");
        let dest = other.to_string_lossy();
        git_ok(&main, &["worktree", "add", "--detach", &dest, "main"]).await;
        let second = seed_folder(&db, &dest).await;
        assert!(tree_exists_in_git(&dest, &prepared.target_tree_oid).await);
        let other_dir = git_repo::git_dir(&dest).await.expect("other git dir");
        worktree_id(&other_dir, true).expect("other identity");
        let preview = preview_checkpoint_restore(
            &db.conn, conv, second, &dest, Some("s"), 0, false,
        ).await.expect("preview");
        assert!(!preview.available);
        assert!(prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &dest).await.is_err());
        fs::write(other.join("exclusive.txt"), "local").expect("write in B");
        prepared.worktree_root = dest.to_string();
        prepared.git_dir_path = other_dir;
        assert!(apply_checkpoint_restore_to_worktree(&prepared).await.is_err());
        assert!(other.join("exclusive.txt").exists());

        let mut store = conversation_checkpoint_service::load_store(&db.conn, conv)
            .await.expect("load").expect("store");
        store.entries[0].worktree_id = None;
        conversation_checkpoint_service::save_store_conn(&db.conn, conv, &store)
            .await.expect("legacy record");
        assert!(prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &path).await.is_err());
    }

    #[tokio::test]
    async fn preview_rejects_later_edits_and_does_not_leak_scratch_sidecars() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let path = wt.to_string_lossy();
        let folder = seed_folder(&db, &path).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        capture_pre_turn_checkpoint(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("capture");
        let mut prepared = prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("prepare");
        let preview = preview_checkpoint_restore(&db.conn, conv, folder, &path, Some("s"), 0, false)
            .await.expect("preview");
        assert!(preview.preview_token.is_some());
        assert_eq!(preview.changed_files_count, 0);
        prepared.expected_preview_token = preview.preview_token;
        fs::write(wt.join("new.txt"), "manual").expect("manual edit");
        let error = apply_checkpoint_restore_to_worktree(&prepared).await.expect_err("stale");
        assert!(is_stale_preview(&error));
        assert!(wt.join("new.txt").exists());
        let updated = preview_checkpoint_restore(&db.conn, conv, folder, &path, Some("s"), 0, false)
            .await.expect("new preview");
        prepared.expected_preview_token = updated.preview_token;
        apply_checkpoint_restore_to_worktree(&prepared).await.expect("fresh token");
        assert!(!wt.join("new.txt").exists());
        assert!(!fs::read_dir(&prepared.git_dir_path).expect("git dir").flatten().any(|e| {
            e.file_name().to_string_lossy().starts_with("codeg-diff-index-")
        }));
    }

    #[tokio::test]
    async fn capture_rechecks_newly_ignored_and_growing_untracked_files() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let root = wt.to_string_lossy();
        let dir = git_repo::git_dir(&root).await.expect("dir");
        let index = capture_index_path(&dir, 1);
        for name in ["debug.log", "growing.bin", "staged.bin"] {
            fs::write(wt.join(name), b"small").expect("small file");
        }
        let first = refresh_capture_index_to_tree_with_limit(&root, &dir, &index, 16)
            .await.expect("initial capture");
        fs::write(wt.join(".gitignore"), "debug.log\n").expect("ignore");
        fs::write(wt.join("debug.log"), "local").expect("ignored");
        fs::write(wt.join("growing.bin"), [0; 32]).expect("large file");
        fs::write(wt.join("staged.bin"), [1; 32]).expect("staged file");
        git_ok(&wt, &["add", "staged.bin"]).await;
        let second = refresh_capture_index_to_tree_with_limit(&root, &dir, &index, 16)
            .await.expect("new capture");
        let changes = diff_trees(&root, &first, &second).await.expect("diff");
        assert_eq!(changes.to_remove, vec!["debug.log", "growing.bin"]);
        assert!(changes.to_restore_or_modify.iter().any(|p| p == "staged.bin"));
    }

    #[tokio::test]
    async fn ignored_destinations_cannot_be_overwritten_even_after_preview() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let path = wt.to_string_lossy();
        let folder = seed_folder(&db, &path).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        let log = wt.join("cached.log");
        fs::write(&log, "old").expect("small untracked");
        capture_pre_turn_checkpoint(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("capture");
        fs::remove_file(&log).expect("remove");
        let preview = preview_checkpoint_restore(&db.conn, conv, folder, &path, Some("s"), 0, false)
            .await.expect("preview");
        let mut prepared = prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("prepare");
        prepared.expected_preview_token = preview.preview_token;
        // info/exclude changes the exclusion rules without changing either tree.
        let common = prepared.git_dir_path.parent().unwrap().parent().unwrap();
        fs::create_dir_all(common.join("info")).expect("info");
        fs::write(common.join("info/exclude"), "cached.log\n").expect("exclude");
        fs::write(&log, "local").expect("newly ignored");
        let error = apply_checkpoint_restore_to_worktree(&prepared).await.expect_err("stale");
        assert!(is_stale_preview(&error));
        assert_eq!(fs::read_to_string(log).expect("untouched"), "local");
    }

    #[tokio::test]
    async fn rollback_preserves_files_saved_while_waiting_for_the_agent() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let root = wt.to_string_lossy();
        let folder = seed_folder(&db, &root).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        let readme = wt.join("README.md");
        let added = wt.join("added.txt");
        let removed = wt.join("removed.txt");
        fs::write(&added, "restored").unwrap();
        capture_pre_turn_checkpoint(&db.conn, conv, Some("s"), 0, &root)
            .await
            .unwrap();
        fs::remove_file(&added).unwrap();
        fs::write(&readme, "before restore").unwrap();
        fs::write(&removed, "original").unwrap();
        let prepared = prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &root)
            .await
            .unwrap();
        let applied = apply_checkpoint_restore_to_worktree(&prepared).await.unwrap();

        // A same-size overwrite, a path the rollback would delete, and a
        // recreated ignored file must all stop rollback before its first write.
        fs::write(&readme, "# Revised\n").unwrap();
        assert!(rollback_applied_checkpoint_restore(&applied).await.is_err());
        assert_eq!(fs::read_to_string(&readme).unwrap(), "# Revised\n");
        assert_eq!(fs::read_to_string(&added).unwrap(), "restored");
        fs::write(&readme, "# Initial\n").unwrap();
        fs::write(&added, "new edit").unwrap();
        assert!(rollback_applied_checkpoint_restore(&applied).await.is_err());
        assert_eq!(fs::read_to_string(&added).unwrap(), "new edit");
        fs::write(&added, "restored").unwrap();
        fs::write(wt.join(".gitignore"), "removed.txt\n").unwrap();
        fs::write(&removed, "user saved").unwrap();
        assert!(rollback_applied_checkpoint_restore(&applied).await.is_err());
        assert_eq!(fs::read_to_string(&removed).unwrap(), "user saved");
        fs::remove_file(&removed).unwrap();
        rollback_applied_checkpoint_restore(&applied).await.unwrap();
        assert_eq!(fs::read_to_string(&removed).unwrap(), "original");
        assert_eq!(fs::read_to_string(&readme).unwrap(), "before restore");
        assert!(!added.exists());
        assert_eq!(fs::read_to_string(wt.join(".gitignore")).unwrap(), "removed.txt\n");
    }

    #[tokio::test]
    async fn untracking_an_ignored_head_file_evicts_it_from_warm_and_cold_captures() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let root = wt.to_string_lossy();
        let dir = git_repo::git_dir(&root).await.unwrap();
        let warm = capture_index_path(&dir, 1);
        refresh_capture_index_to_tree(&root, &dir, &warm).await.unwrap();
        git_ok(&wt, &["rm", "--cached", "README.md"]).await;
        fs::write(wt.join(".gitignore"), "README.md\n").unwrap();
        fs::write(wt.join("README.md"), "local only").unwrap();
        for index in [warm, capture_index_path(&dir, 2)] {
            let tree = refresh_capture_index_to_tree(&root, &dir, &index).await.unwrap();
            assert!(read_exact_tree_entries(&root, &tree, &["README.md".to_owned()])
                .await
                .unwrap()
                .is_empty());
        }
        assert_eq!(fs::read_to_string(wt.join("README.md")).unwrap(), "local only");
    }

    #[tokio::test]
    async fn external_index_lock_blocks_restore_and_staged_entries_round_trip() {
        let (_tmp, _main, wt) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let path = wt.to_string_lossy();
        let folder = seed_folder(&db, &path).await;
        let conv = seed_conversation(&db, folder, AgentType::Codex).await;
        capture_pre_turn_checkpoint(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("capture");
        let prepared = prepare_checkpoint_restore(&db.conn, conv, Some("s"), 0, &path)
            .await.expect("prepare");
        let file = wt.join("README.md");
        fs::write(&file, "staged").expect("stage");
        git_ok(&wt, &["add", "README.md"]).await;
        fs::write(&file, "manual").expect("edit");
        let lock = prepared.git_dir_path.join("index.lock");
        fs::write(&lock, "external").expect("acquire other lock");
        assert!(apply_checkpoint_restore_to_worktree(&prepared).await.is_err());
        assert_eq!(fs::read_to_string(&lock).expect("lock"), "external");
        assert_eq!(fs::read_to_string(&file).expect("file"), "manual");
        fs::remove_file(&lock).expect("release lock");
        let applied = apply_checkpoint_restore_to_worktree(&prepared).await.expect("apply");
        assert_eq!(run_git_trimmed_ok(&path, &["show", ":README.md"]).await.as_deref(), Some("# Initial"));
        rollback_applied_checkpoint_restore(&applied).await.expect("rollback");
        assert_eq!(fs::read_to_string(&file).expect("file"), "manual");
        assert_eq!(run_git_trimmed_ok(&path, &["show", ":README.md"]).await.as_deref(), Some("staged"));
        assert!(!lock.exists());
    }

    #[tokio::test]
    async fn newly_committed_large_tracked_files_are_preserved_while_large_untracked_are_skipped() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let wt_root = resolve_worktree_toplevel(&wt_str).await.expect("toplevel");
        let git_dir_path = git_repo::git_dir(&wt_root).await.expect("git dir");
        let idx_path = capture_index_path(&git_dir_path, 901);

        // Initial capture seeds the persistent capture index.
        let t0 = refresh_capture_index_to_tree_with_limit(&wt_root, &git_dir_path, &idx_path, 64)
            .await
            .expect("initial capture");
        assert_eq!(t0.len(), 40);

        // Commit a tracked asset larger than the 64-byte untracked limit, and also
        // create an untracked dump larger than 64 bytes.
        let large_tracked = "T".repeat(256);
        let large_untracked = "U".repeat(256);
        fs::create_dir_all(wt_dir.join("assets")).expect("mkdir assets");
        fs::write(wt_dir.join("assets/tracked.bin"), &large_tracked).expect("write tracked");
        git_ok(&wt_dir, &["add", "assets/tracked.bin"]).await;
        git_ok(&wt_dir, &["commit", "-m", "add large tracked asset"]).await;
        fs::write(wt_dir.join("untracked_dump.bin"), &large_untracked).expect("write untracked");

        let t1 = refresh_capture_index_to_tree_with_limit(&wt_root, &git_dir_path, &idx_path, 64)
            .await
            .expect("post-commit capture");
        assert_ne!(t0, t1);

        let tracked_in_tree =
            run_git_trimmed_ok(&wt_root, &["show", &format!("{t1}:assets/tracked.bin")])
                .await
                .expect("newly committed large tracked file must be included in checkpoint tree");
        assert_eq!(tracked_in_tree, large_tracked);
        assert!(
            run_git_trimmed_ok(&wt_root, &["show", &format!("{t1}:untracked_dump.bin")])
                .await
                .is_none(),
            "oversized untracked file must still be excluded"
        );
    }

    #[tokio::test]
    async fn restore_backs_up_excluded_oversized_destination_file_and_supports_rollback() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &wt_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        // Turn 0: small untracked file `payload.bin` (3 bytes) is captured.
        fs::write(wt_dir.join("payload.bin"), b"abc").expect("write small payload");
        capture_pre_turn_checkpoint(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("capture turn 0");

        // Turn 1 deletes `payload.bin` so the persistent capture index drops it.
        fs::remove_file(wt_dir.join("payload.bin")).expect("remove small payload");
        capture_post_turn_checkpoint(&db.conn, conv_id, Some("s1"), &wt_str)
            .await
            .expect("post turn 0");

        // User recreates `payload.bin` as 10 MiB + 1 byte (excluded by automatic capture).
        let big_len = (MAX_UNTRACKED_CHECKPOINT_FILE_BYTES as usize) + 1;
        let big_bytes = vec![b'Z'; big_len];
        fs::write(wt_dir.join("payload.bin"), &big_bytes).expect("write oversized payload");

        let prepared = prepare_checkpoint_restore(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("prepare");
        let applied = apply_checkpoint_restore_to_worktree(&prepared)
            .await
            .expect("apply restore");
        assert!(applied.modified_disk);
        assert_eq!(fs::read(wt_dir.join("payload.bin")).expect("read restored"), b"abc");

        // `safety-latest` MUST hold the full 10 MiB + 1 byte original contents.
        let safety_ref = checkpoint_ref_name(conv_id, SAFETY_REF_SLUG);
        let size_out = run_git_trimmed_ok(
            &wt_str,
            &["cat-file", "-s", &format!("{safety_ref}:payload.bin")],
        )
        .await
        .expect("oversized file must be backed up in safety-latest");
        assert_eq!(size_out.parse::<usize>().expect("size"), big_len);

        // Rolling back recovers the exact 10 MiB + 1 byte file on disk.
        rollback_applied_checkpoint_restore(&applied)
            .await
            .expect("rollback");
        assert_eq!(
            fs::metadata(wt_dir.join("payload.bin")).expect("meta").len() as usize,
            big_len
        );
    }

    #[tokio::test]
    async fn restore_refuses_when_file_became_directory_containing_ignored_files() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &wt_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        fs::write(
            wt_dir.join(".gitignore"),
            "node_modules/\ntarget/\n*.ignored\n",
        )
        .expect("gitignore");
        fs::write(wt_dir.join("config"), "v1\n").expect("write config file");
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 1 }\n").expect("edit lib.rs");
        capture_pre_turn_checkpoint(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("capture");

        // Later, `config` becomes a directory holding a gitignored secret, and `src/lib.rs` changes.
        fs::remove_file(wt_dir.join("config")).expect("remove config file");
        fs::create_dir_all(wt_dir.join("config/nested")).expect("mkdir config");
        fs::write(wt_dir.join("config/nested/secret.ignored"), "DO_NOT_DELETE\n")
            .expect("write ignored secret");
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 2 }\n").expect("edit lib.rs");

        let prepared = prepare_checkpoint_restore(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("prepare");
        let err = apply_checkpoint_restore_to_worktree(&prepared)
            .await
            .expect_err("restore must refuse rather than delete ignored dir contents");
        let detail = err.detail.as_deref().unwrap_or("");
        assert!(
            detail.contains("secret.ignored"),
            "unexpected error: {err} ({detail})"
        );

        // Both the ignored file AND unrelated worktree files must be completely untouched.
        assert_eq!(
            fs::read_to_string(wt_dir.join("config/nested/secret.ignored")).expect("secret intact"),
            "DO_NOT_DELETE\n"
        );
        assert_eq!(
            fs::read_to_string(wt_dir.join("src/lib.rs")).expect("lib.rs untouched"),
            "pub fn v() -> i32 { 2 }\n"
        );
    }

    #[tokio::test]
    async fn zero_diff_and_partial_restore_preserve_untouched_staged_index_entries() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &wt_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        capture_pre_turn_checkpoint(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("capture");

        // Stage an edit to `README.md` in `.git/index`, then restore `README.md` on disk
        // back to `# Initial\n` so disk has ZERO diff against Turn 0 while `.git/index` has a staged version.
        fs::write(wt_dir.join("README.md"), "# Staged only\n").expect("write staged readme");
        git_ok(&wt_dir, &["add", "README.md"]).await;
        fs::write(wt_dir.join("README.md"), "# Initial\n").expect("restore disk readme");

        let prepared = prepare_checkpoint_restore(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("prepare zero-diff");
        let applied = apply_checkpoint_restore_to_worktree(&prepared)
            .await
            .expect("zero-diff restore");
        assert!(!applied.modified_disk);
        let staged_readme = run_git_trimmed_ok(&wt_str, &["show", ":README.md"])
            .await
            .expect("staged README.md must remain intact");
        assert_eq!(staged_readme, "# Staged only");

        // Now modify ONLY `src/lib.rs` on disk and restore Turn 0:
        // `src/lib.rs` is restored, while untouched staged `README.md` stays staged!
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 99 }\n").expect("dirty lib.rs");
        let applied_partial = apply_checkpoint_restore_to_worktree(&prepared)
            .await
            .expect("partial restore");
        assert!(applied_partial.modified_disk);
        assert_eq!(
            fs::read_to_string(wt_dir.join("src/lib.rs")).expect("restored lib.rs"),
            "pub fn v() -> i32 { 0 }\n"
        );
        let still_staged_readme = run_git_trimmed_ok(&wt_str, &["show", ":README.md"])
            .await
            .expect("untouched staged README.md must survive partial restore");
        assert_eq!(still_staged_readme, "# Staged only");
    }

    #[tokio::test]
    async fn restore_refuses_when_touched_path_has_unresolved_merge_conflicts() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let db = fresh_in_memory_db().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &wt_str).await;
        let conv_id = seed_conversation(&db, folder_id, AgentType::Codex).await;

        capture_pre_turn_checkpoint(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("capture turn 0");

        // Create a side branch modifying `src/lib.rs`, then a conflicting commit on `feat/cp`.
        git_ok(&wt_dir, &["checkout", "-b", "side-conflict"]).await;
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 10 }\n").expect("side edit");
        git_ok(&wt_dir, &["add", "src/lib.rs"]).await;
        git_ok(&wt_dir, &["commit", "-m", "side change"]).await;

        git_ok(&wt_dir, &["checkout", "feat/cp"]).await;
        fs::write(wt_dir.join("src/lib.rs"), "pub fn v() -> i32 { 20 }\n").expect("main edit");
        git_ok(&wt_dir, &["add", "src/lib.rs"]).await;
        git_ok(&wt_dir, &["commit", "-m", "feat change"]).await;

        let merge_out = crate::process::tokio_command("git")
            .args(["merge", "side-conflict"])
            .current_dir(&wt_dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .await
            .expect("spawn git merge");
        assert!(!merge_out.status.success(), "merge should conflict");
        let unmerged_before = run_git_trimmed_ok(&wt_str, &["ls-files", "--unmerged", "src/lib.rs"])
            .await
            .expect("src/lib.rs must have unmerged conflict stages");
        let conflict_disk_before = fs::read_to_string(wt_dir.join("src/lib.rs")).expect("disk");

        let prepared = prepare_checkpoint_restore(&db.conn, conv_id, Some("s1"), 0, &wt_str)
            .await
            .expect("prepare");
        let err = apply_checkpoint_restore_to_worktree(&prepared)
            .await
            .expect_err("restore must refuse when touched path has unresolved merge conflicts");
        let detail = err.detail.as_deref().unwrap_or("");
        assert!(
            detail.contains("merge conflicts"),
            "unexpected error: {err} ({detail})"
        );

        let unmerged_after = run_git_trimmed_ok(&wt_str, &["ls-files", "--unmerged", "src/lib.rs"])
            .await
            .expect("unmerged conflict stages must remain intact");
        assert_eq!(unmerged_after, unmerged_before);
        assert_eq!(
            fs::read_to_string(wt_dir.join("src/lib.rs")).expect("disk intact"),
            conflict_disk_before
        );
    }
}
