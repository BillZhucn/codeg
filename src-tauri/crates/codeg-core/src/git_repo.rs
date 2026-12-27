//! Single source of truth for "is this path a git repository?" detection.
//!
//! The check is deliberately strict: the exact path must contain a `.git`
//! entry (directory for regular repos, file for linked worktrees and
//! submodules). We do **not** walk up to ancestors.
//!
//! Rationale: codeg scopes every workspace-facing feature (file tree
//! watcher, git changes panel, log panel) to the directory the user opens.
//! If one code path walks up and another doesn't, the UI falls into a
//! "schizophrenic" state where some panels see a repo and others don't.
//! Keeping the primitive strict forces every consumer onto the same
//! interpretation.
//!
//! Bare repositories are intentionally not supported — they have no working
//! tree, which makes them an unusual target for a workspace-oriented editor.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    ffi::OsStr,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
};

use tokio::io::AsyncWriteExt;

use crate::{app_error::AppCommandError, commands::folders::git_command_error};

/// Returns true when `path` is the root of a git working tree.
///
/// `.git` may be a directory (normal repo) or a file (worktree/submodule
/// pointer). `Path::exists` treats both as present.
pub fn is_git_repo(path: &Path) -> bool {
    path.join(".git").exists()
}

/// The main working tree `path` belongs to, when `path` is a **linked git
/// worktree** (`git worktree add`). `None` for a normal repo, a submodule or
/// other plain gitlink, a worktree of a bare repo, and anything unreadable.
///
/// This reads git's own on-disk pointers rather than spawning `git`, the same
/// way the workspace watcher resolves a worktree's metadata dirs: `<path>/.git`
/// is a FILE holding `gitdir: <private>`, and the private dir carries a
/// `commondir` file pointing at the repository's shared git dir. `commondir` is
/// the linked-worktree signature (a submodule's git dir has none), and for a
/// non-bare repo that shared dir is `<main working tree>/.git`, so its parent is
/// the answer.
///
/// The result is de-verbatimed ([`crate::paths::simplify_verbatim_path`]): it is
/// compared against, and stored as, ordinary user-facing paths, never fed back
/// into a jail check.
pub fn main_worktree_root(path: &Path) -> Option<PathBuf> {
    let dot_git = path.join(".git");
    // A normal repo keeps a `.git` DIRECTORY; only a link has a file.
    if !fs::symlink_metadata(&dot_git).ok()?.file_type().is_file() {
        return None;
    }
    let pointer = fs::read_to_string(&dot_git).ok()?;
    let gitdir = pointer
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|value| !value.is_empty())?;

    let private = PathBuf::from(gitdir);
    let private = if private.is_absolute() {
        private
    } else {
        path.join(private)
    };
    let private = fs::canonicalize(&private).ok()?;

    let commondir = fs::read_to_string(private.join("commondir")).ok()?;
    let commondir = commondir.trim();
    if commondir.is_empty() {
        return None;
    }
    let common = PathBuf::from(commondir);
    let common = if common.is_absolute() {
        common
    } else {
        private.join(common)
    };
    let common = fs::canonicalize(&common).ok()?;

    // Only a non-bare repo keeps its shared git dir at `<root>/.git`. A bare
    // repo's is the repository directory itself, and it has no working tree to
    // group under.
    if common.file_name()? != OsStr::new(".git") {
        return None;
    }
    Some(crate::paths::simplify_verbatim_path(common.parent()?))
}

/// Preflight guard for git commands. Short-circuits with a typed error code
/// when the target path is not a git working tree, so callers avoid locale-
/// dependent stderr parsing for the most common "wrong folder" failure.
pub fn ensure_git_repo(path: &str) -> Result<(), AppCommandError> {
    let root = Path::new(path);

    let root_meta = fs::metadata(root).map_err(|err| match err.kind() {
        ErrorKind::NotFound => {
            AppCommandError::not_found(format!("Workspace path does not exist: {path}"))
        }
        ErrorKind::PermissionDenied => {
            AppCommandError::permission_denied(format!("Cannot access workspace path: {path}"))
                .with_detail(err.to_string())
        }
        _ => AppCommandError::io(err)
            .with_detail(format!("Failed to inspect workspace path: {path}")),
    })?;

    if !root_meta.is_dir() {
        return Err(AppCommandError::invalid_input(format!(
            "Workspace path is not a directory: {path}"
        )));
    }

    let git_path = root.join(".git");
    match fs::metadata(&git_path) {
        Ok(_) => Ok(()),
        Err(err) => match err.kind() {
            ErrorKind::NotFound => Err(AppCommandError::not_a_git_repository(format!(
                "Not a Git repository: {path}"
            ))),
            ErrorKind::PermissionDenied => Err(AppCommandError::permission_denied(format!(
                "Cannot access Git metadata: {}",
                git_path.display()
            ))
            .with_detail(err.to_string())),
            _ => Err(AppCommandError::io(err).with_detail(format!(
                "Failed to inspect Git metadata: {}",
                git_path.display()
            ))),
        },
    }
}

/// Build a fake linked-worktree layout under `root`, returning
/// `(main_working_tree, linked_worktree)`. Mirrors what real git writes:
/// `<wt>/.git` is a FILE pointing at a private dir under
/// `<main>/.git/worktrees/`, which carries a `commondir` file pointing back at
/// the shared `.git`. Shared with the import tests, which need the same layout
/// on disk to exercise the folder-parent decision, and (through `test-utils`)
/// with the root package's conversation tests.
#[cfg(any(test, feature = "test-utils"))]
pub fn fixture_linked_worktree(root: &Path) -> (PathBuf, PathBuf) {
    let main = root.join("main");
    let common = main.join(".git");
    fs::create_dir_all(common.join("refs/heads")).expect("common refs");
    let private = common.join("worktrees/wt");
    fs::create_dir_all(&private).expect("private dir");
    // `../..` from `<common>/worktrees/wt` resolves back to `<common>`.
    fs::write(private.join("commondir"), "../..\n").expect("commondir");

    let worktree = root.join("wt");
    fs::create_dir_all(&worktree).expect("worktree dir");
    let private_canon = fs::canonicalize(&private).expect("canon private");
    fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", private_canon.display()),
    )
    .expect("gitdir pointer");

    (
        crate::paths::simplify_verbatim_path(&fs::canonicalize(&main).expect("canon main")),
        crate::paths::simplify_verbatim_path(&fs::canonicalize(&worktree).expect("canon worktree")),
    )
}

const PATHSPEC_BATCH_SIZE: usize = 200;

static SCRATCH_INDEX_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_scratch_index_path(git_dir: &Path) -> PathBuf {
    let seq = SCRATCH_INDEX_SEQ.fetch_add(1, Ordering::Relaxed);
    git_dir.join(format!("codeg-diff-index-{}-{seq}", std::process::id()))
}

pub(crate) async fn run_git_raw(
    path: &str,
    args: &[&str],
) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
}

pub(crate) async fn run_git_with_stdin(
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

/// Run `git` against an explicit temporary index file instead of the
/// worktree's own `.git/index` — see [`ScratchIndex`].
///
/// `core.splitIndex=false` keeps the scratch index self-contained in a single
/// file so writing it never leaves a `sharedindex.*` sibling behind in the git
/// directory.
pub async fn run_git_with_index(
    path: &str,
    index: &Path,
    args: &[&str],
) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(["-c", "core.splitIndex=false"])
        .args(args)
        .current_dir(path)
        .env("GIT_INDEX_FILE", index)
        .output()
        .await
        .map_err(AppCommandError::io)
}

/// A worktree's own git directory (`<repo>/.git/worktrees/<name>` for a linked
/// worktree, `<repo>/.git` for the main one). Engine-private scratch indexes
/// and markers live here so nothing under it shows up in `git status` or can
/// be committed by an agent.
pub async fn git_dir(path: &str) -> Result<PathBuf, AppCommandError> {
    let out = run_git_raw(path, &["rev-parse", "--absolute-git-dir"]).await?;
    if !out.status.success() {
        return Err(git_command_error("rev-parse --absolute-git-dir", &out.stderr));
    }
    let dir = String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if dir.is_empty() {
        return Err(AppCommandError::external_command(
            "git rev-parse --absolute-git-dir returned nothing",
            path.to_string(),
        ));
    }
    Ok(PathBuf::from(dir))
}

