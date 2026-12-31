//! Per-sync worker state. Child spend is re-attributed to the current
//! parent turns, never added to an already folded total.
use super::*;
use crate::parsers::{usage_blocks, usage_cursor::file_stamp};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

mod watch_codec;

type Stamp = [u8; 32];
type Frames = BTreeMap<String, Vec<u8>>;

#[derive(Default, Serialize, Deserialize)]
struct Watch {
    // Only identifiers are stored. They are looked up in a trusted
    // inventory, never joined to a directory to construct paths.
    children: BTreeMap<String, Option<Stamp>>,
    bases: BTreeMap<String, Stamp>,
    owners: BTreeMap<String, String>,
}

impl Watch {
    fn changed(&self, snapshot: &RolloutSnapshot) -> bool {
        self.children.iter().any(|(id, old)| {
            match snapshot.current_first_max.get(id) {
                None => old.is_some(),
                Some((_, path)) => file_stamp(path).map_or(true, |s| Some(s) != *old),
            }
        }) || self.bases.iter().any(|(id, old)| {
            snapshot.by_rollout_id.get(id)
                .is_none_or(|p| file_stamp(p).map_or(true, |s| s != *old))
        })
    }
}


// Windows already records directory mtimes during the accounting walk.
// Cache only the names referenced by watches, never the full inventory.
// A content append need not change a directory mtime, so always re-stat
// the actual dependencies. Any topology uncertainty requires a fresh walk.
#[cfg(not(unix))]
#[derive(Default)]
struct Paths {
    dirs: Vec<(PathBuf, std::time::SystemTime)>,
    children: HashMap<String, Option<PathBuf>>,
    bases: HashMap<String, PathBuf>,
}

// Keep independent, bounded watch inventories for alternating CODEX_HOME
// values. An account's sessions root can itself be inside another's walk.
#[cfg(not(unix))]
#[derive(Default)]
struct Roots(Vec<(PathBuf, Paths)>);

#[cfg(not(unix))]
impl Roots {
    fn index(&mut self, root: &Path) -> &mut Paths {
        const LIMIT: usize = 4;
        let entry = if let Some(i) = self.0.iter().position(|(path, _)| path == root) {
            self.0.remove(i)
        } else {
            if self.0.len() == LIMIT {
                self.0.remove(0);
            }
            (root.to_owned(), Paths::default())
        };
        self.0.push(entry);
        &mut self.0.last_mut().expect("just inserted").1
    }
}

#[cfg(not(unix))]
fn paths() -> &'static Mutex<Roots> {
    static CACHE: OnceLock<Mutex<Roots>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

#[cfg(not(unix))]
impl Paths {
    fn remember(&mut self, snapshot: &RolloutSnapshot, watch: &Watch) {
        if !snapshot.tracked_dirs_complete || snapshot.tracked_dirs.is_empty() {
            *self = Self::default();
            return;
        }
        if self.dirs != snapshot.tracked_dirs {
            *self = Self { dirs: snapshot.tracked_dirs.clone(), ..Default::default() };
        }
        for id in watch.children.keys() {
            self.children.insert(id.clone(), snapshot.current_first_max.get(id).map(|(_, p)| p.clone()));
        }
        for id in watch.bases.keys() {
            if let Some(path) = snapshot.by_rollout_id.get(id) {
                self.bases.insert(id.clone(), path.clone());
            }
        }
        if self.children.len() + self.bases.len() > 2048 {
            *self = Self::default();
        }
    }

    fn valid(&self, root: &Path) -> bool {
        self.valid_at(root, std::time::SystemTime::now())
    }

    fn valid_at(&self, root: &Path, now: std::time::SystemTime) -> bool {
        let archived = root.with_file_name("archived_sessions");
        self.dirs.first().is_some_and(|(dir, _)| dir == root)
            && archived.try_exists().ok() == Some(self.dirs.iter().any(|(dir, _)| *dir == archived))
            && self.dirs.iter().all(|(dir, t)| {
                fs::metadata(dir)
                    .and_then(|m| m.modified())
                    .is_ok_and(|mtime| {
                        mtime == *t
                            && now
                                .duration_since(*t)
                                .is_ok_and(|age| age >= CODEX_PATH_CACHE_MIN_DIR_AGE)
                    })
            })
    }

