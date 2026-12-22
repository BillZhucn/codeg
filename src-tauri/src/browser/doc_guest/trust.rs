//! Local-only trust. Canonical paths are stored as selected, never re-resolved
//! when loading preferences (a replaced symlink cannot move a grant).
use std::collections::BTreeSet;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{DocGrant, DocGuests};

#[derive(Default)]
pub(super) struct TrustedDirs {
    path: Option<PathBuf>,
    dirs: BTreeSet<PathBuf>,
}

impl TrustedDirs {
    fn load(data_dir: Option<&Path>) -> Self {
        let Some(dir) = data_dir else {
            return Self::default();
        };
        let path = dir.join("html-preview-trust.json");
        let dirs = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<BTreeSet<PathBuf>>(&bytes)
                .unwrap_or_else(|err| {
                    tracing::warn!("[browser] invalid preview trust settings: {err}");
                    BTreeSet::new()
                }),
            Err(err) => {
                if err.kind() != ErrorKind::NotFound {
                    tracing::warn!("[browser] cannot read preview trust settings: {err}");
                }
                BTreeSet::new()
            }
        };
        Self { path: Some(path), dirs }
    }

    fn save(&self, next: &BTreeSet<PathBuf>) -> io::Result<()> {
        let path = self.path.as_deref().ok_or_else(|| {
            io::Error::other("desktop data directory unavailable")
        })?;
        let parent = path.parent().ok_or_else(|| io::Error::other("no data directory"))?;
        std::fs::create_dir_all(parent)?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer(&mut temp, next)?;
        temp.persist(path).map_err(|err| err.error)?;
        Ok(())
    }

    fn list(&self) -> Vec<String> {
        self.dirs.iter().map(|p| p.to_string_lossy().into_owned()).collect()
    }

    /// The narrowest match confines even a document opened in a much
    /// broader workspace. Never expand a smaller workspace to its parent.
    pub(super) fn scope(&self, entry: &Path) -> Option<&Path> {
        self.dirs.iter()
            .filter(|dir| dir.is_absolute() && dir.parent().is_some() && entry.starts_with(dir))
            .max_by_key(|dir| dir.components().count())
            .map(PathBuf::as_path)
    }
}

impl DocGuests {
    pub fn load(data_dir: Option<&Path>) -> Self {
        Self {
            trust: std::sync::Mutex::new(TrustedDirs::load(data_dir)),
            ..Self::default()
        }
    }

    /// Resolve before showing the confirmation, and again before granting.
    pub fn resolve_trust_dir(path: &Path) -> Result<PathBuf, String> {
        if !path.is_absolute() {
            return Err("expected an absolute directory".into());
        }
        let dir = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
        if !dir.is_dir() || dir.parent().is_none() {
            return Err("select a directory below the filesystem root".into());
        }
        Ok(dir)
    }

    pub fn trusted_dirs(&self) -> Vec<String> {
        self.trust.lock().unwrap_or_else(|p| p.into_inner()).list()
    }