/// A throwaway git index inside the worktree's private git directory, deleted
/// (along with any `.lock` sibling) when dropped so the user's real
/// `.git/index` is never mutated by diff/scope probes or failed commits.
pub struct ScratchIndex {
    pub path: PathBuf,
}

impl Drop for ScratchIndex {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        let mut lock = self.path.as_os_str().to_os_string();
        lock.push(".lock");
        let _ = fs::remove_file(&lock);
    }
}

impl ScratchIndex {
    /// Allocate a fresh, initially absent scratch index file inside `git_dir`.
    /// Git treats a non-existent `GIT_INDEX_FILE` as an empty index and creates
    /// it on the first `read-tree` or `add`.
    pub fn empty_in(git_dir: &Path) -> Self {
        let path = next_scratch_index_path(git_dir);
        let _ = fs::remove_file(&path);
        Self { path }
    }

    /// Build one for `wt_path`: a COPY of the worktree's own index, plus
    /// intent-to-add entries for everything untracked (`add -A -N`).
    pub async fn build(wt_path: &str, anchor: &str) -> Result<Self, AppCommandError> {
        let scratch = Self::copy_of(wt_path, Some(anchor)).await?;
        let add = run_git_with_index(wt_path, &scratch.path, &["add", "-A", "-N"]).await?;
        if !add.status.success() {
            return Err(git_command_error("add -A -N", &add.stderr));
        }
        Ok(scratch)
    }

    /// A copy of the worktree's own index and nothing more. With no index to
    /// copy, `anchor` seeds it with `read-tree`; without an anchor either it is
    /// left empty, which is what a repository nothing was ever staged in has.
    pub async fn copy_of(wt_path: &str, anchor: Option<&str>) -> Result<Self, AppCommandError> {
        let git_dir = git_dir(wt_path).await?;
        let scratch = Self::empty_in(&git_dir);
        let index = git_dir.join("index");
        let copied = fs::File::open(&index).and_then(|mut source| {
            let metadata = source.metadata()?;
            let mut destination = fs::File::create(&scratch.path)?;
            std::io::copy(&mut source, &mut destination)?;
            destination.set_permissions(metadata.permissions())?;
            // Preserve the source index's mtime so git's "racily clean" check
            // rehashes same-size edits made within filesystem timestamp
            // resolution.
            destination.set_modified(metadata.modified()?)
        });
        if let Err(e) = copied {
            match anchor {
                Some(anchor) => {
                    let read =
                        run_git_with_index(wt_path, &scratch.path, &["read-tree", anchor]).await?;
                    if !read.status.success() {
                        return Err(git_command_error("read-tree", &read.stderr));
                    }
                }
                None if index.exists() => return Err(AppCommandError::io(e)),
                None => {}
            }
        }
        Ok(scratch)
    }
}

