//! Read-only Codex accounting. A pass takes one directory inventory per
//! CODEX_HOME, shared across its blocking workers, never across syncs.
//! Compressed streams have no seekable JSONL offset and never create a sidecar.

use super::*;
use std::io;
use std::sync::Arc;

#[derive(Clone, Default)]
pub struct UsageBatch {
    roots: Arc<Mutex<HashMap<PathBuf, Arc<RolloutSnapshot>>>>,
}

pub(super) fn is_packed(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".jsonl.zst"))
}

pub(super) fn rollout_reader<'a>(
    path: &Path,
    file: &'a fs::File,
) -> io::Result<Box<dyn BufRead + 'a>> {
    if is_packed(path) {
        Ok(Box::new(crate::parsers::usage_cursor::decoded(file)?))
    } else {
        Ok(Box::new(BufReader::with_capacity(128 * 1024, file)))
    }
}

pub(super) fn check_archive(
    path: &Path,
    file: &fs::File,
    before: &fs::Metadata,
    empty: bool,
) -> io::Result<()> {
    if empty {
        return Err(io::Error::other("empty Codex archive"));
    }
    for after in [file.metadata()?, path.metadata()?] {
        if before.len() != after.len() || before.modified()? != after.modified()? {
            return Err(io::Error::other("archive changed during accounting"));
        }
    }
    Ok(())
}

impl CodexParser {
    pub(in crate::parsers) fn with_usage_batch(mut self, batch: UsageBatch) -> Self {
        self.usage_batch = Some(batch);
        self
    }

    pub(super) fn usage_snapshot(&self) -> Result<Arc<RolloutSnapshot>, ParseError> {
        let scan = || Arc::new(scan_rollouts(&self.base_dir, true));
        let snapshot = match &self.usage_batch {
            Some(batch) => batch
                .roots
                .lock()
                .map_err(|_| io::Error::other("usage inventory unavailable"))?
                .entry(self.base_dir.clone())
                .or_insert_with(scan)
                .clone(),
            None => scan(),
        };
        if !snapshot.complete {
            return Err(io::Error::other("incomplete Codex usage inventory").into());
        }
        Ok(snapshot)
    }

    /// The chat viewer can display a partial tree. A sync must not replace
    /// known spend with a partial result if an indexed child fails to read.
    /// Use the same compact chain evaluator, bypassing the UI's best-effort
    /// dependency caches and their platform-specific deferred repair paths.
    pub(super) fn account_usage_children(
        &self,
        turns: &mut [MessageTurn],
        root: &str,
        spawned: BTreeSet<String>,
        snapshot: &RolloutSnapshot,
        mut workers: Option<&mut worker_cache::Workers>,
    ) -> Result<HashMap<String, &'static str>, ParseError> {
        let mut ended = HashMap::new();
        if spawned.is_empty() {
            return Ok(ended);
        }
        let mut seen = HashSet::from([root.to_owned()]);
        let mut pending: Vec<_> = spawned.into_iter().map(|id| (root.to_owned(), id)).collect();
        while let Some((parent, id)) = pending.pop() {
            if seen.contains(&id) {
                continue;
            }
            let Some((_, path)) = snapshot.current_first_max.get(&id) else {
                if let Some(cache) = workers.as_deref_mut() {
                    cache.missing(&parent, &id)?;
                }
                continue;
            };
            let cached;
            let native;
            let child: &CodexChildRollout = if let Some(cache) = workers.as_deref_mut() {
                cached = cache.read(self, snapshot, &parent, &id, path)?;
                &cached
            } else {
                let by_id = Some(&snapshot.by_rollout_id);
                #[cfg(unix)]
                {
                    native = self.read_child_rollout_unix_snapshot(
                        path, by_id, None, None, detail_cache::ReaderTag::AttributionPhaseA,
                    )?;
                }
                #[cfg(not(unix))]
                {
                    native = self.read_child_rollout_tracked_win(path, by_id)?;
                }
                &native.rollout
            };
            if child.parent.as_deref() != Some(parent.as_str()) {
                continue;
            }
            seen.insert(id.clone());
            if let Some(kind) = child.ended.filter(|_| parent == root) {
                ended.insert(id.clone(), kind);
            }
            for (at, usage) in &child.rounds {
                crate::parsers::add_usage_to_turn_current_at(turns, *at, usage);
            }
            pending.extend(child.spawned.iter().map(|next| (id.clone(), next.clone())));
        }
        Ok(ended)
    }
}