    /// Serialize preference updates with lookup. Retire matching grants
    /// before releasing the lock, including any still creating a webview.
    pub fn set_trusted_dir(&self, path: &Path, trusted: bool) -> Result<Vec<Arc<DocGrant>>, String> {
        if !path.is_absolute() {
            return Err("expected an absolute directory".into());
        }
        let mut trust = self.trust.lock().unwrap_or_else(|p| p.into_inner());
        let mut next = trust.dirs.clone();
        let changed = if trusted {
            let dir = Self::resolve_trust_dir(path)?;
            if dir != path {
                return Err("directory changed since confirmation".into());
            }
            next.insert(dir)
        } else {
            // Use the value returned by list(), even for a deleted directory.
            next.remove(path)
        };
        if !changed {
            return Ok(Vec::new());
        }
        trust.save(&next).map_err(|e| e.to_string())?;
        let previous = TrustedDirs {
            dirs: std::mem::replace(&mut trust.dirs, next),
            path: None,
        };
        let mut retired = Vec::new();
        self.grants.lock().unwrap_or_else(|p| p.into_inner()).retain(|(_, entry), grant| {
            if previous.scope(entry) == trust.scope(entry) {
                return true;
            }
            let mut inner = grant.lock();
            inner.approval = None;
            inner.trusted = false;
            inner.retired = true;
            inner.watches.clear();
            retired.push(grant.clone());
            false
        });
        Ok(retired)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{tests::get, DocMode};

    #[test]
    fn trusted_edits_stay_dynamic_and_revocation_invalidates_live_grants() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let dir = root.join("reports");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("index.html");
        std::fs::write(&file, "v1").unwrap();
        let guests = DocGuests::load(Some(&root));
        let before = guests.grant_for(root.clone(), file.clone()).unwrap();
        assert_eq!(before.mode(), DocMode::Safe);
        guests.set_trusted_dir(&dir, true).unwrap();
        let guests = DocGuests::load(Some(&root));
        let grant = guests.grant_for(root.clone(), file.clone()).unwrap();
        assert_eq!(grant.root(), dir);
        assert!(grant.state("t").trusted);
        assert_eq!(grant.mode(), DocMode::Dynamic);
        assert_eq!(get(&grant, "/index.html").response.body().as_slice(), b"v1");
        std::fs::write(&file, "v2").unwrap();
        assert_eq!(get(&grant, "/index.html").response.body().as_slice(), b"v2");
        assert_eq!(grant.mode(), DocMode::Dynamic);
        grant.set_mode(DocMode::Safe);
        assert_eq!(grant.mode(), DocMode::Safe);
        grant.set_mode(DocMode::Dynamic);
        guests.set_trusted_dir(&dir, false).unwrap();
        assert_eq!(grant.mode(), DocMode::Safe);
        assert!(!grant.state("t").trusted);
        let fresh = guests.grant_for(root.clone(), file).unwrap();
        assert_eq!(fresh.mode(), DocMode::Safe);
        assert!(DocGuests::load(Some(&root)).trusted_dirs().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn never_grant_a_retargeted_directory_or_serve_an_outside_script() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let dir = root.join("site");
        let other = root.join("other");
        std::fs::create_dir(&dir).unwrap();
        std::fs::create_dir(&other).unwrap();
        let guests = DocGuests::load(Some(&root));
        let confirmed = DocGuests::resolve_trust_dir(&dir).unwrap();
        std::fs::rename(&dir, root.join("old")).unwrap();
        std::os::unix::fs::symlink(&other, &dir).unwrap();
        assert!(guests.set_trusted_dir(&confirmed, true).is_err());
        assert!(guests.trusted_dirs().is_empty());
        guests.set_trusted_dir(&other, true).unwrap();
        std::fs::write(root.join("outside.js"), "alert(1)").unwrap();
        std::os::unix::fs::symlink(root.join("outside.js"), other.join("alias.js")).unwrap();
        let grant = guests.grant_for(root, other.join("index.html")).unwrap();
        assert_eq!(get(&grant, "/alias.js").response.status(), http::StatusCode::FORBIDDEN);
    }

    #[test]
    fn trust_is_component_scoped_and_never_widens_a_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let dir = root.join("reports");
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let guests = DocGuests::load(Some(&root));
        guests.set_trusted_dir(&dir, true).unwrap();
        let unrelated = guests.grant_for(root.clone(), root.join("reports-old/index.html")).unwrap();
        assert_eq!(unrelated.mode(), DocMode::Safe);
        let grant = guests.grant_for(sub.clone(), sub.join("index.html")).unwrap();
        assert_eq!(grant.mode(), DocMode::Dynamic);
        assert_eq!(grant.root(), sub);
        std::fs::remove_dir_all(&dir).unwrap();
        guests.set_trusted_dir(&dir, false).unwrap();
        assert!(guests.trusted_dirs().is_empty());
    }
}
