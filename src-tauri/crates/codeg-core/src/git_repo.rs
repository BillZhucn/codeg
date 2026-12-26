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
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
};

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

async fn run_git_raw(path: &str, args: &[&str]) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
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
    pub merge_in_progress: bool,
    pub merge_head_oid: Option<String>,
    pub selected_repo_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HeadBaseline {
    symref: Option<String>,
    oid: Option<String>,
    merge_in_progress: bool,
    merge_head_oid: Option<String>,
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
    HeadBaseline {
        symref,
        oid,
        merge_in_progress,
        merge_head_oid,
    }
}

async fn read_real_index_facts(
    repo_root: &str,
    git_dir_path: &Path,
    has_head: bool,
    merge_in_progress: bool,
) -> RealIndexFacts {
    let mut facts = RealIndexFacts {
        staged_paths: HashSet::new(),
        staged_deletions: HashSet::new(),
        staged_renames: Vec::new(),
    };
    if !git_dir_path.join("index").exists() {
        return facts;
    }

    if has_head {
        if let Some(stdout) = run_git_stdout_ok(
            repo_root,
            &[
                "--no-optional-locks",
                "-c",
                "core.quotePath=false",
                "diff",
                "--cached",
                "--find-renames",
                "--name-status",
                "-z",
            ],
        )
        .await
        {
            let raw = String::from_utf8_lossy(&stdout);
            let mut fields = raw.split('\0').filter(|s| !s.is_empty());
            while let Some(status_token) = fields.next() {
                let kind = status_token.chars().next().unwrap_or('M');
                if kind == 'R' || kind == 'C' {
                    let (Some(from), Some(to)) = (fields.next(), fields.next()) else {
                        break;
                    };
                    if kind == 'R' {
                        facts.staged_paths.insert(from.to_string());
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
        }
    } else if let Some(stdout) = run_git_stdout_ok(
        repo_root,
        &[
            "--no-optional-locks",
            "-c",
            "core.quotePath=false",
            "ls-files",
            "-z",
        ],
    )
    .await
    {
        for p in String::from_utf8_lossy(&stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
        {
            facts.staged_paths.insert(p.to_string());
        }
    }

    if merge_in_progress {
        if let Some(stdout) = run_git_stdout_ok(
            repo_root,
            &[
                "--no-optional-locks",
                "-c",
                "core.quotePath=false",
                "ls-files",
                "--unmerged",
                "-z",
            ],
        )
        .await
        {
            for rec in String::from_utf8_lossy(&stdout)
                .split('\0')
                .filter(|s| !s.is_empty())
            {
                if let Some((_, p)) = rec.split_once('\t') {
                    facts.staged_paths.insert(p.to_string());
                }
            }
        }
    }

    facts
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
    let facts = read_real_index_facts(&repo_root, &git_dir_path, has_head, merge_in_progress).await;

    let new_to_old: HashMap<&str, &str> = facts
        .staged_renames
        .iter()
        .map(|(old_p, new_p)| (new_p.as_str(), old_p.as_str()))
        .collect();
    let repo_root_path = Path::new(&repo_root);

    let mut selected_set: BTreeSet<String> = BTreeSet::new();
    let mut to_remove: BTreeSet<String> = BTreeSet::new();
    let mut to_add_force: BTreeSet<String> = BTreeSet::new();
    let mut to_add_normal: BTreeSet<String> = BTreeSet::new();

    let classify_single = |repo_rel: String,
                           to_remove: &mut BTreeSet<String>,
                           to_add_force: &mut BTreeSet<String>,
                           to_add_normal: &mut BTreeSet<String>| {
        if facts.staged_deletions.contains(&repo_rel) {
            to_remove.insert(repo_rel);
        } else if facts.staged_paths.contains(&repo_rel) {
            to_add_force.insert(repo_rel);
        } else {
            to_add_normal.insert(repo_rel);
        }
    };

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
                {
                    to_remove.insert(old_repo);
                } else {
                    classify_single(
                        old_repo,
                        &mut to_remove,
                        &mut to_add_force,
                        &mut to_add_normal,
                    );
                }
                selected_set.insert(new_repo.clone());
                classify_single(
                    new_repo,
                    &mut to_remove,
                    &mut to_add_force,
                    &mut to_add_normal,
                );
                continue;
            }
        }

        if let Some(&old_repo) = new_to_old.get(cand.as_str()) {
            if !repo_root_path.join(old_repo).exists()
                || facts.staged_deletions.contains(old_repo)
            {
                selected_set.insert(old_repo.to_string());
                to_remove.insert(old_repo.to_string());
            }
        }

        selected_set.insert(cand.clone());
        classify_single(
            cand,
            &mut to_remove,
            &mut to_add_force,
            &mut to_add_normal,
        );
    }

    to_add_force.retain(|p| !to_remove.contains(p));
    to_add_normal.retain(|p| !to_remove.contains(p) && !to_add_force.contains(p));

    if merge_in_progress && facts.staged_paths.iter().any(|p| !selected_set.contains(p)) {
        return Err(AppCommandError::external_command(
            "git commit failed",
            "cannot do a partial commit during a merge",
        ));
    }

    let scratch = if merge_in_progress {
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

    let to_remove_vec: Vec<String> = to_remove.into_iter().collect();
    for chunk in to_remove_vec.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec![
            "rm".to_string(),
            "--cached".to_string(),
            "-q".to_string(),
            "--ignore-unmatch".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_with_index(&repo_root, &scratch.path, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("rm --cached", &out.stderr));
        }
    }

    let to_add_force_vec: Vec<String> = to_add_force.into_iter().collect();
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

    let to_add_normal_vec: Vec<String> = to_add_normal.into_iter().collect();
    for chunk in to_add_normal_vec.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec!["add".to_string(), "-A".to_string(), "--".to_string()];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_git_with_index(&repo_root, &scratch.path, &arg_refs).await?;
        if !out.status.success() {
            return Err(git_command_error("add", &out.stderr));
        }
    }

    Ok(SelectiveCommitIndex {
        scratch,
        repo_root,
        git_dir_path,
        has_head,
        head_symref: baseline.symref,
        head_oid: baseline.oid,
        merge_in_progress,
        merge_head_oid: baseline.merge_head_oid,
        selected_repo_paths: selected_set.into_iter().collect(),
    })
}

