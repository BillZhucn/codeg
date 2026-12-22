//! One watcher per open trusted document. Watch parent directories so that
//! editor save-by-rename works. Do not recurse through the workspace.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

use super::{DocGrant, DocGuests};
use crate::browser::registry::BrowserRegistry;
use crate::commands::browser::reload_document;

pub(super) struct LiveReload {
    watcher: RecommendedWatcher,
    directories: HashSet<PathBuf>,
    files: Arc<Mutex<HashSet<PathBuf>>>,
}

// Windows watchers may return the spelling without the extended path
// prefix. This key is only for event matching, never for access checks.
fn event_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let name = path.to_string_lossy().replace('/', "\\").to_lowercase();
        if let Some(tail) = name.strip_prefix(r"\\?\unc\") {
            return PathBuf::from(format!(r"\\{tail}"));
        }
        PathBuf::from(name.strip_prefix(r"\\?\").unwrap_or(&name))
    }
    #[cfg(not(windows))]
    path.to_path_buf()
}

fn relevant(event: &notify::Event, files: &HashSet<PathBuf>) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    event.paths.iter().any(|path| files.contains(&event_key(path)))
}

/// Track each link and the first missing component along the actual walk.
/// Only watch an in-root parent. The link itself can change even when the
/// target is missing or outside the boundary.
fn request_watch_targets(root: &Path, rel: &Path) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    let _ = super::walk_links_observing(root, rel, |path| {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return };
        if let Ok(dir) = parent.canonicalize() {
            if dir.starts_with(root) {
                targets.push(dir.join(name));
            }
        }
    });
    targets
}

impl LiveReload {
    fn start(app: &AppHandle, grant: &Arc<DocGrant>) -> notify::Result<Self> {
        let files = Arc::new(Mutex::new(HashSet::new()));
        let filter = files.clone();
        let (tx, mut rx) = mpsc::channel::<()>(1);
        let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            match result {
                Ok(event) => {
                    if relevant(&event, &filter.lock().unwrap_or_else(|p| p.into_inner())) {
                        let _ = tx.try_send(());
                    }
                }
                Err(err) => tracing::warn!("[browser] HTML preview watch error: {err}"),
            }
        })?;
        let mut live = Self { watcher, directories: HashSet::new(), files };
        live.track(grant.entry())?;
        let weak = Arc::downgrade(grant);
        let app = app.clone();
        // Only the watcher owns the sender. Dropping it on last unbind or
        // revocation cancels the pending work and releases the app handle.
        tauri::async_runtime::spawn(async move {
            while rx.recv().await.is_some() {
                loop {
                    match tokio::time::timeout(Duration::from_millis(180), rx.recv()).await {
                        Ok(Some(())) => {}
                        Ok(None) => return,
                        Err(_) => break,
                    }
                }
                let Some(grant) = weak.upgrade() else { return };
                let guests = app.state::<DocGuests>();
                let registry = app.state::<BrowserRegistry>();
                for id in guests.tabs_of(&grant) {
                    if let Some(surface) = registry.surface(&id) {
                        if let Err(err) = reload_document(
                            &app, &registry, &id, &surface, &grant.document_url(),
                        ) {
                            tracing::warn!("[browser] live preview reload failed: {err}");
                        }
                    }
                }
            }
        });
        Ok(live)
    }

    /// Observe an unresolved resource or link itself alongside its target.
    /// Only a real, confined parent may be added as a watch directory.
    pub(super) fn track_request(&mut self, root: &Path, rel: &Path) {
        for target in request_watch_targets(root, rel) {
            if let Err(err) = self.track(&target) {
                tracing::warn!("[browser] cannot watch pending HTML resource: {err}");
            }
        }
    }

    pub(super) fn track(&mut self, file: &Path) -> notify::Result<()> {
        let Some(parent) = file.parent() else { return Ok(()) };
        // A looping fetch must not allocate a watcher per directory forever.
        if !self.directories.contains(parent) {
            if self.directories.len() >= 128 {
                return Ok(());
            }
            self.watcher.watch(parent, RecursiveMode::NonRecursive)?;
            self.directories.insert(parent.to_owned());
        }
        let mut files = self.files.lock().unwrap_or_else(|p| p.into_inner());
        if files.len() < 4096 {
            files.insert(event_key(file));
        }
        Ok(())
    }
}

impl DocGuests {
    pub fn watch_document(&self, app: &AppHandle, grant: &Arc<DocGrant>) {
        let tabs = self.by_tab.lock().unwrap_or_else(|p| p.into_inner());
        if !tabs.values().any(|g| Arc::ptr_eq(g, grant)) {
            return;
        }
        let mut inner = grant.lock();
        if inner.trusted && inner.watch.is_none() {
            match LiveReload::start(app, grant) {
                Ok(live) => inner.watch = Some(live),
                Err(err) => tracing::warn!("[browser] cannot watch HTML preview: {err}"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, ModifyKind, RenameMode};

    #[test]
    fn generated_asset_follows_missing_directories_one_at_a_time() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let rel = Path::new("assets/charts/plot.js");
        for part in ["assets", "assets/charts", "assets/charts/plot.js"] {
            let target = root.join(part);
            assert_eq!(request_watch_targets(&root, rel), vec![target.clone()]);
            let event = notify::Event::new(EventKind::Create(notify::event::CreateKind::Any))
                .add_path(target.clone());
            assert!(relevant(&event, &HashSet::from([event_key(&target)])));
            if target.extension().is_none() {
                std::fs::create_dir(target).unwrap();
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn missing_directories_beyond_an_outside_link_are_not_watched() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("site");
        std::fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink(temp.path(), root.join("assets")).unwrap();
        assert_eq!(
            request_watch_targets(&root, Path::new("assets/missing/a.js")),
            vec![root.join("assets")]
        );
    }

    #[cfg(unix)]
    #[test]
    fn directory_link_retargeting_and_dangling_targets_are_observed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let assets = root.join("assets");
        let current = root.join("current");
        let rel = Path::new("assets/chart.js");
        std::fs::create_dir(root.join("v1")).unwrap();
        std::fs::write(root.join("v1/chart.js"), "chart").unwrap();
        std::os::unix::fs::symlink("current", &assets).unwrap();
        std::os::unix::fs::symlink("v1", &current).unwrap();
        let targets = request_watch_targets(&root, rel);
        assert_eq!(targets, vec![assets.clone(), current.clone()]);
        let files = targets.iter().map(|path| event_key(path)).collect();
        let rename = notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::To)))
            .add_path(current.clone());
        assert!(relevant(&rename, &files));
        std::fs::remove_file(&current).unwrap();
        std::os::unix::fs::symlink("v2", &current).unwrap();
        assert_eq!(request_watch_targets(&root, rel), vec![assets, current, root.join("v2")]);
    }

    #[test]
    fn atomic_save_matches_either_path_and_ignores_unrelated_changes_and_reads() {
        let file = PathBuf::from("preview/index.html");
        let other = PathBuf::from("preview/index.tmp");
        let files = HashSet::from([event_key(&file)]);
        let rename = notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path(other);
        assert!(!relevant(&rename, &files));
        assert!(relevant(&rename.add_path(file.clone()), &files));
        let read = notify::Event::new(EventKind::Access(AccessKind::Any)).add_path(file);
        assert!(!relevant(&read, &files));
    }
}