    fn changed(&self, watch: &Watch) -> Option<bool> {
        for (id, old) in &watch.children {
            match self.children.get(id)? {
                Some(path) if file_stamp(path).ok().as_ref() == old.as_ref() && old.is_some() => {}
                None if old.is_none() => {}
                _ => return Some(true),
            }
        }
        for (id, old) in &watch.bases {
            if file_stamp(self.bases.get(id)?).ok().as_ref() != Some(old) {
                return Some(true);
            }
        }
        Some(false)
    }
}

impl UsageBatch {
    /// Stat only sources referenced by existing parents. No log bodies,
    /// timers or writes. An actual sync can reuse this same pass inventory.
    pub fn changed_children(
        &self,
        env: &AgentEnv,
        rows: &[(i32, String, Vec<u8>)],
    ) -> Result<HashSet<i32>, ParseError> {
        if rows.is_empty() {
            return Ok(HashSet::new());
        }
        let parser = CodexParser::for_env(env).with_usage_batch(self.clone());
        let watches: Vec<_> = rows.iter().map(|(id, external, data)| {
            (*id, Watch::decode(external, data))
        }).collect();
        #[cfg(not(unix))]
        if let Ok(mut roots) = paths().lock() {
            let index = roots.index(&parser.base_dir);
            if index.valid(&parser.base_dir) {
                let mut changed = HashSet::new();
                let complete = watches.iter().all(|(id, watch)| {
                    let state = watch.as_ref().map_or(Some(true), |w| index.changed(w));
                    if state == Some(true) {
                        changed.insert(*id);
                    }
                    state.is_some()
                });
                if complete {
                    return Ok(changed);
                }
            }
        }
        let snapshot = parser.usage_snapshot()?;
        #[cfg(not(unix))]
        if let Ok(mut roots) = paths().lock() {
            let index = roots.index(&parser.base_dir);
            for (_, watch) in &watches {
                if let Some(watch) = watch {
                    index.remember(&snapshot, watch);
                }
            }
        }
        Ok(watches.into_iter().filter_map(|(id, watch)| {
            watch.is_none_or(|w| w.changed(&snapshot)).then_some(id)
        }).collect())
    }
}

#[derive(Default)]
pub(super) struct Workers {
    root: String,
    previous: Frames,
    old: Watch,
    unverifiable: bool,
    next: Frames,
    watch: Watch,
}