#[cfg(any(test, feature = "test-utils"))]
pub fn write_packed_usage_fixture(path: &Path, jsonl: &str) {
    fs::write(path, zstd::stream::encode_all(jsonl.as_bytes(), 1).unwrap()).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn history(id: &str, input: u64) -> String {
        let mut out = String::new();
        for (i, (kind, payload)) in [
            ("session_meta", json!({"id":id})),
            ("event_msg", json!({"type":"user_message","message":"hello"})),
            ("event_msg", json!({"type":"agent_message","message":"yes"})),
            ("event_msg", json!({"type":"token_count","info":{"total_token_usage":{
                "input_tokens":input,"output_tokens":2,"cached_input_tokens":3
            }}})),
        ].into_iter().enumerate() {
            let row = json!({"type":kind,"timestamp":format!("2026-12-01T12:00:0{i}Z"),"payload":payload});
            out.push_str(&row.to_string());
            out.push('\n');
        }
        out
    }

    fn input(parser: &CodexParser, id: &str) -> u64 {
        let (detail, _) = parser.get_usage_conversation(id, None).unwrap();
        detail.turns.iter().filter_map(|t| t.usage.as_ref()).map(|u| u.input_tokens).sum()
    }

    #[test]
    fn one_inventory_per_root_plain_twins_and_newer_archives() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessions");
        fs::create_dir(&root).unwrap();
        let plain = root.join("rollout-2026-12-01T12-00-00-a.jsonl");
        fs::write(&plain, history("a", 12)).unwrap();
        let packed = plain.with_extension("jsonl.zst");
        write_packed_usage_fixture(&packed, &history("a", 100));
        // Codex carries over the mtime during conversion. A tie always
        // prefers plain JSONL in the inventory, chat and accounting.
        let stamp = fs::metadata(&plain).unwrap().modified().unwrap();
        fs::File::options().write(true).open(&packed).unwrap().set_modified(stamp).unwrap();
        let archived = dir.path().join("archived_sessions");
        fs::create_dir(&archived).unwrap();
        write_packed_usage_fixture(
            &archived.join("rollout-2026-12-01T12-00-01-b.jsonl.zst"),
            &history("b", 17),
        );
        let parser = CodexParser::with_base_dir(root.clone());
        assert!(parser.get_conversation("b").is_err());
        let batch = UsageBatch::default();
        let first = parser.with_usage_batch(batch.clone());
        let second = CodexParser::with_base_dir(root.clone()).with_usage_batch(batch);
        assert_eq!(input(&first, "a"), 9);
        assert_eq!(input(&second, "b"), 14);
        let older = stamp - std::time::Duration::from_secs(30);
        fs::File::options().write(true).open(&plain).unwrap().set_modified(older).unwrap();
        let fresh = CodexParser::with_base_dir(root.clone());
        assert_eq!(input(&fresh, "a"), 97);
        assert!(Arc::ptr_eq(&first.usage_snapshot().unwrap(), &second.usage_snapshot().unwrap()));
        write_packed_usage_fixture(
            &root.join("rollout-2026-12-01T12-00-02-a_new.jsonl.zst"),
            &history("a", 20),
        );
        let later = CodexParser::with_base_dir(root);
        assert_eq!(input(&later, "a"), 17);
        assert!(later.get_usage_conversation("a", None).unwrap().1.is_none());
    }

    #[test]
    fn reads_concatenated_frames_and_rejects_truncation_without_extracting() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("rollout-2026-12-01T12-00-00-a.jsonl.zst");
        let text = history("a", 40);
        let (first, last) = text.split_at(text.len() / 2);
        let mut data = zstd::stream::encode_all(first.as_bytes(), 1).unwrap();
        data.extend(zstd::stream::encode_all(last.as_bytes(), 1).unwrap());
        fs::write(&path, &data).unwrap();
        let parser = CodexParser::with_base_dir(root.path().to_owned());
        assert_eq!(input(&parser, "a"), 37);
        fs::write(&path, &data[..data.len() - 2]).unwrap();
        assert!(parser.get_usage_conversation("a", None).is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }
}
