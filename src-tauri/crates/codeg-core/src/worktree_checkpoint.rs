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
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

use chrono::{DateTime, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};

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
    pub user_index: usize,
    pub checkpoint_id: String,
    pub target_tree_oid: String,
    pub target_commit_oid: String,
    pub worktree_root: String,
    pub git_dir_path: PathBuf,
}

async fn run_git_raw(path: &str, args: &[&str]) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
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

async fn stage_worktree_into_index_once(
    wt_root: &str,
    index_path: &Path,
    extra_head_paths: &[String],
    max_untracked_bytes: u64,
) -> Result<String, AppCommandError> {
    // 1. Update already-indexed paths (both tracked and previously captured
    // untracked files), hitting Git's stat cache for unchanged files.
    // `core.safecrlf=false` ensures capture never aborts with exit status 128 on
    // Windows repositories configured with `core.safecrlf=true` when an agent
    // writes LF files.
    if index_path.exists() {
        let add_u = git_repo::run_git_with_index(
            wt_root,
            index_path,
            &["-c", "core.safecrlf=false", "add", "-u", "--", "."],
        )
        .await?;
        if !add_u.status.success() {
            return Err(git_command_error("add -u", &add_u.stderr));
        }
    }

    // 2. Discover brand-new untracked, non-ignored files relative to `index_path`.
    let ls_out = git_repo::run_git_with_index(
        wt_root,
        index_path,
        &[
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )
    .await?;
    if !ls_out.status.success() {
        return Err(git_command_error("ls-files --others", &ls_out.stderr));
    }

    let wt_root_path = Path::new(wt_root);
    let mut to_stage: Vec<String> = Vec::new();

    // Newly tracked paths committed to `HEAD` since the capture index was last
    // updated must be preserved regardless of the untracked file size limit or
    // heavy-untracked-directory heuristics (their blobs are already in Git).
    for raw_rel in extra_head_paths {
        let rel = raw_rel.trim_end_matches('/');
        if !is_safe_worktree_rel_path(rel) || has_intermediate_symlink_ancestor(wt_root_path, rel) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(wt_root_path.join(rel)) else {
            continue;
        };
        let ft = meta.file_type();
        if ft.is_file() || ft.is_symlink() {
            to_stage.push(rel.to_string());
        }
    }

    for raw_rel in String::from_utf8_lossy(&ls_out.stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
    {
        let rel = raw_rel.trim_end_matches('/');
        if !is_safe_worktree_rel_path(rel) || is_excluded_heavy_untracked_dir(rel) {
            continue;
        }
        if has_intermediate_symlink_ancestor(wt_root_path, rel) {
            continue;
        }
        let full = wt_root_path.join(rel);
        let Ok(meta) = fs::symlink_metadata(&full) else {
            continue;
        };
        let ft = meta.file_type();
        if ft.is_dir() {
            // Skip nested git repositories / gitlinks (`sub/.git`).
            continue;
        }
        if ft.is_file() && meta.len() > max_untracked_bytes {
            continue;
        }
        if ft.is_file() || ft.is_symlink() {
            to_stage.push(rel.to_string());
        }
    }
    to_stage.sort();
    to_stage.dedup();

    for chunk in to_stage.chunks(PATHSPEC_BATCH_SIZE) {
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

async fn collect_head_added_paths_if_changed(
    wt_root: &str,
    index_path: &Path,
    current_head: Option<&str>,
) -> Vec<String> {
    let Some(curr) = current_head else {
        return Vec::new();
    };
    let mut sidecar = PathBuf::from(index_path.as_os_str());
    let mut os = sidecar.into_os_string();
    os.push(".head");
    sidecar = PathBuf::from(os);

    let prev = fs::read_to_string(&sidecar)
        .ok()
        .map(|s| s.trim().to_string());
    if prev.as_deref() == Some(curr) {
        return Vec::new();
    }

    let out = if let Some(ref old) = prev.filter(|s| !s.is_empty()) {
        run_git_raw(
            wt_root,
            &[
                "-c",
                "core.quotePath=false",
                "diff-tree",
                "-r",
                "--no-commit-id",
                "--diff-filter=ACMRT",
                "--name-only",
                "-z",
                old,
                curr,
            ],
        )
        .await
        .ok()
        .filter(|o| o.status.success())
    } else {
        None
    };

    let out = match out {
        Some(o) => Some(o),
        None => run_git_raw(
            wt_root,
            &[
                "-c",
                "core.quotePath=false",
                "ls-tree",
                "-r",
                "--name-only",
                "-z",
                curr,
            ],
        )
        .await
        .ok()
        .filter(|o| o.status.success()),
    };

    let Some(out) = out else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn record_index_head_sidecar(index_path: &Path, current_head: Option<&str>) {
    if let Some(curr) = current_head {
        let mut os = index_path.as_os_str().to_os_string();
        os.push(".head");
        let sidecar = PathBuf::from(os);
        let prev = fs::read_to_string(&sidecar).ok();
        if prev.as_deref().map(str::trim) != Some(curr) {
            let _ = fs::write(&sidecar, format!("{curr}\n"));
        }
    }
}

/// Ensure `index_path` exists (seeding from `<git_dir>/index` for warm stat
/// cache on first run), refresh it to match the current worktree, and return
/// the resulting Git `tree_oid`. Self-heals from `HEAD` if `index_path` had
/// unmerged conflict stages or corruption.
async fn refresh_capture_index_to_tree(
    wt_root: &str,
    git_dir_path: &Path,
    index_path: &Path,
    persist_head_sidecar: bool,
) -> Result<String, AppCommandError> {
    refresh_capture_index_to_tree_with_limit(
        wt_root,
        git_dir_path,
        index_path,
        persist_head_sidecar,
        MAX_UNTRACKED_CHECKPOINT_FILE_BYTES,
    )
    .await
}

async fn refresh_capture_index_to_tree_with_limit(
    wt_root: &str,
    git_dir_path: &Path,
    index_path: &Path,
    persist_head_sidecar: bool,
    max_untracked_bytes: u64,
) -> Result<String, AppCommandError> {
    let head_oid =
        run_git_trimmed_ok(wt_root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]).await;

    let freshly_seeded = !index_path.exists();
    if freshly_seeded {
        let real_index = git_dir_path.join("index");
        if !real_index.exists() || copy_index_preserving_mtime(&real_index, index_path).is_err() {
            seed_index_clean_from_head(wt_root, index_path, head_oid.as_deref()).await?;
        }
    }

    let extra_head_paths = if freshly_seeded {
        Vec::new()
    } else {
        collect_head_added_paths_if_changed(wt_root, index_path, head_oid.as_deref()).await
    };

    let tree_oid = match stage_worktree_into_index_once(
        wt_root,
        index_path,
        &extra_head_paths,
        max_untracked_bytes,
    )
    .await
    {
        Ok(tree_oid) => tree_oid,
        Err(first_err) => {
            tracing::debug!(
                target: "codeg_lib::worktree_checkpoint",
                worktree = %wt_root,
                error = %first_err,
                "re-seeding capture index from HEAD after staging/write-tree failure"
            );
            seed_index_clean_from_head(wt_root, index_path, head_oid.as_deref()).await?;
            stage_worktree_into_index_once(wt_root, index_path, &[], max_untracked_bytes).await?
        }
    };

    if persist_head_sidecar {
        record_index_head_sidecar(index_path, head_oid.as_deref());
    }
    Ok(tree_oid)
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
        let mut p_head = persistent.as_os_str().to_os_string();
        p_head.push(".head");
        let p_head = PathBuf::from(p_head);
        if let Ok(head_txt) = fs::read_to_string(&p_head) {
            let mut s_head = scratch.path.as_os_str().to_os_string();
            s_head.push(".head");
            let _ = fs::write(PathBuf::from(s_head), head_txt);
        }
    } else if real_index.exists() {
        let _ = copy_index_preserving_mtime(&real_index, &scratch.path);
    }
    refresh_capture_index_to_tree(wt_root, git_dir_path, &scratch.path, false).await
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
            'A' | 'M' | 'T' => summary.to_restore_or_modify.push(path.to_string()),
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

    let idx_path = capture_index_path(&git_dir_path, conversation_id);
    let tree_oid = refresh_capture_index_to_tree(&wt_root, &git_dir_path, &idx_path, true).await?;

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
    let tree_oid = refresh_capture_index_to_tree(&wt_root, &git_dir_path, &idx_path, true).await?;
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
    if conversation_checkpoint_service::has_other_in_progress_root_conversation(
        db_conn,
        folder_id,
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

    let current_tree_oid =
        compute_readonly_worktree_tree(&wt_root, &git_dir_path, conversation_id).await?;
    let diff = diff_trees(&wt_root, &current_tree_oid, &record.pre_turn_tree_oid).await?;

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
    let other_conv_touched = conversation_checkpoint_service::has_other_root_conversation_updated_since(
        db_conn,
        folder_id,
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
        .ok()
        .flatten();
    let record = conversation_checkpoint_service::resolve_pre_turn_checkpoint(
        &store,
        branch_tree.as_ref(),
        current_external_id,
        user_index,
    )
    .ok_or_else(|| "checkpoint_unavailable".to_string())?;

    if !tree_exists_in_git(&wt_root, &record.pre_turn_tree_oid).await {
        return Err("checkpoint_unavailable".to_string());
    }

    Ok(PreparedCheckpointRestore {
        conversation_id,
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

fn remove_worktree_leaf(wt_root: &Path, rel: &str) -> Result<(), AppCommandError> {
    if !is_safe_worktree_rel_path(rel) || has_intermediate_symlink_ancestor(wt_root, rel) {
        return Ok(());
    }
    let full = wt_root.join(rel);
    match fs::symlink_metadata(&full) {
        Ok(meta) => {
            let ft = meta.file_type();
            if ft.is_file() || ft.is_symlink() {
                fs::remove_file(&full).map_err(AppCommandError::io)?;
                prune_empty_parent_dirs(wt_root, rel);
            } else if ft.is_dir() {
                // On Windows a directory junction may report `is_dir() && is_symlink()`,
                // handled above; for an empty regular directory, `remove_dir` is safe.
                let _ = fs::remove_dir(&full);
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppCommandError::io(e)),
    }
}

/// Phase-2 execution: saves a recoverable `safety-latest` snapshot ref, restores
/// tracked and checkpointed non-ignored files to `prepared.target_tree_oid`
/// without touching `.gitignore`d directories (`node_modules/`, `target/`),
/// refreshes both the real `.git/index` and the conversation's persistent
/// capture index, and records the baseline on `new_external_id` when branching.
#[codeg_macros::boxed_async]
pub async fn execute_checkpoint_restore(
    db_conn: &DatabaseConnection,
    prepared: &PreparedCheckpointRestore,
    new_external_id: Option<&str>,
) -> Result<(), AppCommandError> {
    let cp_lock = per_worktree_checkpoint_mutex(&prepared.git_dir_path);
    let _cp_guard = cp_lock.lock().await;
    let commit_lock = git_repo::per_repo_commit_mutex(&prepared.git_dir_path);
    let _commit_guard = commit_lock.lock().await;

    let wt_root = &prepared.worktree_root;
    let wt_root_path = Path::new(wt_root);
    if !tree_exists_in_git(wt_root, &prepared.target_tree_oid).await {
        return Err(AppCommandError::external_command(
            "checkpoint tree missing",
            prepared.target_tree_oid.clone(),
        ));
    }

    // 1. Capture current worktree tree and pin `safety-latest` BEFORE mutating disk.
    let idx_path = capture_index_path(&prepared.git_dir_path, prepared.conversation_id);
    let current_tree_oid =
        refresh_capture_index_to_tree(wt_root, &prepared.git_dir_path, &idx_path, true).await?;
    let safety_msg = format!(
        "codeg pre-restore safety backup conv={} target={}",
        prepared.conversation_id, prepared.checkpoint_id
    );
    write_checkpoint_commit_and_ref(
        wt_root,
        prepared.conversation_id,
        SAFETY_REF_SLUG,
        &current_tree_oid,
        &safety_msg,
    )
    .await?;

    // 2. Apply minimal file delta (`current_tree_oid` -> `target_tree_oid`).
    let diff = diff_trees(wt_root, &current_tree_oid, &prepared.target_tree_oid).await?;

    for rel in &diff.to_remove {
        remove_worktree_leaf(wt_root_path, rel)?;
    }

    if !diff.to_restore_or_modify.is_empty() {
        let restore_scratch = ScratchIndex::empty_in(&prepared.git_dir_path);
        let read_out = git_repo::run_git_with_index(
            wt_root,
            &restore_scratch.path,
            &["read-tree", &prepared.target_tree_oid],
        )
        .await?;
        if !read_out.status.success() {
            return Err(git_command_error("read-tree target", &read_out.stderr));
        }

        let safe_restore_paths: Vec<&String> = diff
            .to_restore_or_modify
            .iter()
            .filter(|rel| {
                is_safe_worktree_rel_path(rel) && !has_intermediate_symlink_ancestor(wt_root_path, rel)
            })
            .collect();

        for rel in &safe_restore_paths {
            let dst = wt_root_path.join(rel.as_str());
            if let Ok(meta) = fs::symlink_metadata(&dst) {
                if meta.file_type().is_symlink() {
                    let _ = fs::remove_file(&dst);
                } else if meta.file_type().is_dir() {
                    // Only remove empty directories blocking a restored file blob.
                    let _ = fs::remove_dir(&dst);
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

    // 3. Re-align the real `.git/index` with `HEAD` so stale staged additions
    // from reverted turns do not linger as `AD` in `git status`.
    let head_oid =
        run_git_trimmed_ok(wt_root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]).await;
    if let Some(ref head) = head_oid {
        let _ = run_git_raw(wt_root, &["read-tree", head]).await;
    } else {
        let _ = run_git_raw(wt_root, &["read-tree", "--empty"]).await;
    }

    // 4. Refresh the persistent capture index to `target_tree_oid` with warm stat cache.
    let read_cap =
        git_repo::run_git_with_index(wt_root, &idx_path, &["read-tree", &prepared.target_tree_oid])
            .await?;
    if read_cap.status.success() {
        let _ = git_repo::run_git_with_index(
            wt_root,
            &idx_path,
            &["update-index", "-q", "--refresh"],
        )
        .await;
    }

    // 5. Record the restored baseline on `new_external_id` so subsequent edits on
    // the new branch also know their exact pre-turn tree.
    if let Some(ext) = new_external_id.map(str::trim).filter(|s| !s.is_empty()) {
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
        )
        .await
        .map_err(AppCommandError::from)?;
        if !evicted.is_empty() {
            delete_checkpoint_refs_by_slugs(wt_root, prepared.conversation_id, &evicted).await;
        }
    }

    Ok(())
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
    async fn newly_committed_large_tracked_files_are_preserved_while_large_untracked_are_skipped() {
        let (_tmp, _main_dir, wt_dir) = setup_main_and_linked_worktree().await;
        let wt_str = wt_dir.to_string_lossy().to_string();
        let wt_root = resolve_worktree_toplevel(&wt_str).await.expect("toplevel");
        let git_dir_path = git_repo::git_dir(&wt_root).await.expect("git dir");
        let idx_path = capture_index_path(&git_dir_path, 901);

        // Initial capture seeds the persistent capture index and `.head` sidecar.
        let t0 = refresh_capture_index_to_tree_with_limit(&wt_root, &git_dir_path, &idx_path, true, 64)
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

        let t1 = refresh_capture_index_to_tree_with_limit(&wt_root, &git_dir_path, &idx_path, true, 64)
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
}