/// Isolated commit index prepared for an explicit selection of `files`, leaving
/// unselected staged / partially-staged entries in the real `.git/index` out of
/// the commit and untouched on disk, and pinning the exact `HEAD` baseline so a
/// concurrent commit cannot have its unselected changes silently reverted.
pub struct SelectiveCommitIndex {
    pub scratch: ScratchIndex,
    pub repo_root: String,
    pub git_dir_path: PathBuf,
    pub has_head: bool,
    pub head_symref: Option<String>,
    pub head_oid: Option<String>,
    /// Pinned comparison revision, including the empty tree on an unborn branch.
    pub diff_base_oid: String,
    pub merge_in_progress: bool,
    pub merge_head_oid: Option<String>,
    pub cherry_pick_in_progress: bool,
    pub cherry_pick_head_oid: Option<String>,
    pub revert_in_progress: bool,
    pub revert_head_oid: Option<String>,
    pub selected_repo_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HeadBaseline {
    symref: Option<String>,
    oid: Option<String>,
    merge_in_progress: bool,
    merge_head_oid: Option<String>,
    cherry_pick_in_progress: bool,
    cherry_pick_head_oid: Option<String>,
    revert_in_progress: bool,
    revert_head_oid: Option<String>,
}

static REPO_COMMIT_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Per-worktree/repository async mutex serializing in-process `git_commit_core`
/// calls targeting the same git directory.
pub fn per_repo_commit_mutex(git_dir_path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = fs::canonicalize(git_dir_path).unwrap_or_else(|_| git_dir_path.to_path_buf());
    let mut map = REPO_COMMIT_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

struct RealIndexFacts {
    staged_paths: HashSet<String>,
    staged_deletions: HashSet<String>,
    staged_renames: Vec<(String, String)>,
    unmerged_paths: HashSet<String>,
}

async fn repo_root_and_prefix(path: &str) -> Result<(String, String), AppCommandError> {
    let top_out = run_git_raw(
        path,
        &["-c", "core.quotePath=false", "rev-parse", "--show-toplevel"],
    )
    .await?;
    if !top_out.status.success() {
        return Err(git_command_error("rev-parse --show-toplevel", &top_out.stderr));
    }
    let repo_root = String::from_utf8_lossy(&top_out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if repo_root.is_empty() {
        return Err(AppCommandError::external_command(
            "git rev-parse --show-toplevel returned nothing",
            path.to_string(),
        ));
    }

    let prefix_out = run_git_raw(
        path,
        &["-c", "core.quotePath=false", "rev-parse", "--show-prefix"],
    )
    .await?;
    if !prefix_out.status.success() {
        return Err(git_command_error("rev-parse --show-prefix", &prefix_out.stderr));
    }
    let prefix = String::from_utf8_lossy(&prefix_out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();

    Ok((repo_root, prefix))
}

async fn run_git_stdout_ok(path: &str, args: &[&str]) -> Option<Vec<u8>> {
    let out = run_git_raw(path, args).await.ok()?;
    out.status.success().then_some(out.stdout)
}

// Never treat a failed index/tree lookup as evidence that an entry is absent.
async fn checked_git_stdout(path: &str, args: &[&str]) -> Result<Vec<u8>, AppCommandError> {
    let out = run_git_raw(path, args).await?;
    if !out.status.success() {
        return Err(git_command_error("access index or tree", &out.stderr));
    }
    Ok(out.stdout)
}

async fn empty_tree_oid(repo_root: &str) -> Result<String, AppCommandError> {
    // Derive the object ID in the repository's hash format without writing an object.
    let out = run_git_with_stdin(repo_root, None, &["hash-object", "-t", "tree", "--stdin"], &[])
        .await?;
    if !out.status.success() {
        return Err(git_command_error("hash-object", &out.stderr));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

async fn run_git_trimmed_line_ok(path: &str, args: &[&str]) -> Option<String> {
    let stdout = run_git_stdout_ok(path, args).await?;
    let trimmed = String::from_utf8_lossy(&stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

async fn read_head_baseline(repo_root: &str, git_dir_path: &Path) -> HeadBaseline {
    let symref = run_git_trimmed_line_ok(repo_root, &["symbolic-ref", "-q", "HEAD"]).await;
    let oid =
        run_git_trimmed_line_ok(repo_root, &["rev-parse", "-q", "--verify", "HEAD^{commit}"]).await;
    let merge_in_progress = git_dir_path.join("MERGE_HEAD").exists();
    let merge_head_oid = if merge_in_progress {
        run_git_trimmed_line_ok(
            repo_root,
            &["rev-parse", "-q", "--verify", "MERGE_HEAD^{commit}"],
        )
        .await
    } else {
        None
    };
    let cherry_pick_in_progress = git_dir_path.join("CHERRY_PICK_HEAD").exists();
    let cherry_pick_head_oid = if cherry_pick_in_progress {
        run_git_trimmed_line_ok(
            repo_root,
            &["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD^{commit}"],
        )
        .await
    } else {
        None
    };
    let revert_in_progress = git_dir_path.join("REVERT_HEAD").exists();
    let revert_head_oid = if revert_in_progress {
        run_git_trimmed_line_ok(
            repo_root,
            &["rev-parse", "-q", "--verify", "REVERT_HEAD^{commit}"],
        )
        .await
    } else {
        None
    };
    HeadBaseline {
        symref,
        oid,
        merge_in_progress,
        merge_head_oid,
        cherry_pick_in_progress,
        cherry_pick_head_oid,
        revert_in_progress,
        revert_head_oid,
    }
}

async fn read_real_index_facts(
    repo_root: &str,
    diff_base_oid: &str,
) -> Result<RealIndexFacts, AppCommandError> {
    let mut facts = RealIndexFacts {
        staged_paths: HashSet::new(),
        staged_deletions: HashSet::new(),
        staged_renames: Vec::new(),
        unmerged_paths: HashSet::new(),
    };
    let stdout = checked_git_stdout(
        repo_root,
        &[
            "--no-optional-locks",
            "diff",
            "--cached",
            "--ita-visible-in-index",
            "--find-renames",
            "--name-status",
            "-z",
            diff_base_oid,
            "--",
        ],
    )
    .await?;
    let raw = String::from_utf8_lossy(&stdout);
    let mut fields = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(status_token) = fields.next() {
        let kind = status_token.chars().next().unwrap_or('M');
        if kind == 'R' || kind == 'C' {
            let (Some(from), Some(to)) = (fields.next(), fields.next()) else {
                break;
            };
            if kind == 'R' {
                // A staged rename removes `from` from the real index;
                // mark `from` as a staged deletion so a regenerated
                // `.gitignore`d file at `from` is never force-added.
                facts.staged_paths.insert(from.to_string());
                facts.staged_deletions.insert(from.to_string());
                facts.staged_paths.insert(to.to_string());
                facts
                    .staged_renames
                    .push((from.to_string(), to.to_string()));
            } else {
                facts.staged_paths.insert(to.to_string());
            }
        } else if kind == 'D' {
            let Some(p) = fields.next() else {
                break;
            };
            facts.staged_paths.insert(p.to_string());
            facts.staged_deletions.insert(p.to_string());
        } else {
            let Some(p) = fields.next() else {
                break;
            };
            facts.staged_paths.insert(p.to_string());
        }
    }

    // Include conflicts from rebase/stash as well as explicit sequencer states.
    let stdout = checked_git_stdout(
        repo_root,
        &["--no-optional-locks", "ls-files", "--unmerged", "-z"],
    )
    .await?;
    for rec in String::from_utf8_lossy(&stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
    {
        if let Some((_, p)) = rec.split_once('\t') {
            facts.unmerged_paths.insert(p.to_string());
            facts.staged_paths.insert(p.to_string());
        }
    }

    Ok(facts)
}

type LeafEntries = HashMap<String, (String, String)>;

async fn read_real_index_stage0_entries(
    repo_root: &str,
    paths: &[String],
) -> Result<LeafEntries, AppCommandError> {
    let mut entries = HashMap::new();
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
        let stdout = checked_git_stdout(repo_root, &arg_refs).await?;
        for rec in String::from_utf8_lossy(&stdout)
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
            let (Some(mode), Some(oid), Some(stage)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if stage == "0" {
                entries.insert(entry_path.to_string(), (mode.to_string(), oid.to_string()));
            }
        }
    }
    Ok(entries)
}

async fn read_tree_exact_leaf_entries(
    repo_root: &str,
    tree_ref: &str,
    paths: &[String],
) -> Result<LeafEntries, AppCommandError> {
    let mut entries = HashMap::new();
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
        let stdout = checked_git_stdout(repo_root, &arg_refs).await?;
        for rec in String::from_utf8_lossy(&stdout)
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
                entries.insert(entry_path.to_string(), (mode.to_string(), oid.to_string()));
            }
        }
    }
    Ok(entries)
}

async fn is_core_file_mode_false(repo_root: &str) -> bool {
    run_git_trimmed_line_ok(repo_root, &["config", "--bool", "--get", "core.fileMode"])
        .await
        .is_some_and(|v| v.eq_ignore_ascii_case("false"))
}

async fn is_path_gitignored(repo_root: &str, repo_rel: &str) -> bool {
    let spec = top_literal_pathspec(repo_rel);
    run_git_raw(repo_root, &["check-ignore", "-q", "--", &spec])
        .await
        .is_ok_and(|out| out.status.success())
}

fn resolve_repo_rel_path(prefix: &str, raw_file: &str) -> Option<String> {
    if raw_file.is_empty() {
        return None;
    }
    let normalized = raw_file.replace('\\', "/");
    let combined = if prefix.is_empty() {
        normalized
    } else {
        format!("{prefix}{normalized}")
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in combined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            part => stack.push(part),
        }
    }
    (!stack.is_empty()).then(|| stack.join("/"))
}

fn top_literal_pathspec(repo_rel: &str) -> String {
    format!(":(top,literal){repo_rel}")
}

// An index cannot represent both a file and any of its children. Check the
// slash boundary in both directions without scanning all staged files per path.
fn conflicts_with_staged_path(path: &str, unselected: &BTreeSet<&str>) -> bool {
    use std::ops::Bound::{Included, Unbounded};

    if unselected.is_empty() {
        return false;
    }
    let prefix = format!("{path}/");
    path.match_indices('/')
        .any(|(i, _)| unselected.contains(&path[..i]))
        || unselected
            .range::<str, _>((Included(prefix.as_str()), Unbounded))
            .next()
            .is_some_and(|p| p.starts_with(&prefix))
}

fn selection_conflict(path: &str) -> AppCommandError {
    AppCommandError::external_command(
        "git commit aborted",
        format!(
            "File/directory replacement would affect unselected paths near {path}. \
             Select all affected files together."
        ),
    )
}

/// Build an isolated [`ScratchIndex`] containing ONLY `HEAD` plus the changes
/// for `files`, without mutating the repository's real `.git/index`.
///
/// Used by both `git_commit_core` and `commit_message::scope::read` so commit
/// message generation and the actual commit see the exact same file set while
/// leaving unselected staged or partially-staged files untouched.
pub async fn prepare_selective_commit_index(
    path: &str,
    files: &[String],
) -> Result<SelectiveCommitIndex, AppCommandError> {
    let git_dir_path = git_dir(path).await?;
    let (repo_root, prefix) = repo_root_and_prefix(path).await?;
    let baseline = read_head_baseline(&repo_root, &git_dir_path).await;
    let has_head = baseline.oid.is_some();
    let merge_in_progress = baseline.merge_in_progress;
    let cherry_pick_in_progress = baseline.cherry_pick_in_progress;
    let revert_in_progress = baseline.revert_in_progress;
    let sequencer_in_progress =
        merge_in_progress || cherry_pick_in_progress || revert_in_progress;
    let diff_base_oid = match &baseline.oid {
        Some(oid) => oid.clone(),
        None => empty_tree_oid(&repo_root).await?,
    };
    let facts = read_real_index_facts(&repo_root, &diff_base_oid).await?;

    let new_to_old: HashMap<&str, &str> = facts
        .staged_renames
        .iter()
        .map(|(old_p, new_p)| (new_p.as_str(), old_p.as_str()))
        .collect();
    let repo_root_path = Path::new(&repo_root);

    let mut selected_set: BTreeSet<String> = BTreeSet::new();
    let mut forced_removals: BTreeSet<String> = BTreeSet::new();

    for raw in files {
        let Some(cand) = resolve_repo_rel_path(&prefix, raw) else {
            continue;
        };

        if raw.contains(" -> ")
            && !repo_root_path.join(&cand).exists()
            && !facts.staged_paths.contains(&cand)
        {
            let matched_rename = facts
                .staged_renames
                .iter()
                .find(|(old_r, new_r)| cand == format!("{old_r} -> {new_r}"))
                .map(|(old_r, new_r)| (old_r.clone(), new_r.clone()))
                .or_else(|| {
                    let (left, right) = raw.split_once(" -> ")?;
                    Some((
                        resolve_repo_rel_path(&prefix, left)?,
                        resolve_repo_rel_path(&prefix, right)?,
                    ))
                });

            if let Some((old_repo, new_repo)) = matched_rename {
                selected_set.insert(old_repo.clone());
                if !repo_root_path.join(&old_repo).exists()
                    || facts.staged_deletions.contains(&old_repo)
                    || is_path_gitignored(&repo_root, &old_repo).await
                {
                    forced_removals.insert(old_repo);
                }
                selected_set.insert(new_repo);
                continue;
            }
        }

        if let Some(&old_repo) = new_to_old.get(cand.as_str()) {
            if !repo_root_path.join(old_repo).exists()
                || facts.staged_deletions.contains(old_repo)
                || is_path_gitignored(&repo_root, old_repo).await
            {
                selected_set.insert(old_repo.to_string());
                forced_removals.insert(old_repo.to_string());
            }
        }

        selected_set.insert(cand);
    }

    if facts.unmerged_paths.iter().any(|p| !selected_set.contains(p)) {
        return Err(AppCommandError::external_command(
            "git commit failed",
            "cannot commit while unresolved merge conflicts remain",
        ));
    }

    if sequencer_in_progress && facts.staged_paths.iter().any(|p| !selected_set.contains(p)) {
        return Err(AppCommandError::external_command(
            "git commit failed",
            "cannot do a partial commit during a merge, cherry-pick, or revert",
        ));
    }

    let selected_vec: Vec<String> = selected_set.iter().cloned().collect();
    let real_index_entries = read_real_index_stage0_entries(&repo_root, &selected_vec).await?;
    let head_entries = match baseline.oid.as_deref() {
        Some(head_sha) => read_tree_exact_leaf_entries(&repo_root, head_sha, &selected_vec).await?,
        None => HashMap::new(),
    };

    let mut to_remove: BTreeSet<String> = forced_removals;
    let mut to_add_force: BTreeSet<String> = BTreeSet::new();
    let mut to_add_normal: BTreeSet<String> = BTreeSet::new();

    for repo_rel in &selected_vec {
        if to_remove.contains(repo_rel) {
            continue;
        }
        if facts.staged_deletions.contains(repo_rel) {
            to_remove.insert(repo_rel.clone());
            continue;
        }
        let disk_path = repo_root_path.join(repo_rel);
        match fs::symlink_metadata(&disk_path) {
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                // Missing on disk (either a tracked deletion or a staged
                // addition later deleted from the worktree): remove from index
                // rather than letting `git add` fail on an absent pathspec.
                to_remove.insert(repo_rel.clone());
            }
            Err(err) => return Err(AppCommandError::io(err)),
            Ok(meta) => {
                let ft = meta.file_type();
                if ft.is_dir() && !ft.is_symlink() {
                    let is_gitlink = head_entries
                        .get(repo_rel)
                        .is_some_and(|(m, _)| m == "160000")
                        || real_index_entries
                            .get(repo_rel)
                            .is_some_and(|(m, _)| m == "160000")
                        || disk_path.join(".git").exists();
                    if is_gitlink {
                        if real_index_entries.contains_key(repo_rel) {
                            to_add_force.insert(repo_rel.clone());
                        } else {
                            to_add_normal.insert(repo_rel.clone());
                        }
                    } else {
                        // A tracked/staged file was replaced by a plain
                        // directory on disk: remove ONLY the old file entry,
                        // never recursively staging unselected child files.
                        to_remove.insert(repo_rel.clone());
                    }
                } else if real_index_entries.contains_key(repo_rel) {
                    to_add_force.insert(repo_rel.clone());
                } else {
                    to_add_normal.insert(repo_rel.clone());
                }
            }
        }
    }

    to_add_force.retain(|p| !to_remove.contains(p));
    to_add_normal.retain(|p| !to_remove.contains(p) && !to_add_force.contains(p));

    // Entries present only in the real index never appear in a scratch diff.
    // Reject a partial replacement before either commit or prompt generation.
    let unselected: BTreeSet<&str> = facts
        .staged_paths
        .iter()
        .filter(|p| !selected_set.contains(*p))
        .map(String::as_str)
        .collect();
    for path in to_add_force.iter().chain(&to_add_normal) {
        if conflicts_with_staged_path(path, &unselected) {
            return Err(selection_conflict(path));
        }
    }

    let scratch = if sequencer_in_progress {
        ScratchIndex::copy_of(&repo_root, baseline.oid.as_deref()).await?
    } else {
        let s = ScratchIndex::empty_in(&git_dir_path);
        if let Some(ref head_sha) = baseline.oid {
            let out = run_git_with_index(&repo_root, &s.path, &["read-tree", head_sha]).await?;
            if !out.status.success() {
                return Err(git_command_error("read-tree", &out.stderr));
            }
        }
        s
    };

    if !to_remove.is_empty() {
        // Use exact non-recursive `update-index --force-remove -z --stdin` so
        // removing a file that became a directory never touches child paths
        // and absent staged additions never abort the commit.
        let mut stdin_bytes = Vec::new();
        for p in &to_remove {
            stdin_bytes.extend_from_slice(p.as_bytes());
            stdin_bytes.push(0);
        }
        let out = run_git_with_stdin(
            &repo_root,
            Some(&scratch.path),
            &["update-index", "--force-remove", "-z", "--stdin"],
            &stdin_bytes,
        )
        .await?;
        if !out.status.success() {
            return Err(git_command_error("update-index --force-remove", &out.stderr));
        }
    }

    let to_add_force_vec: Vec<String> = to_add_force.iter().cloned().collect();
    for chunk in to_add_force_vec.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec![
            "add".to_string(),
            "-f".to_string(),
            "-A".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_with_index(&repo_root, &scratch.path, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("add", &out.stderr));
        }
    }

    let to_add_normal_vec: Vec<String> = to_add_normal.iter().cloned().collect();
    for chunk in to_add_normal_vec.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec!["add".to_string(), "-A".to_string(), "--".to_string()];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_with_index(&repo_root, &scratch.path, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("add", &out.stderr));
        }
    }