/// Verify that `HEAD` (symbolic target, commit OID, and merge state) still
/// matches the exact baseline [`SelectiveCommitIndex`] was seeded from.
pub async fn verify_selective_commit_baseline(
    plan: &SelectiveCommitIndex,
) -> Result<(), AppCommandError> {
    let now = read_head_baseline(&plan.repo_root, &plan.git_dir_path).await;
    if now.symref != plan.head_symref
        || now.oid != plan.head_oid
        || now.merge_in_progress != plan.merge_in_progress
        || now.merge_head_oid != plan.merge_head_oid
    {
        return Err(AppCommandError::external_command(
            "git commit aborted",
            "Repository HEAD changed concurrently while preparing selective commit; please retry",
        ));
    }
    Ok(())
}

async fn resolve_created_commit_oid(
    repo_root: &str,
    scratch_index: &Path,
    commit_stdout: &[u8],
) -> Option<String> {
    let tree_out = run_git_with_index(repo_root, scratch_index, &["write-tree"])
        .await
        .ok()
        .filter(|o| o.status.success())?;
    let expected_tree = String::from_utf8_lossy(&tree_out.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if expected_tree.is_empty() {
        return None;
    }

    // 1. Parse candidate abbreviated OIDs from `git commit`'s summary header
    // (`[<branch> <oid>] <subject>` or `[<branch> (root-commit) <oid>] <subject>`).
    // Git's `print_commit_summary` formats the exact `commit_oid` created by
    // this invocation even if a `post-commit` hook advances `HEAD` further.
    let first_line = String::from_utf8_lossy(commit_stdout)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    for (idx, _) in first_line.match_indices(']') {
        let prefix = &first_line[..idx];
        let Some(hex_token) = prefix.rsplit(' ').next() else {
            continue;
        };
        let is_hex_oid =
            (7..=40).contains(&hex_token.len()) && hex_token.bytes().all(|b| b.is_ascii_hexdigit());
        if !is_hex_oid {
            continue;
        }
        let Some(full_oid) = run_git_trimmed_line_ok(
            repo_root,
            &[
                "rev-parse",
                "-q",
                "--verify",
                &format!("{hex_token}^{{commit}}"),
            ],
        )
        .await
        else {
            continue;
        };
        let tree = run_git_trimmed_line_ok(
            repo_root,
            &["rev-parse", "-q", "--verify", &format!("{full_oid}^{{tree}}")],
        )
        .await;
        if tree.as_deref() == Some(expected_tree.as_str()) {
            return Some(full_oid);
        }
    }

    // 2. Fallback: scan recent commits reachable from HEAD matching the exact
    // scratch index tree OID.
    let rev_list = run_git_stdout_ok(repo_root, &["rev-list", "-n", "16", "HEAD"]).await?;
    for cand in String::from_utf8_lossy(&rev_list)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let tree = run_git_trimmed_line_ok(
            repo_root,
            &["rev-parse", "-q", "--verify", &format!("{cand}^{{tree}}")],
        )
        .await;
        if tree.as_deref() == Some(expected_tree.as_str()) {
            return Some(cand.to_string());
        }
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

    let Some(our_oid) =
        resolve_created_commit_oid(&plan.repo_root, &plan.scratch.path, &commit_output.stdout)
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
    let current_head = run_git_trimmed_line_ok(
        &plan.repo_root,
        &["rev-parse", "-q", "--verify", "HEAD^{commit}"],
    )
    .await;
    if current_head.as_deref() != Some(landed_oid) {
        return;
    }

    if plan.merge_in_progress {
        match run_git_raw(&plan.repo_root, &["reset", "-q", landed_oid]).await {
            Ok(out) if !out.status.success() => {
                tracing::warn!(
                    target: "codeg_lib::git_repo",
                    "[git_repo] failed to reset merged index in {}: {}",
                    plan.repo_root,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            _ => {}
        }
        let _ =
            run_git_raw(&plan.repo_root, &["update-index", "-q", "--refresh", "--unmerged"]).await;
        return;
    }

    let mut sync_paths: BTreeSet<String> = plan.selected_repo_paths.iter().cloned().collect();
    let diff_args: Vec<String> = match plan.head_oid.as_deref() {
        Some(base_oid) => vec![
            "-c".to_string(),
            "core.quotePath=false".to_string(),
            "diff-tree".to_string(),
            "--no-commit-id".to_string(),
            "--name-only".to_string(),
            "-r".to_string(),
            "-z".to_string(),
            base_oid.to_string(),
            landed_oid.to_string(),
        ],
        None => vec![
            "-c".to_string(),
            "core.quotePath=false".to_string(),
            "diff-tree".to_string(),
            "--no-commit-id".to_string(),
            "--name-only".to_string(),
            "-r".to_string(),
            "--root".to_string(),
            "-z".to_string(),
            landed_oid.to_string(),
        ],
    };
    let diff_arg_refs: Vec<&str> = diff_args.iter().map(String::as_str).collect();
    if let Some(stdout) = run_git_stdout_ok(&plan.repo_root, &diff_arg_refs).await {
        for p in String::from_utf8_lossy(&stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
        {
            sync_paths.insert(p.to_string());
        }
    }

    let sync_vec: Vec<String> = sync_paths.into_iter().collect();
    for chunk in sync_vec.chunks(PATHSPEC_BATCH_SIZE) {
        let mut args = vec![
            "reset".to_string(),
            "-q".to_string(),
            landed_oid.to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().map(|p| top_literal_pathspec(p)));
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        match run_git_raw(&plan.repo_root, &arg_refs).await {
            Ok(out) if !out.status.success() => {
                tracing::warn!(
                    target: "codeg_lib::git_repo",
                    "[git_repo] failed to sync real index after selective commit in {}: {}",
                    plan.repo_root,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            _ => {}
        }
    }

    let _ = run_git_raw(&plan.repo_root, &["update-index", "-q", "--refresh", "--unmerged"]).await;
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
}