fn safe(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl Workers {
    pub(super) fn missing(&mut self, parent: &str, id: &str) -> Result<(), ParseError> {
        if self.unverifiable || self.old.owners.get(id).is_some_and(|owner| owner == parent) {
            return Err(ParseError::InvalidData("previously billed worker is missing".into()));
        }
        if safe(id) {
            self.watch.children.insert(id.to_owned(), None);
        }
        Ok(())
    }

    pub(super) fn read(
        &mut self,
        parser: &CodexParser,
        snapshot: &RolloutSnapshot,
        parent: &str,
        id: &str,
        path: &Path,
    ) -> Result<CodexChildRollout, ParseError> {
        let stamp = file_stamp(path)?;
        let key = format!("c:{:x}", Sha256::digest(id.as_bytes()));
        let previous = self.previous.get(&key)
            .and_then(|bytes| usage_blocks::unpack_block(&self.root, &key, bytes));
        let (child, raw, bases) = child_usage::read(parser, path, snapshot, previous.as_deref())?;
        if file_stamp(path)? != stamp {
            return Err(ParseError::InvalidData("worker changed during sync".into()));
        }
        if child.parent.as_deref() != Some(parent)
            && (self.old.owners.get(id).is_some_and(|owner| owner == parent)
                || (self.unverifiable && child.parent.is_none()))
        {
            return Err(ParseError::InvalidData("previously billed worker lost its owner".into()));
        }
        if !safe(id) || !safe(parent) {
            return Ok(child);
        }
        self.watch.children.insert(id.to_owned(), Some(stamp));
        if child.parent.as_deref() == Some(parent) {
            self.watch.owners.insert(id.to_owned(), parent.to_owned());
            for base in bases {
                if let Some(file) = snapshot.by_rollout_id.get(&base) {
                    self.watch.bases.insert(base, file_stamp(file)?);
                }
            }
            if let Some(raw) = raw {
                let frame = if previous.as_ref() == Some(&raw) {
                    self.previous.remove(&key)
                } else {
                    usage_blocks::pack_block(&self.root, &key, &raw)
                };
                if let Some(frame) = frame {
                    self.next.insert(key, frame);
                }
            }
        }
        Ok(child)
    }

    fn finish(mut self) -> Frames {
        if !self.watch.children.is_empty() {
            if let Some(frame) = self.watch.encode(&self.root) {
                self.next.insert("watch".into(), frame);
            }
        }
        self.next
    }
}

impl CodexParser {
    pub(super) fn account_with_cache(
        &self,
        id: &str,
        previous: Option<&[u8]>,
        full: bool,
    ) -> Result<(ConversationDetail, Option<Vec<u8>>), ParseError> {
        let (main, parts) = previous.map(|b| usage_blocks::decode(id, b)).unwrap_or_default();
        let old = parts.get("watch").and_then(|b| Watch::decode(id, b));
        let mut workers = Workers {
            root: id.to_owned(),
            unverifiable: old.is_none() && parts.contains_key("watch"),
            old: old.unwrap_or_default(),
            previous: if full { Frames::new() } else { parts },
            ..Default::default()
        };
        let (detail, state) = if full {
            let snapshot = self.usage_snapshot()?;
            let path = snapshot.path_for_thread(id)
                .ok_or_else(|| ParseError::ConversationNotFound(id.to_owned()))?;
            let result = self.parse_records(path, id, Some(&snapshot), None, Some(&mut workers))?;
            #[cfg(unix)]
            let result = result.0;
            (result, None)
        } else {
            self.read_usage(id, main.as_deref(), Some(&mut workers))?
        };
        #[cfg(not(unix))]
        if self.usage_batch.is_some() && !workers.watch.children.is_empty() {
            let snapshot = self.usage_snapshot()?;
            if let Ok(mut roots) = paths().lock() {
                roots.index(&self.base_dir).remember(&snapshot, &workers.watch);
            }
        }
        let next = usage_blocks::store(id, state, workers.finish());
        Ok((detail, next))
    }
}

#[cfg(all(test, not(unix)))]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn watch_roots_survive_alternation_and_isolate_same_named_children() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a/sessions");
        let b = dir.path().join("b/sessions");
        let nested = a.join("other/sessions");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&b).unwrap();
        let mut roots = Roots::default();
        let watch = |root: &Path, data: &[u8]| {
            let path = root.join("rollout-2026-12-27T12-00-00-worker.jsonl");
            fs::write(&path, data).unwrap();
            let mut watch = Watch::default();
            watch.children.insert("worker".into(), Some(file_stamp(&path).unwrap()));
            watch
        };
        let first = watch(&a, b"first");
        let second = watch(&b, b"second");
        roots.index(&a).remember(&scan_rollouts(&a, true), &first);
        roots.index(&b).remember(&scan_rollouts(&b, true), &second);
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        assert!(roots.index(&a).valid_at(&a, later));
        assert!(!roots.index(&a).valid_at(&nested, later));
        assert!(roots.index(&b).valid_at(&b, later));
        assert_eq!(roots.index(&a).changed(&first), Some(false));
        assert_eq!(roots.index(&b).changed(&first), Some(true));
        assert_eq!(roots.index(&b).changed(&second), Some(false));
        for i in 0..6 {
            roots.index(&dir.path().join(i.to_string()));
        }
        assert!(roots.0.len() <= 4);
        assert_eq!(roots.index(&a).changed(&first), None);
    }

    #[test]
    fn remembered_paths_check_content_changes_and_directory_topology() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessions");
        fs::create_dir(&root).unwrap();
        let child = root.join("rollout-2026-12-27T12-00-00-worker.jsonl");
        fs::write(&child, b"first\n").unwrap();
        let mut watch = Watch::default();
        watch.children.insert("worker".into(), Some(file_stamp(&child).unwrap()));
        let mut paths = Paths::default();
        paths.remember(&scan_rollouts(&root, true), &watch);
        // Freshly written directories must not be trusted within the 2s mtime window.
        assert!(!paths.valid(&root));
        let settled = std::time::SystemTime::now()
            + CODEX_PATH_CACHE_MIN_DIR_AGE
            + std::time::Duration::from_secs(1);
        assert!(paths.valid_at(&root, settled));
        assert_eq!(paths.changed(&watch), Some(false));
        fs::OpenOptions::new().append(true).open(&child).unwrap().write_all(b"more\n").unwrap();
        assert_eq!(paths.changed(&watch), Some(true));
        fs::create_dir(dir.path().join("archived_sessions")).unwrap();
        assert!(!paths.valid_at(&root, settled));
        assert!(!paths.valid_at(&dir.path().join("other"), settled));
    }
}

