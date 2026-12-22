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
    root: PathBuf,
    entry: PathBuf,
    changes: mpsc::Sender<()>,
    watcher: RecommendedWatcher,
    directories: HashSet<PathBuf>,
    filter: Arc<Mutex<WatchFilter>>,
    loaded: bool,
}

#[derive(Default)]
struct WatchFilter {
    files: HashSet<PathBuf>,
    directories: HashSet<PathBuf>,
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

impl WatchFilter {
    fn accepts(&self, event: &notify::Event) -> bool {
        use notify::event::ModifyKind;
        // Directory writes caused by unrelated siblings must not reload a
        // report. Renaming/removing an entire resource tree is different.
        relevant(event, &self.files)
            || (matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
            ) && relevant(event, &self.directories))
    }
}

impl LiveReload {
    fn attach(root: &Path, entry: &Path, changes: mpsc::Sender<()>) -> notify::Result<Self> {
        let filter = Arc::new(Mutex::new(WatchFilter::default()));
        let subscribed = filter.clone();
        let tx = changes.clone();
        let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            match result {
                Ok(event) => {
                    if subscribed.lock().unwrap_or_else(|p| p.into_inner()).accepts(&event) {
                        let _ = tx.try_send(());
                    }
                }
                Err(err) => tracing::warn!("[browser] HTML preview watch error: {err}"),
            }
        })?;
        let mut live = Self {
            root: root.to_owned(),
            entry: entry.to_owned(),
            changes,
            watcher,
            directories: HashSet::new(),
            filter,
            loaded: false,
        };
        live.track(entry)?;
        Ok(live)
    }

    fn start(app: &AppHandle, grant: &Arc<DocGrant>) -> notify::Result<Self> {
        let (tx, mut rx) = mpsc::channel::<()>(1);
        let live = Self::attach(grant.root(), grant.entry(), tx)?;
        let weak = Arc::downgrade(grant);
        let app = app.clone();
        // Only LiveReload owns senders. Dropping it on last unbind or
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

    /// A pathname may now name a different directory. Install the new
    /// entry watch before dropping the previous handles. Resources that
    /// are still used re-register as the fresh document requests them.
    pub(super) fn begin_page(&mut self) -> notify::Result<()> {
        if self.loaded {
            *self = Self::attach(&self.root, &self.entry, self.changes.clone())?;
        }
        self.loaded = true;
        Ok(())
    }

    pub(super) fn track(&mut self, file: &Path) -> notify::Result<()> {
        let Some(parent) = file.parent() else { return Ok(()) };
        if !parent.starts_with(&self.root) {
            return Ok(());
        }
        // Watch the parent of each intermediate directory for replacement,
        // never the entire subtree or anything above the preview root.
        for dir in parent.ancestors() {
            if self.directories.contains(dir) || self.directories.len() >= 128 {
                break;
            }
            self.watcher.watch(dir, RecursiveMode::NonRecursive)?;
            self.directories.insert(dir.to_owned());
            self.filter.lock().unwrap_or_else(|p| p.into_inner())
                .directories.insert(event_key(dir));
            if dir == self.root {
                break;
            }
        }
        let mut filter = self.filter.lock().unwrap_or_else(|p| p.into_inner());
        if filter.files.len() < 4096 {
            filter.files.insert(event_key(file));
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
    fn directory_replacement_rebinds_the_watch_and_drops_stale_resources() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let entry = root.join("index.html");
        let assets = root.join("assets");
        let script = assets.join("plot.js");
        std::fs::create_dir(&assets).unwrap();
        std::fs::write(&entry, "preview").unwrap();
        std::fs::write(&script, "v1").unwrap();
        let (tx, _rx) = mpsc::channel(1);
        let mut live = LiveReload::attach(&root, &entry, tx).unwrap();
        live.begin_page().unwrap();
        live.track(&script).unwrap();
        let old = live.filter.clone();
        let rename = notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::From)))
            .add_path(assets.clone());
        assert!(old.lock().unwrap().accepts(&rename));
        std::fs::rename(&assets, root.join("old")).unwrap();
        std::fs::create_dir(&assets).unwrap();
        std::fs::write(&script, "v2").unwrap();
        live.begin_page().unwrap();
        assert!(!Arc::ptr_eq(&live.filter, &old));
        assert!(!live.directories.contains(&assets));
        live.track(&script).unwrap();
        assert!(live.directories.contains(&assets));
        let edit = notify::Event::new(EventKind::Modify(ModifyKind::Any)).add_path(script);
        assert!(live.filter.lock().unwrap().accepts(&edit));
    }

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