    // Adding a new path may implicitly remove a tracked parent or its children
    // even if no deletion was staged in the real index.
    if has_head
        && to_add_force
            .iter()
            .chain(&to_add_normal)
            .any(|p| !head_entries.contains_key(p))
    {
        let diff = run_git_with_index(
            &repo_root,
            &scratch.path,
            &[
                "diff",
                "--cached",
                "--no-renames",
                "--name-only",
                "-z",
                &diff_base_oid,
                "--",
            ],
        )
        .await?;
        if !diff.status.success() {
            return Err(git_command_error("diff", &diff.stderr));
        }
        for path in String::from_utf8_lossy(&diff.stdout).split('\0') {
            if !path.is_empty() && !selected_set.contains(path) {
                return Err(selection_conflict(path));
            }
        }
    }

    // On checkouts with `core.fileMode=false` (e.g. Windows), preserve
    // explicitly staged executable bits (`100755` / `100644`) from the real
    // index instead of resetting them to `HEAD`'s mode.
    if (!to_add_force.is_empty() || !to_add_normal.is_empty())
        && is_core_file_mode_false(&repo_root).await
    {
        let mut chmod_plus_x: Vec<String> = Vec::new();
        let mut chmod_minus_x: Vec<String> = Vec::new();
        for p in to_add_force.iter().chain(to_add_normal.iter()) {
            let Ok(meta) = fs::symlink_metadata(repo_root_path.join(p)) else {
                continue;
            };
            if !meta.file_type().is_file() {
                continue;
            }
            if let Some((mode, _)) = real_index_entries.get(p) {
                if mode == "100755" {
                    chmod_plus_x.push(p.clone());
                } else if mode == "100644"
                    && head_entries.get(p).is_some_and(|(hm, _)| hm == "100755")
                {
                    chmod_minus_x.push(p.clone());
                }
            }
        }
        for (flag, list) in [("--chmod=+x", chmod_plus_x), ("--chmod=-x", chmod_minus_x)] {
            for chunk in list.chunks(PATHSPEC_BATCH_SIZE) {
                let mut args = vec![
                    "update-index".to_string(),
                    flag.to_string(),
                    "--".to_string(),
                ];
                args.extend(chunk.iter().cloned());
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = run_git_with_index(&repo_root, &scratch.path, &arg_refs).await?;
                if !out.status.success() {
                    return Err(git_command_error("update-index --chmod", &out.stderr));
                }
            }
        }
    }

    Ok(SelectiveCommitIndex {
        scratch,
        repo_root,
        git_dir_path,
        has_head,
        head_symref: baseline.symref,
        head_oid: baseline.oid,
        diff_base_oid,
        merge_in_progress,
        merge_head_oid: baseline.merge_head_oid,
        cherry_pick_in_progress,
        cherry_pick_head_oid: baseline.cherry_pick_head_oid,
        revert_in_progress,
        revert_head_oid: baseline.revert_head_oid,
        selected_repo_paths: selected_vec,
    })
}

