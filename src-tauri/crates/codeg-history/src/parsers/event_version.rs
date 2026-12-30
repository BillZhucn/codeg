//! Source validation for the interactive, reduced history cache. Nothing
//! here opens a live session or persists conversation text.

use std::path::{Path, PathBuf};

use super::{AgentEnv, AgentParser, ParseError};
use crate::history_events::AgentEvent;
use crate::models::AgentType;

type Check = dyn Fn(&AgentEnv, &str) -> bool + Send + Sync;

/// A source-specific proof for one successful history read. Check it both
/// before publishing and before serving another page. No launch environment
/// (which can contain credentials) is retained.
pub struct EventVersion {
    bytes: usize,
    check: Box<Check>,
}

impl EventVersion {
    pub(super) fn new(
        bytes: usize,
        check: impl Fn(&AgentEnv, &str) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self { bytes, check: Box::new(check) }
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn current(&self, env: &AgentEnv, id: &str) -> bool {
        (self.check)(env, id)
    }
}

#[derive(PartialEq, Eq)]
struct Version {
    modified: std::time::SystemTime,
    size: u64,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
    #[cfg(not(unix))]
    token: super::detail_cache::StrongFileToken,
}

impl Version {
    fn of(path: &Path) -> Option<Self> {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        if !metadata.is_file() {
            return None;
        }
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino(), metadata.ctime(), metadata.ctime_nsec())
        };
        #[cfg(not(unix))]
        let token = if path.extension().is_some_and(|ext| ext == "json") {
            super::detail_cache::strong_file_token_exact(path)
        } else {
            super::detail_cache::strong_file_token_append_only(path)
        };
        Some(Self {
            modified: metadata.modified().ok()?,
            size: metadata.len(),
            #[cfg(unix)]
            identity,
            #[cfg(not(unix))]
            token: token.verified()?.clone(),
        })
    }
}

/// Record the primary and every referenced input, including absent optional
/// sidecars. An unreadable input invalidates the entire read.
#[derive(Default)]
pub(super) struct Files {
    entries: Vec<(PathBuf, Option<Version>)>,
    pub(super) incomplete: bool,
}

impl Files {
    pub(super) fn watch(&mut self, path: &Path, optional: bool) {
        if self.incomplete || self.entries.len() >= 512 {
            self.incomplete = true;
            return;
        }
        let version = Version::of(path);
        if version.is_none() && !(optional && matches!(path.try_exists(), Ok(false))) {
            self.incomplete = true;
            return;
        }
        self.entries.push((path.to_owned(), version));
    }

    pub(super) fn current(&self) -> bool {
        !self.incomplete && !self.entries.is_empty() && self.entries.iter().all(|(path, expected)| {
            match expected {
                Some(saved) => Version::of(path).as_ref() == Some(saved),
                None => matches!(path.try_exists(), Ok(false)),
            }
        })
    }

    pub(super) fn bytes(&self) -> usize {
        self.entries.iter().map(|(path, _)| path.as_os_str().len() + 256).sum()
    }
}

/// The same parser and routing-frame removal as normal history. A source
/// without a complete change detector returns no version and is never reused.
pub fn versioned_events(
    kind: AgentType,
    env: &AgentEnv,
    id: &str,
    label: &str,
) -> Result<(Vec<AgentEvent>, Option<EventVersion>), ParseError> {
    let (events, version) = match kind {
        AgentType::Codex => super::codex::CodexParser::for_env(env).versioned_events(id, label)?,
        AgentType::ClaudeCode => {
            let before = claude_files(env, id);
            let parser = super::claude::ClaudeParser::for_env(env);
            let events = parser.read_events(id, label)?;
            let version = before.map(|(path, files, children)| {
                let bytes = files.bytes() + path.as_os_str().len()
                    + children.iter().map(|p| p.as_os_str().len() + 48).sum::<usize>();
                EventVersion::new(bytes, move |env, id| {
                    let root = super::claude::resolve_claude_projects_dir_for_env(env);
                    super::claude::find_session_file_in(&root, id).as_ref() == Some(&path)
                        && super::claude::clear_rollover(env, id).is_none()
                        && super::subagent_transcript_paths_checked(&path).ok().as_ref() == Some(&children)
                        && files.current()
                })
            });
            (events, version)
        }
        AgentType::Antigravity => {
            super::antigravity::AntigravityParser::for_env(env).versioned_events(id, label)?
        }
        _ => return Ok((super::build_agent_parser(kind, env).read_events(id, label)?, None)),
    };
    Ok((super::without_event_frames(events), version))
}

fn claude_files(env: &AgentEnv, id: &str) -> Option<(PathBuf, Files, Vec<PathBuf>)> {
    let root = super::claude::resolve_claude_projects_dir_for_env(env);
    let path = super::claude::find_session_file_in(&root, id)?;
    let mut files = Files::default();
    files.watch(&path, false);
    files.watch(&path.with_extension("").join("rewind.json"), true);
    let children = super::subagent_transcript_paths_checked(&path).ok()?;
    for child in &children {
        files.watch(child, false);
        files.watch(&child.with_extension("meta.json"), true);
    }
    (!files.incomplete).then_some((path, files, children))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_and_new_sidecar_invalidate_an_existing_read() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("session.jsonl");
        let meta = tmp.path().join("rewind.json");
        std::fs::write(&path, "{}\n").unwrap();
        let mut files = Files::default();
        files.watch(&path, false);
        files.watch(&meta, true);
        assert!(files.current());
        std::fs::write(&meta, "{}").unwrap();
        assert!(!files.current());
        let mut files = Files::default();
        files.watch(&path, false);
        std::fs::write(&path, "{}\n{}\n").unwrap();
        assert!(!files.current());
        let mut missing = Files::default();
        missing.watch(&tmp.path().join("missing"), false);
        assert!(!missing.current());
    }
}
