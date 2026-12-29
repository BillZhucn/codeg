//! Coalesce overlapping display parses on platforms with a detail cache.
//! Wait *before* choosing the current file or reading any fingerprints.
//! A notification conveys no data: every reader runs its usual selection,
//! dependency checks, copy policy, sanitization and live overlays.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, ThreadId};
use std::time::Duration;

#[derive(PartialEq, Eq)]
pub(in crate::parsers) enum Source {
    Codex(u8),
    Claude,
    Antigravity {
        legacy: Option<PathBuf>,
        fallback: Option<PathBuf>,
    },
}

struct Reading {
    owner: ThreadId,
    root: PathBuf,
    id: String,
    source: Source,
    done: Arc<Condvar>,
}

// At most one entry per executing parser thread. Never hold this mutex
// across I/O, cache access or a caller's copy callback.
static ACTIVE: Mutex<Vec<Reading>> = Mutex::new(Vec::new());

pub(in crate::parsers) struct Publisher(Arc<Condvar>);

impl Drop for Publisher {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        active.retain(|read| !Arc::ptr_eq(&read.done, &self.0));
        if active.is_empty() {
            *active = Vec::new();
        }
        drop(active);
        self.0.notify_all();
    }
}

/// The publisher is already executing synchronously. It never needs a
/// queued task on the same blocking pool to run the parse. Nested reads
/// never wait, including a callback that enters a different parser.
pub(in crate::parsers) fn begin(root: &Path, id: &str, source: Source) -> Option<Publisher> {
    let owner = thread::current().id();
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if active.iter().any(|read| read.owner == owner) {
        return None;
    }
    if let Some(read) = active
        .iter()
        .find(|read| read.root == root && read.id == id && read.source == source)
    {
        let done = Arc::clone(&read.done);
        #[cfg(test)]
        tests::notify_waiter();
        // Wait for this generation only. An uncacheable read, an error or
        // a stalled publisher must not serialize a queue of full reparses.
        // The timeout bounds a blocked worker without polling the disk.
        drop(done.wait_timeout_while(active, Duration::from_secs(10), |reads| {
            reads.iter().any(|read| Arc::ptr_eq(&read.done, &done))
        }));
        return None;
    }

    let done = Arc::new(Condvar::new());
    active.push(Reading {
        owner,
        root: root.to_owned(),
        id: id.to_owned(),
        source,
        done: Arc::clone(&done),
    });
    Some(Publisher(done))
}

#[cfg(test)]
mod tests;