/// Verify that `HEAD` (symbolic target, commit OID, and sequencer state) still
/// matches the exact baseline [`SelectiveCommitIndex`] was seeded from.
pub async fn verify_selective_commit_baseline(
    plan: &SelectiveCommitIndex,
) -> Result<(), AppCommandError> {
    let now = read_head_baseline(&plan.repo_root, &plan.git_dir_path).await;
    if now.symref != plan.head_symref
        || now.oid != plan.head_oid
        || now.merge_in_progress != plan.merge_in_progress
        || now.merge_head_oid != plan.merge_head_oid
        || now.cherry_pick_in_progress != plan.cherry_pick_in_progress
        || now.cherry_pick_head_oid != plan.cherry_pick_head_oid
        || now.revert_in_progress != plan.revert_in_progress
        || now.revert_head_oid != plan.revert_head_oid
    {
        return Err(AppCommandError::external_command(
            "git commit aborted",
            "Repository HEAD changed concurrently while preparing selective commit; please retry",
        ));
    }
    Ok(())
}

struct CommitCandidateMeta {
    oid: String,
    tree_oid: Option<String>,
    first_parent: Option<String>,
    second_parent: Option<String>,
}

async fn inspect_commit_candidate(repo_root: &str, token: &str) -> Option<CommitCandidateMeta> {
    let oid = run_git_trimmed_line_ok(
        repo_root,
        &["rev-parse", "-q", "--verify", &format!("{token}^{{commit}}")],
    )
    .await?;
    let tree_oid = run_git_trimmed_line_ok(
        repo_root,
        &["rev-parse", "-q", "--verify", &format!("{oid}^{{tree}}")],
    )
    .await;
    let first_parent = run_git_trimmed_line_ok(
        repo_root,
        &["rev-parse", "-q", "--verify", &format!("{oid}^1")],
    )
    .await;
    let second_parent = run_git_trimmed_line_ok(
        repo_root,
        &["rev-parse", "-q", "--verify", &format!("{oid}^2")],
    )
    .await;
    Some(CommitCandidateMeta {
        oid,
        tree_oid,
        first_parent,
        second_parent,
    })
}

fn parse_commit_summary_hex_tokens_bottom_up(commit_stdout: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(commit_stdout);
    let mut tokens = Vec::new();
    for line in text.lines().rev() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('[') {
            continue;
        }
        for (idx, _) in trimmed.match_indices(']') {
            let prefix = &trimmed[1..idx];
            let Some(hex_token) = prefix.rsplit(' ').next() else {
                continue;
            };
            let is_hex_oid = (7..=40).contains(&hex_token.len())
                && hex_token.bytes().all(|b| b.is_ascii_hexdigit());
            if is_hex_oid {
                tokens.push(hex_token.to_string());
                break;
            }
        }
    }
    tokens
}

async fn resolve_created_commit_oid(
    plan: &SelectiveCommitIndex,
    pre_commit_tree_oid: Option<&str>,
    commit_stdout: &[u8],
) -> Option<String> {
    let expected_ref = plan.head_symref.as_deref().unwrap_or("HEAD");

    // 1. Parse candidate abbreviated OIDs from `git commit`'s summary lines
    // bottom-up (`[<branch> <oid>] <subject>`). Git's `print_commit_summary`
    // prints the outer commit AFTER any `post-commit` hook output, so scanning
    // bottom-up naturally visits our commit before any commit printed by a
    // `post-commit` hook, and comparing against `pre_commit_tree_oid` (captured
    // BEFORE `git commit` ran) is immune to post-hook `GIT_INDEX_FILE` edits.
    let mut stdout_candidates = Vec::new();
    for hex_token in parse_commit_summary_hex_tokens_bottom_up(commit_stdout) {
        let Some(meta) = inspect_commit_candidate(&plan.repo_root, &hex_token).await else {
            continue;
        };
        if !stdout_candidates
            .iter()
            .any(|c: &CommitCandidateMeta| c.oid == meta.oid)
        {
            stdout_candidates.push(meta);
        }
    }

    if let Some(m) = pre_commit_tree_oid.and_then(|expected_tree| {
        stdout_candidates
            .iter()
            .find(|c| c.tree_oid.as_deref() == Some(expected_tree))
    }) {
        return Some(m.oid.clone());
    }

    // If a `pre-commit` hook legitimately modified staged content before the
    // commit landed, `tree_oid` differs from `pre_commit_tree_oid`, so match
    // the stdout candidate whose parent matches our exact baseline.
    if let Some(m) = stdout_candidates.iter().find(|c| {
        c.first_parent == plan.head_oid
            && (!plan.merge_in_progress || c.second_parent == plan.merge_head_oid)
    }) {
        return Some(m.oid.clone());
    }

    // If BOTH a `pre-commit` hook modified staged content AND a concurrent
    // race shifted `HEAD`, trust the bottom-most stdout summary commit
    // reachable from `HEAD` / `expected_ref`.
    for cand in &stdout_candidates {
        if is_commit_on_ref(&plan.repo_root, &cand.oid, expected_ref).await
            || is_commit_on_ref(&plan.repo_root, &cand.oid, "HEAD").await
        {
            return Some(cand.oid.clone());
        }
    }

    // 2. Fallback (e.g. quiet commit wrapper): inspect recent commits reachable
    // from `HEAD` against `pre_commit_tree_oid` (NOT the mutable post-hook
    // scratch index) or exact baseline parent.
    let rev_list = run_git_stdout_ok(&plan.repo_root, &["rev-list", "-n", "16", "HEAD"]).await?;
    let mut recent = Vec::new();
    for cand in String::from_utf8_lossy(&rev_list)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(meta) = inspect_commit_candidate(&plan.repo_root, cand).await {
            recent.push(meta);
        }
    }
    if let Some(m) = pre_commit_tree_oid.and_then(|expected_tree| {
        recent
            .iter()
            .find(|c| c.tree_oid.as_deref() == Some(expected_tree))
    }) {
        return Some(m.oid.clone());
    }
    if let Some(m) = recent.iter().find(|c| {
        c.first_parent == plan.head_oid
            && (!plan.merge_in_progress || c.second_parent == plan.merge_head_oid)
    }) {
        return Some(m.oid.clone());
    }
    None
}

async fn is_commit_on_ref(repo_root: &str, commit_oid: &str, target_ref: &str) -> bool {
    run_git_raw(
        repo_root,
        &["merge-base", "--is-ancestor", commit_oid, target_ref],
    )
    .await
    .is_ok_and(|out| out.status.success())
}