#[cfg(test)]
mod unverifiable_tests {
    use super::*;
    use serde_json::json;

    fn row(ordinal: u32, kind: &str, payload: serde_json::Value) -> String {
        let timestamp = format!("2026-12-27T12:00:{ordinal:02}Z");
        format!(
            "{}\n",
            json!({"type": kind, "timestamp": timestamp, "ordinal": ordinal, "payload": payload})
        )
    }

    fn tokens(ordinal: u32, input: u64) -> String {
        row(
            ordinal,
            "event_msg",
            json!({"type": "token_count", "info": {"total_token_usage": {
                "input_tokens": input, "output_tokens": 2, "cached_input_tokens": 0
            }}}),
        )
    }

    #[test]
    fn unverifiable_watch_recovers_borrowed_and_grandchild_workers_while_rejecting_headerless() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessions");
        std::fs::create_dir(&root).unwrap();
        let path = |sec: u32, id: &str| {
            root.join(format!("rollout-2026-12-27T12-00-{sec:02}-{id}.jsonl"))
        };
        let parent = "parent-1";
        let child = "child-a";
        // Sort order puts grandchild after child so BTreeSet pop visits (parent, grandchild) first.
        let grandchild = "child-z";
        let borrowed = "borrowed-b";
        std::fs::write(
            path(0, parent),
            [
                row(0, "session_meta", json!({"id": parent})),
                row(1, "event_msg", json!({"type": "user_message", "message": "go"})),
                row(2, "event_msg", json!({"type": "agent_message", "message": "ok"})),
                tokens(3, 100),
                row(4, "event_msg", json!({"type": "item_completed", "item": {
                    "type": "SubAgentActivity", "id": "c1", "agent_thread_id": child, "kind": "started"
                }})),
                row(5, "event_msg", json!({"type": "item_completed", "item": {
                    "type": "SubAgentActivity", "id": "c2", "agent_thread_id": grandchild, "kind": "started"
                }})),
                row(6, "event_msg", json!({"type": "item_completed", "item": {
                    "type": "SubAgentActivity", "id": "c3", "agent_thread_id": borrowed, "kind": "started"
                }})),
            ]
            .concat(),
        )
        .unwrap();
        std::fs::write(
            path(1, child),
            [
                row(0, "session_meta", json!({"id": child, "parent_thread_id": parent})),
                tokens(1, 20),
                row(2, "event_msg", json!({"type": "item_completed", "item": {
                    "type": "SubAgentActivity", "id": "c4", "agent_thread_id": grandchild, "kind": "started"
                }})),
            ]
            .concat(),
        )
        .unwrap();
        std::fs::write(
            path(2, grandchild),
            [
                row(0, "session_meta", json!({"id": grandchild, "parent_thread_id": child})),
                tokens(1, 30),
            ]
            .concat(),
        )
        .unwrap();
        std::fs::write(
            path(3, borrowed),
            [
                row(0, "session_meta", json!({"id": borrowed, "parent_thread_id": "other-parent"})),
                tokens(1, 500),
            ]
            .concat(),
        )
        .unwrap();

        let damaged = usage_blocks::watch_only(vec![0]).unwrap();
        let parser = CodexParser::with_base_dir(root.clone());
        for full in [false, true] {
            let (detail, next) = parser
                .account_with_cache(parent, Some(&damaged), full)
                .unwrap();
            let turn_input: u64 = detail
                .turns
                .iter()
                .filter_map(|t| t.usage.as_ref())
                .map(|u| u.input_tokens)
                .sum();
            assert_eq!(turn_input, 150);
            assert!(next.is_some());
        }

        // A worker that lost its parent header entirely still fails closed under damaged watch.
        std::fs::write(path(1, child), [tokens(1, 20)].concat()).unwrap();
        assert!(parser.account_with_cache(parent, Some(&damaged), false).is_err());
        assert!(parser.account_with_cache(parent, Some(&damaged), true).is_err());
    }
}
