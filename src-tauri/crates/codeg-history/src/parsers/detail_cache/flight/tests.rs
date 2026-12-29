use std::cell::RefCell;
use std::fs;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use super::{begin, Source};
use crate::parsers::antigravity::{append_test_round, AntigravityParser, TestRoundEnd};
use crate::parsers::claude::ClaudeParser;
use crate::parsers::codex::CodexParser;
use crate::parsers::detail_cache::test_hooks;
use crate::parsers::{copy_without_turns, AgentParser};

const ID: &str = "11111111-2222-3333-4444-555555555555";
const TIMEOUT: Duration = Duration::from_secs(5);
const PROMPT: &str = r#"{"type":"user","uuid":"u1","timestamp":"2026-12-12T00:00:00Z","message":{"role":"user","content":"first"}}"#;

thread_local! {
    static JOINED: RefCell<Option<mpsc::Sender<()>>> = const { RefCell::new(None) };
}

// Synchronize directly at the wait instead of depending on thread scheduling.
pub(super) fn notify_waiter() {
    JOINED.with(|hook| {
        if let Some(tx) = hook.take() {
            let _ = tx.send(());
        }
    });
}

fn primary_opens() -> usize {
    let io = test_hooks::snapshot_counters();
    io.primary_open_attempts + io.primary_sqlite_open_attempts
}

/// Hold the first parse just before publishing its complete cache entry.
/// The control uses the non-waiting nested path, so both reads really run
/// against a cold cache. A follower always asks for the full conversation.
fn overlap(
    parser: &(dyn AgentParser + Sync),
    control: bool,
    before_publish: impl Fn(),
) -> (usize, usize) {
    let _guard = test_hooks::install();
    thread::scope(|scope| {
        let (start, started) = mpsc::channel();
        let (ready, waiting) = mpsc::channel();
        let follower = scope.spawn(move || {
            started.recv_timeout(TIMEOUT).unwrap();
            let _guard = test_hooks::install();
            let _outer = if control {
                Some(begin(std::path::Path::new("control"), ID, Source::Claude).unwrap())
            } else {
                JOINED.with(|hook| *hook.borrow_mut() = Some(ready.clone()));
                None
            };
            let full = parser.get_conversation(ID).unwrap();
            if control {
                ready.send(()).unwrap();
            }
            (primary_opens(), full.turns.len())
        });
        let display = parser
            .get_conversation_with_copy(ID, &|detail| {
                start.send(()).unwrap();
                waiting.recv_timeout(TIMEOUT).unwrap();
                before_publish();
                copy_without_turns(detail)
            })
            .unwrap();
        assert!(display.turns.is_empty());
        let (other_opens, turns) = follower.join().unwrap();
        assert!(turns > 0, "projected data must never enter the cache");
        (primary_opens() + other_opens, turns)
    })
}

fn claude_fixture(dir: &std::path::Path) -> (ClaudeParser, std::path::PathBuf) {
    let project = dir.join("project");
    fs::create_dir_all(&project).unwrap();
    let file = project.join(format!("{ID}.jsonl"));
    fs::write(&file, format!("{PROMPT}\n")).unwrap();
    (ClaudeParser::with_base_dir(dir.to_owned()), file)
}

#[test]
fn three_display_parsers_share_cold_reads_without_sharing_windows() {
    for (control, expected_opens) in [(true, 2), (false, 1)] {
        let dir = tempfile::tempdir().unwrap();
        let (claude, _) = claude_fixture(dir.path());
        assert_eq!(overlap(&claude, control, || {}).0, expected_opens);

        let sessions = dir.path().join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let file = sessions.join(format!("rollout-2026-12-01T10-00-00-{ID}.jsonl"));
        let meta = serde_json::json!({"ordinal":0, "type":"session_meta", "payload":{"id":ID}});
        let user = serde_json::json!({"ordinal":1, "type":"event_msg",
            "payload":{"type":"user_message", "message":"first"}});
        fs::write(file, format!("{meta}\n{user}\n")).unwrap();
        let codex = CodexParser::with_base_dir(sessions);
        assert_eq!(overlap(&codex, control, || {}).0, expected_opens);

        let trajectories = dir.path().join("conversations");
        fs::create_dir_all(&trajectories).unwrap();
        append_test_round(
            &trajectories,
            ID,
            "2026-12-12T00:00:00Z".parse().unwrap(),
            "first",
            TestRoundEnd::Reply("done"),
        );
        let agy = AntigravityParser::with_base_dir(trajectories);
        assert_eq!(overlap(&agy, control, || {}).0, expected_opens);
    }
}

#[test]
fn follower_revalidates_a_file_changed_during_publication() {
    let dir = tempfile::tempdir().unwrap();
    let (parser, file) = claude_fixture(dir.path());
    let (opens, turns) = overlap(&parser, false, || {
        let reply = serde_json::json!({"type":"assistant", "uuid":"a1", "parentUuid":"u1",
            "timestamp":"2026-12-12T00:00:01Z",
            "message":{"id":"msg-1","role":"assistant","content":[{"type":"text","text":"later"}]}});
        fs::write(&file, format!("{PROMPT}\n{reply}\n")).unwrap();
    });
    assert_eq!((opens, turns), (2, 2));
}

#[test]
fn nested_reads_never_wait_and_different_scopes_can_publish() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let _publisher = begin(root, ID, Source::Codex(0)).unwrap();
    assert!(begin(root, ID, Source::Codex(0)).is_none());
    thread::scope(|scope| {
        scope.spawn(|| {
            assert!(begin(root, ID, Source::Codex(1)).is_some());
            assert!(begin(root, ID, Source::Claude).is_some());
            assert!(begin(&root.join("other"), ID, Source::Codex(0)).is_some());
            assert!(begin(root, "another", Source::Codex(0)).is_some());
        });
    });
}

#[test]
fn lookup_error_and_panicking_copy_release_the_reader() {
    let dir = tempfile::tempdir().unwrap();
    let parser = ClaudeParser::with_base_dir(dir.path().to_owned());
    assert!(parser.get_conversation(ID).is_err());
    assert!(begin(dir.path(), ID, Source::Claude).is_some());

    let (parser, _) = claude_fixture(dir.path());
    let failure = std::panic::catch_unwind(|| {
        let _ = parser.get_conversation_with_copy(ID, &|_| panic!("cancelled display copy"));
    });
    assert!(failure.is_err());
    assert!(begin(dir.path(), ID, Source::Claude).is_some());
    assert_eq!(parser.get_conversation(ID).unwrap().turns.len(), 1);
}