/// Execute `git commit` against [`SelectiveCommitIndex::scratch`] with pre- and
/// post-commit baseline guards, identifying the exact commit created by this
/// invocation and atomically rolling back ONLY that commit via CAS `update-ref`
/// if another process advanced `HEAD` before it landed (never rolling back a
/// follow-up commit made afterwards, e.g. by a `post-commit` hook).
pub async fn execute_selective_commit_plan(
    plan: &SelectiveCommitIndex,
    run_path: &str,
    message: &str,
    author_override: Option<&(String, String)>,
) -> Result<String, AppCommandError> {
    verify_selective_commit_baseline(plan).await?;

    // Snapshot the scratch index tree OID BEFORE invoking `git commit` so a
    // `post-commit` hook mutating the inherited `GIT_INDEX_FILE` can never
    // corrupt identification of our commit.
    let pre_commit_tree_oid =
        run_git_with_index(&plan.repo_root, &plan.scratch.path, &["write-tree"])
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .trim_end_matches(['\r', '\n'])
                    .to_string()
            })
            .filter(|s| !s.is_empty());

    let mut commit_cmd = crate::process::tokio_command("git");
    commit_cmd.args(["-c", "core.splitIndex=false"]);
    if let Some((name, email)) = author_override {
        commit_cmd.args([
            "-c",
            &format!("user.name={name}"),
            "-c",
            &format!("user.email={email}"),
        ]);
    }
    commit_cmd
        .args(["commit", "-m", message])
        .current_dir(run_path)
        .env("GIT_INDEX_FILE", &plan.scratch.path)
        .env("LC_ALL", "C")
        .env("LANG", "C");

    let commit_output = commit_cmd.output().await.map_err(AppCommandError::io)?;
    if !commit_output.status.success() {
        return Err(git_command_error("commit", &commit_output.stderr));
    }

    let Some(our_oid) = resolve_created_commit_oid(
        plan,
        pre_commit_tree_oid.as_deref(),
        &commit_output.stdout,
    )
    .await
    else {
        return Err(AppCommandError::external_command(
            "git commit failed",
            "Failed to resolve commit SHA created by selective commit",
        ));
    };

    let first_parent = run_git_trimmed_line_ok(
        &plan.repo_root,
        &["rev-parse", "-q", "--verify", &format!("{our_oid}^1")],
    )
    .await;
    let second_parent = if plan.merge_in_progress {
        run_git_trimmed_line_ok(
            &plan.repo_root,
            &["rev-parse", "-q", "--verify", &format!("{our_oid}^2")],
        )
        .await
    } else {
        None
    };

    let expected_ref = plan.head_symref.as_deref().unwrap_or("HEAD");
    let landed_on_expected_ref = is_commit_on_ref(&plan.repo_root, &our_oid, expected_ref).await;

    let raced = !landed_on_expected_ref
        || first_parent != plan.head_oid
        || (plan.merge_in_progress && second_parent != plan.merge_head_oid);
    if raced {
        let after_symref =
            run_git_trimmed_line_ok(&plan.repo_root, &["symbolic-ref", "-q", "HEAD"]).await;
        let rollback_ref = if landed_on_expected_ref {
            expected_ref
        } else {
            after_symref.as_deref().unwrap_or("HEAD")
        };
        let rollback_reason = "codeg: roll back selective commit after concurrent HEAD change";
        // CAS `<old-val>` is strictly `&our_oid` — Git refuses the update if
        // another commit has already been added on top of `our_oid`, so a later
        // commit belonging to another process can never be removed.
        let rollback_res = match first_parent.as_deref() {
            Some(parent_sha) => {
                run_git_raw(
                    &plan.repo_root,
                    &[
                        "update-ref",
                        "-m",
                        rollback_reason,
                        rollback_ref,
                        parent_sha,
                        &our_oid,
                    ],
                )
                .await
            }
            None => {
                run_git_raw(
                    &plan.repo_root,
                    &[
                        "update-ref",
                        "-m",
                        rollback_reason,
                        "-d",
                        rollback_ref,
                        &our_oid,
                    ],
                )
                .await
            }
        };
        match rollback_res {
            Ok(out) if !out.status.success() => {
                tracing::warn!(
                    target: "codeg_lib::git_repo",
                    "[git_repo] CAS rollback skipped or failed after concurrent HEAD race in {}: {}",
                    plan.repo_root,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            _ => {}
        }
        return Err(AppCommandError::external_command(
            "git commit aborted",
            "Repository HEAD changed concurrently during commit; rolled back to preserve intervening changes",
        ));
    }

    sync_real_index_after_selective_commit(plan, &our_oid).await;
    Ok(our_oid)
}

/// After a verified commit `landed_oid` against [`SelectiveCommitIndex::scratch`]
/// lands on top of `plan.head_oid`, bring ONLY the committed paths in the
/// repository's real `.git/index` in sync with `landed_oid` so unselected
/// staged / partially-staged entries remain untouched.
pub async fn sync_real_index_after_selective_commit(
    plan: &SelectiveCommitIndex,
    landed_oid: &str,
) {
    // The commit has already landed. Log failures without suggesting to callers
    // that retrying the commit would be safe.
    if let Err(error) = sync_committed_paths(plan, landed_oid).await {
        tracing::warn!(
            target: "codeg_lib::git_repo",
            "[git_repo] could not sync real index to commit {landed_oid}: {error:?}"
        );
    }
}

async fn sync_committed_paths(
    plan: &SelectiveCommitIndex,
    landed_oid: &str,
) -> Result<(), AppCommandError> {
    let Some(current_head) = run_git_trimmed_line_ok(
        &plan.repo_root,
        &["rev-parse", "-q", "--verify", "HEAD^{commit}"],
    )
    .await
    else {
        return Ok(());
    };
    let head_advanced_descendant = current_head != landed_oid;
    if head_advanced_descendant
        && !is_commit_on_ref(&plan.repo_root, landed_oid, &current_head).await
    {
        return Ok(());
    }
    let sync_target_oid = current_head.as_str();

    let mut sync_paths: BTreeSet<String> = plan.selected_repo_paths.iter().cloned().collect();
    // Include both sides of a rename. Using the pinned empty tree also handles
    // a post-commit follow-up to the initial commit.
    let diff = checked_git_stdout(
        &plan.repo_root,
        &[
            "diff-tree",
            "--no-commit-id",
            "--no-renames",
            "--name-only",
            "-r",
            "-z",
            &plan.diff_base_oid,
            sync_target_oid,
            "--",
        ],
    )
    .await?;
    let extra_hook_paths: Vec<String> = String::from_utf8_lossy(&diff)
        .split('\0')
        .filter(|p| !p.is_empty() && !sync_paths.contains(*p))
        .map(str::to_owned)
        .collect();

    // A pre-commit hook can add files to the same commit, just as a post-commit
    // hook can add them to a descendant. Only sync an extra path if doing so
    // preserves any independent staging. Never reset the whole real index, even
    // after a merge: hooks may have staged new changes there during the commit.
    if !extra_hook_paths.is_empty() {
        let real = read_real_index_facts(&plan.repo_root, &plan.diff_base_oid).await?;
        let unselected: BTreeSet<&str> = real
            .staged_paths
            .iter()
            .filter(|p| !sync_paths.contains(*p))
            .map(String::as_str)
            .collect();
        for p in extra_hook_paths {
            if !unselected.contains(p.as_str()) && !conflicts_with_staged_path(&p, &unselected) {
                sync_paths.insert(p);
            }
        }
    }

    // Update ONLY exact leaf paths in the real `.git/index` via `update-index`
    // (never recursive `git reset <oid> -- <path>`), so deleting a file that
    // became a directory never wipes staged children under `<path>/*` and
    // explicit executable bits from `sync_target_oid` are preserved faithfully.
    let sync_vec: Vec<String> = sync_paths.into_iter().collect();
    let landed_entries =
        read_tree_exact_leaf_entries(&plan.repo_root, sync_target_oid, &sync_vec).await?;
    let mut to_remove: Vec<&str> = Vec::new();
    let mut to_set: Vec<(&str, &str, &str)> = Vec::new();
    for p in &sync_vec {
        if let Some((mode, oid)) = landed_entries.get(p) {
            to_set.push((mode.as_str(), oid.as_str(), p.as_str()));
        } else {
            to_remove.push(p.as_str());
        }
    }

    if !to_remove.is_empty() {
        let mut stdin_bytes = Vec::new();
        for p in &to_remove {
            stdin_bytes.extend_from_slice(p.as_bytes());
            stdin_bytes.push(0);
        }
        let out = run_git_with_stdin(
            &plan.repo_root,
            None,
            &["update-index", "--force-remove", "-z", "--stdin"],
            &stdin_bytes,
        )
        .await?;
        if !out.status.success() {
            return Err(git_command_error("update-index --force-remove", &out.stderr));
        }
    }

    // Do not use --replace or --index-info (which enables replacement too):
    // even a conflicting path staged after preflight must survive this write.
    for chunk in to_set.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec!["update-index".to_string(), "--add".to_string()];
        for (mode, oid, path) in chunk {
            args.push("--cacheinfo".to_string());
            args.push(format!("{mode},{oid},{path}"));
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        checked_git_stdout(&plan.repo_root, &arg_refs).await?;
    }

    let _ = run_git_raw(&plan.repo_root, &["update-index", "-q", "--refresh", "--unmerged"]).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_worktree_root_resolves_a_linked_worktree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        let (main, worktree) = fixture_linked_worktree(&root);

        assert_eq!(main_worktree_root(&worktree), Some(main));
    }

    #[test]
    fn main_worktree_root_is_none_for_a_normal_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        std::fs::create_dir_all(root.join(".git")).expect("create .git dir");

        assert_eq!(main_worktree_root(&root), None);
    }

    #[test]
    fn main_worktree_root_is_none_without_a_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");

        assert_eq!(main_worktree_root(&root), None);
    }

    /// A submodule's `.git` file points at a FULL repository (its own
    /// `objects/`) with no `commondir` marker. It is not a worktree of the
    /// superproject and must not be grouped under it.
    #[test]
    fn main_worktree_root_is_none_for_a_submodule() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");

        let module_git = root.join("super/.git/modules/sub");
        std::fs::create_dir_all(module_git.join("objects")).expect("module objects");
        let module_git = std::fs::canonicalize(&module_git).expect("canon module git");

        let submodule = root.join("sub");
        std::fs::create_dir_all(&submodule).expect("submodule dir");
        std::fs::write(
            submodule.join(".git"),
            format!("gitdir: {}\n", module_git.display()),
        )
        .expect("gitdir pointer");

        assert_eq!(main_worktree_root(&submodule), None);
    }

    /// A worktree of a BARE repo: `commondir` names the repository directory
    /// itself, so there is no main working tree to group under.
    #[test]
    fn main_worktree_root_is_none_for_a_bare_repo_worktree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");

        let common = root.join("repo.git");
        std::fs::create_dir_all(common.join("refs/heads")).expect("common refs");
        let private = common.join("worktrees/wt");
        std::fs::create_dir_all(&private).expect("private dir");
        std::fs::write(private.join("commondir"), "../..\n").expect("commondir");

        let worktree = root.join("wt");
        std::fs::create_dir_all(&worktree).expect("worktree dir");
        let private_canon = std::fs::canonicalize(&private).expect("canon private");
        std::fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", private_canon.display()),
        )
        .expect("gitdir pointer");

        assert_eq!(main_worktree_root(&worktree), None);
    }

    /// git writes an absolute `gitdir:`, but a hand-written relative one is
    /// legal and resolves against the worktree directory.
    #[test]
    fn main_worktree_root_accepts_a_relative_gitdir_pointer() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        let (main, worktree) = fixture_linked_worktree(&root);
        std::fs::write(worktree.join(".git"), "gitdir: ../main/.git/worktrees/wt\n")
            .expect("relative gitdir pointer");

        assert_eq!(main_worktree_root(&worktree), Some(main));
    }

    async fn git_test_ok(dir: &Path, args: &[&str]) -> String {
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
        String::from_utf8_lossy(&out.stdout)
            .trim_end_matches(['\r', '\n'])
            .to_string()
    }

    async fn init_test_repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        git_test_ok(root, &["init", "-b", "main"]).await;
        git_test_ok(root, &["config", "user.name", "Test"]).await;
        git_test_ok(root, &["config", "user.email", "test@example.com"]).await;
        git_test_ok(root, &["config", "core.autocrlf", "false"]).await;
        let path = root.to_string_lossy().to_string();
        (dir, path)
    }

    #[tokio::test]
    async fn selective_commit_rename_never_commits_regenerated_gitignored_old_path() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::write(root.join("config.env"), "TEMPLATE=1\n").unwrap();
        git_test_ok(root, &["add", "config.env"]).await;
        git_test_ok(root, &["commit", "-m", "initial"]).await;

        git_test_ok(root, &["mv", "config.env", "config.example.env"]).await;
        fs::write(root.join(".gitignore"), "config.env\n").unwrap();
        fs::write(root.join("config.env"), "PRIVATE_SECRET=do-not-commit\n").unwrap();

        let plan = prepare_selective_commit_index(
            &path,
            &["config.env -> config.example.env".to_string()],
        )
        .await
        .expect("prepare rename");
        let oid = execute_selective_commit_plan(&plan, &path, "rename config template", None)
            .await
            .expect("commit rename");

        let committed_files = git_test_ok(
            root,
            &["ls-tree", "-r", "--name-only", &oid],
        )
        .await;
        assert!(committed_files.contains("config.example.env"));
        assert!(
            !committed_files.lines().any(|l| l == "config.env"),
            "ignored regenerated old path must NEVER be committed: {committed_files}"
        );
        assert_eq!(
            fs::read_to_string(root.join("config.env")).unwrap(),
            "PRIVATE_SECRET=do-not-commit\n"
        );
    }

    #[tokio::test]
    async fn selective_commit_file_replaced_by_dir_preserves_unselected_staged_children() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::write(root.join("foo"), "old file\n").unwrap();
        git_test_ok(root, &["add", "foo"]).await;
        git_test_ok(root, &["commit", "-m", "initial"]).await;

        // Replace file `foo` with directory `foo/` containing a staged child + unstaged child.
        git_test_ok(root, &["rm", "foo"]).await;
        fs::create_dir_all(root.join("foo")).unwrap();
        fs::write(root.join("foo/child.txt"), "staged v1\n").unwrap();
        git_test_ok(root, &["add", "foo/child.txt"]).await;
        fs::write(root.join("foo/child.txt"), "worktree v2\n").unwrap();
        fs::write(root.join("foo/other.txt"), "untracked\n").unwrap();

        // Commit ONLY the deletion of old file `foo`.
        let plan = prepare_selective_commit_index(&path, &["foo".to_string()])
            .await
            .expect("prepare file->dir deletion");
        let oid = execute_selective_commit_plan(&plan, &path, "remove old foo file", None)
            .await
            .expect("commit deletion");

        let committed_files = git_test_ok(root, &["ls-tree", "-r", "--name-only", &oid]).await;
        assert!(
            committed_files.is_empty(),
            "unselected children under foo/ must NOT be committed: {committed_files}"
        );
        let staged_child = git_test_ok(root, &["show", ":foo/child.txt"]).await;
        assert_eq!(
            staged_child, "staged v1",
            "staged child version under foo/ must survive real-index sync"
        );
    }

    #[tokio::test]
    async fn selective_commit_refuses_to_replace_unselected_staged_parent_or_child() {
        for (staged, replacement) in [("d/child", "d"), ("d", "d/child")] {
            let (dir, path) = init_test_repo().await;
            let root = dir.path();
            git_test_ok(root, &["commit", "--allow-empty", "-m", "base"]).await;
            let staged_path = root.join(staged);
            fs::create_dir_all(staged_path.parent().unwrap()).unwrap();
            fs::write(&staged_path, "index only\n").unwrap();
            git_test_ok(root, &["add", staged]).await;
            fs::remove_file(&staged_path).unwrap();
            if staged == "d/child" {
                fs::remove_dir(root.join("d")).unwrap();
            }
            let replacement_path = root.join(replacement);
            fs::create_dir_all(replacement_path.parent().unwrap()).unwrap();
            fs::write(&replacement_path, "replacement\n").unwrap();

            let err = prepare_selective_commit_index(&path, &[replacement.to_string()])
                .await
                .err()
                .expect("a partial replacement must be refused");
            assert!(err.detail.as_deref().unwrap_or("").contains("unselected"));
            assert_eq!(
                git_test_ok(root, &["show", &format!(":{staged}")]).await,
                "index only"
            );

            // A complete selection explicitly removes the conflicting entry.
            let plan = prepare_selective_commit_index(
                &path,
                &[staged.to_string(), replacement.to_string()],
            )
            .await
            .unwrap();
            execute_selective_commit_plan(&plan, &path, "replace", None)
                .await
                .unwrap();
            assert_eq!(git_test_ok(root, &["ls-files"]).await, replacement);
            assert_eq!(git_test_ok(root, &["diff", "--cached"]).await, "");
        }
    }

    #[tokio::test]
    async fn selective_commit_refuses_implicit_unselected_tracked_deletions() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::create_dir(root.join("d")).unwrap();
        fs::write(root.join("d/child"), "base\n").unwrap();
        git_test_ok(root, &["add", "d/child"]).await;
        git_test_ok(root, &["commit", "-m", "base"]).await;
        fs::remove_file(root.join("d/child")).unwrap();
        fs::remove_dir(root.join("d")).unwrap();
        fs::write(root.join("d"), "replacement\n").unwrap();
        assert!(prepare_selective_commit_index(&path, &["d".to_string()])
            .await
            .is_err());
        assert_eq!(git_test_ok(root, &["show", ":d/child"]).await, "base");
    }

    #[tokio::test]
    async fn selective_commit_preserves_executable_bit_with_core_filemode_false() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        git_test_ok(root, &["config", "core.fileMode", "false"]).await;
        fs::write(root.join("run.sh"), "#!/bin/sh\necho v1\n").unwrap();
        git_test_ok(root, &["add", "run.sh"]).await;
        git_test_ok(root, &["commit", "-m", "initial"]).await;

        git_test_ok(root, &["update-index", "--chmod=+x", "run.sh"]).await;
        fs::write(root.join("run.sh"), "#!/bin/sh\necho v2\n").unwrap();

        let plan = prepare_selective_commit_index(&path, &["run.sh".to_string()])
            .await
            .expect("prepare chmod commit");
        let oid = execute_selective_commit_plan(&plan, &path, "make run.sh executable", None)
            .await
            .expect("commit chmod");

        let tree_line = git_test_ok(root, &["ls-tree", &oid, "run.sh"]).await;
        assert!(
            tree_line.starts_with("100755 "),
            "committed run.sh must keep 100755 mode under core.fileMode=false: {tree_line}"
        );
        let real_stage = git_test_ok(root, &["ls-files", "--stage", "run.sh"]).await;
        assert!(
            real_stage.starts_with("100755 "),
            "real index run.sh must keep 100755 after sync: {real_stage}"
        );
    }

    #[tokio::test]
    async fn selective_commit_handles_absent_staged_addition_without_aborting() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::write(root.join("keep.txt"), "v1\n").unwrap();
        git_test_ok(root, &["add", "keep.txt"]).await;
        git_test_ok(root, &["commit", "-m", "initial"]).await;

        fs::write(root.join("keep.txt"), "v2\n").unwrap();
        fs::write(root.join("ephemeral.txt"), "temp\n").unwrap();
        git_test_ok(root, &["add", "ephemeral.txt"]).await;
        fs::remove_file(root.join("ephemeral.txt")).unwrap();

        let plan = prepare_selective_commit_index(
            &path,
            &["keep.txt".to_string(), "ephemeral.txt".to_string()],
        )
        .await
        .expect("prepare with absent staged addition");
        execute_selective_commit_plan(&plan, &path, "update keep", None)
            .await
            .expect("commit succeeds");

        let staged_ephemeral = git_test_ok(root, &["ls-files", "ephemeral.txt"]).await;
        assert!(
            staged_ephemeral.is_empty(),
            "obsolete staged addition should be cleared from real index"
        );
    }

    #[tokio::test]
    async fn selective_commit_refuses_partial_commit_during_conflicted_cherry_pick() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::write(root.join("conflict.txt"), "base\n").unwrap();
        fs::write(root.join("other.txt"), "base\n").unwrap();
        git_test_ok(root, &["add", "."]).await;
        git_test_ok(root, &["commit", "-m", "base"]).await;

        git_test_ok(root, &["checkout", "-b", "side"]).await;
        fs::write(root.join("conflict.txt"), "side\n").unwrap();
        git_test_ok(root, &["add", "conflict.txt"]).await;
        git_test_ok(root, &["commit", "-m", "side edit"]).await;
        let side_oid = git_test_ok(root, &["rev-parse", "HEAD"]).await;

        git_test_ok(root, &["checkout", "main"]).await;
        fs::write(root.join("conflict.txt"), "main\n").unwrap();
        git_test_ok(root, &["add", "conflict.txt"]).await;
        git_test_ok(root, &["commit", "-m", "main edit"]).await;

        // Trigger a cherry-pick conflict.
        let cp = crate::process::tokio_command("git")
            .args(["cherry-pick", &side_oid])
            .current_dir(root)
            .output()
            .await
            .expect("cherry-pick");
        assert!(!cp.status.success(), "cherry-pick should conflict");
        assert!(root.join(".git/CHERRY_PICK_HEAD").exists());

        // Attempting to commit an unrelated file while conflict remains MUST fail
        // and leave CHERRY_PICK_HEAD intact.
        fs::write(root.join("other.txt"), "unrelated edit\n").unwrap();
        let err = prepare_selective_commit_index(&path, &["other.txt".to_string()])
            .await
            .err()
            .expect("must refuse commit while cherry-pick conflict remains");
        let detail = err.detail.as_deref().unwrap_or("");
        assert!(
            detail.contains("conflict") || detail.contains("cherry-pick"),
            "unexpected error: {err} ({detail})"
        );
        assert!(
            root.join(".git/CHERRY_PICK_HEAD").exists(),
            "CHERRY_PICK_HEAD must remain intact"
        );
    }

    #[tokio::test]
    async fn pre_commit_extra_paths_preserve_independent_real_index_staging() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), "base\n").unwrap();
        }
        git_test_ok(root, &["add", "."]).await;
        git_test_ok(root, &["commit", "-m", "base"]).await;
        fs::write(root.join("a"), "selected\n").unwrap();
        fs::write(root.join("b"), "index only\n").unwrap();
        git_test_ok(root, &["add", "b"]).await;
        let hook = root.join(".git/hooks/pre-commit");
        fs::write(
            &hook,
            "#!/bin/sh\nprintf 'generated\\n' > b\nprintf 'generated\\n' > c\ngit add b c\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let plan = prepare_selective_commit_index(&path, &["a".to_string()])
            .await
            .unwrap();
        execute_selective_commit_plan(&plan, &path, "commit with hook", None)
            .await
            .unwrap();
        assert_eq!(git_test_ok(root, &["show", "HEAD:b"]).await, "generated");
        assert_eq!(git_test_ok(root, &["show", ":b"]).await, "index only");
        assert_eq!(git_test_ok(root, &["show", ":c"]).await, "generated");
        assert_eq!(
            git_test_ok(root, &["diff", "--cached", "--name-only"]).await,
            "b"
        );
    }

    #[tokio::test]
    async fn selective_commit_does_not_roll_back_post_commit_hook_follow_up_commit() {
        let (dir, path) = init_test_repo().await;
        let root = dir.path();
        fs::write(root.join("a.txt"), "v1\n").unwrap();
        fs::write(root.join("b.txt"), "v1\n").unwrap();
        fs::write(root.join("c.txt"), "v1\n").unwrap();
        git_test_ok(root, &["add", "."]).await;
        git_test_ok(root, &["commit", "-m", "initial"]).await;

        // Keep an unselected staged edit on `c.txt` to verify descendant sync
        // never clobbers unrelated real-index staging.
        fs::write(root.join("c.txt"), "staged-unselected\n").unwrap();
        git_test_ok(root, &["add", "c.txt"]).await;

        // Install a `post-commit` hook that mutates the inherited scratch index
        // and creates a second follow-up commit `C2` once (guarded by a marker).
        let hook_path = root.join(".git/hooks/post-commit");
        let hook_script = "#!/bin/sh\n\
            if [ -f .git/hook-ran ]; then exit 0; fi\n\
            touch .git/hook-ran\n\
            printf 'hooked\\n' > b.txt\n\
            git add b.txt\n\
            git commit --no-verify -m 'hook follow-up'\n";
        fs::write(&hook_path, hook_script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&hook_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hook_path, perms).unwrap();
        }

        fs::write(root.join("a.txt"), "v2\n").unwrap();
        let plan = prepare_selective_commit_index(&path, &["a.txt".to_string()])
            .await
            .expect("prepare");
        let our_oid = execute_selective_commit_plan(&plan, &path, "user commit", None)
            .await
            .expect("commit must succeed even when post-commit hook commits C2");

        let subjects = git_test_ok(root, &["log", "-n", "3", "--format=%s"]).await;
        let lines: Vec<&str> = subjects.lines().collect();
        assert_eq!(
            lines,
            vec!["hook follow-up", "user commit", "initial"],
            "post-commit hook's follow-up commit must NOT be rolled back"
        );
        let head_parent = git_test_ok(root, &["rev-parse", "HEAD^1"]).await;
        assert_eq!(head_parent, our_oid);

        // Real `.git/index` must match HEAD for both `a.txt` and `b.txt`, while
        // preserving unselected staged `c.txt`.
        let staged_diff = git_test_ok(root, &["diff", "--cached", "--name-only"]).await;
        assert_eq!(
            staged_diff, "c.txt",
            "only unselected c.txt should remain staged; a.txt/b.txt must sync to HEAD: {staged_diff}"
        );
        assert_eq!(
            git_test_ok(root, &["show", ":a.txt"]).await,
            "v2"
        );
        assert_eq!(
            git_test_ok(root, &["show", ":b.txt"]).await,
            "hooked"
        );
        assert_eq!(
            git_test_ok(root, &["show", ":c.txt"]).await,
            "staged-unselected"
        );
    }
}
