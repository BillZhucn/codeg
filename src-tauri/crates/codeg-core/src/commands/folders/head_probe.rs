//! Share a HEAD read only until the command starts. In particular, a refresh
//! after checkout must never join a git process that saw the previous HEAD.
//! The queue holds no subprocess, result, timer or capacity between batches.

use std::collections::BTreeMap;
use std::process::Output;
use std::sync::{Arc, Mutex};

use futures::future::{BoxFuture, FutureExt, Shared, WeakShared};

use crate::app_error::AppCommandError;

type Probe = BoxFuture<'static, Result<Output, AppCommandError>>;
type Pending = BTreeMap<Arc<Request>, WeakShared<Probe>>;

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Request {
    // Exact strings: never canonicalize, fold case, expand symlinks or conflate
    // worktrees. Git discovers the repository in its own environment as usual.
    path: String,
    args: &'static [&'static str],
}

static PENDING: Mutex<Pending> = Mutex::new(BTreeMap::new());

// Covers both launch and cancellation of the last waiter before launch.
struct Registration(Arc<Request>);

impl Drop for Registration {
    fn drop(&mut self) {
        let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        if pending
            .get_key_value(&self.0)
            .is_some_and(|(key, _)| Arc::ptr_eq(key, &self.0))
        {
            pending.remove(&self.0);
            if pending.is_empty() {
                *pending = BTreeMap::new();
            }
        }
    }
}

pub(super) async fn read(
    path: &str,
    args: &'static [&'static str],
) -> Result<Output, AppCommandError> {
    let probe = queue(path, args);
    // Each caller yields once before polling the shared command. Yielding
    // inside Shared lets the second caller immediately resume the first
    // one's future and launch Git before a third sibling has registered.
    tokio::task::yield_now().await;
    probe.await
}

pub(super) fn queue(path: &str, args: &'static [&'static str]) -> Shared<Probe> {
    let key = Arc::new(Request {
        path: path.to_owned(),
        args,
    });
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(probe) = pending.get(&key).and_then(WeakShared::upgrade) {
        return probe;
    }
    // The last handle could have dropped while its cleanup waits for the
    // lock. Replace the key itself so its old registration cannot remove ours.
    pending.remove(&key);
    let registration = Registration(key.clone());
    let probe = async move {
        let mut git = crate::process::tokio_command("git");
        git.args(args)
            .current_dir(&registration.0.path)
            .kill_on_drop(true);
        drop(registration);
        #[cfg(test)]
        STARTS.set(STARTS.get() + 1);
        git.output().await.map_err(AppCommandError::io)
    }
    .boxed()
    .shared();
    pending.insert(key, probe.downgrade().expect("new probe is not polled"));
    probe
}

// Tests count real command starts on their own current-thread runtime.
#[cfg(test)]
thread_local! {
    pub(super) static STARTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_releases_only_this_batch_and_never_caches_a_failure() {
        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("missing");
        let path = missing.to_str().unwrap();
        let args: &'static [&'static str] = &["rev-parse", "--abbrev-ref", "HEAD"];
        let key = Request {
            path: path.to_owned(),
            args,
        };
        let first = queue(path, args);
        let other = queue(path, &["rev-parse", "--short", "HEAD"]);
        let second = queue(path, args);
        assert!(first.ptr_eq(&second));
        assert!(!first.ptr_eq(&other));
        drop(first);
        assert!(PENDING.lock().unwrap().contains_key(&key));
        drop(second);
        assert!(!PENDING.lock().unwrap().contains_key(&key));
        drop(other);

        let start = STARTS.get();
        let (a, b) = tokio::join!(read(path, args), read(path, args));
        assert!(a.is_err() && b.is_err());
        assert!(!PENDING.lock().unwrap().contains_key(&key));
        assert!(read(path, args).await.is_err());
        assert_eq!(STARTS.get() - start, 2);
    }
}
