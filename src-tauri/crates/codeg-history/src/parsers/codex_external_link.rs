//! Extract references to standalone Codex Companion (`codex-plugin-cc`) and
//! headless `codex exec` sessions from parent tool calls and sub-agent logs,
//! and stamp them onto `ToolUse.meta` so the frontend can open them in
//! `SubagentSessionDialog`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};

pub const CODEX_EXTERNAL_SESSION_META_KEY: &str = "codexExternalSession";
pub const CODEX_EXTERNAL_SESSIONS_META_KEY: &str = "codexExternalSessions";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexExternalOrigin {
    Companion,
    Exec,
}

impl CodexExternalOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            CodexExternalOrigin::Companion => "companion",
            CodexExternalOrigin::Exec => "exec",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexExternalSessionRef {
    pub session_id: String,
    pub origin: CodexExternalOrigin,
}

fn companion_cmd_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:codex-companion(?:\.mjs)?\b|/codex:(?:rescue|review|adversarial-review)\b)")
            .expect("companion command regex")
    })
}

fn exec_cmd_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:^|[\s|&;("'`/\\])codex(?:\.exe|\.cmd)?["']?(?:\s|[;&|])[\s\S]*\bexec\b"#,
        )
        .expect("codex exec command regex")
    })
}

fn companion_banner_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)\[codex\]\s+(?:Thread ready|Resumed thread|Thread resumed)\s*\(\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)",
        )
        .expect("companion banner regex")
    })
}

fn companion_thread_id_json_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)"threadId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})""#,
        )
        .expect("companion threadId json regex")
    })
}

fn codex_resume_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)\bcodex\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b",
        )
        .expect("codex resume regex")
    })
}

fn exec_session_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?im)^\s*session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$",
        )
        .expect("codex exec session id regex")
    })
}

fn exec_thread_started_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)"type"\s*:\s*"thread\.started"[^}\r\n]*"thread_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})""#,
        )
        .expect("codex exec thread.started regex")
    })
}

fn codex_cli_banner_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)OpenAI Codex").expect("codex banner regex"))
}

pub fn command_invokes_codex_companion(cmd: &str) -> bool {
    companion_cmd_regex().is_match(cmd)
}

pub fn command_invokes_codex_exec(cmd: &str) -> bool {
    exec_cmd_regex().is_match(cmd)
}

pub fn push_codex_external_ref(
    out: &mut Vec<CodexExternalSessionRef>,
    session_id: &str,
    origin: CodexExternalOrigin,
) {
    let normalized = session_id.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return;
    }
    if let Some(existing) = out.iter_mut().find(|item| item.session_id == normalized) {
        if existing.origin == CodexExternalOrigin::Exec && origin == CodexExternalOrigin::Companion
        {
            existing.origin = CodexExternalOrigin::Companion;
        }
        return;
    }
    out.push(CodexExternalSessionRef {
        session_id: normalized,
        origin,
    });
}

pub fn merge_codex_external_refs(
    dst: &mut Vec<CodexExternalSessionRef>,
    src: impl IntoIterator<Item = CodexExternalSessionRef>,
) {
    for item in src {
        push_codex_external_ref(dst, &item.session_id, item.origin);
    }
}

pub fn extract_codex_external_sessions(
    command_hint: Option<&str>,
    text: &str,
    allow_companion_without_cmd: bool,
) -> Vec<CodexExternalSessionRef> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();

    // Always capture explicit Codex Companion status lines.
    for caps in companion_banner_regex().captures_iter(text) {
        if let Some(m) = caps.get(1) {
            push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
        }
    }

    let companion_allowed =
        allow_companion_without_cmd || command_hint.is_some_and(command_invokes_codex_companion);
    if companion_allowed {
        for caps in companion_thread_id_json_regex().captures_iter(text) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
            }
        }
        for caps in codex_resume_regex().captures_iter(text) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
            }
        }
    }

    let exec_allowed =
        command_hint.is_some_and(command_invokes_codex_exec) || codex_cli_banner_regex().is_match(text);
    if exec_allowed {
        for caps in exec_session_id_regex().captures_iter(text) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Exec);
            }
        }
        for caps in exec_thread_started_regex().captures_iter(text) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Exec);
            }
        }
    }

    out
}

/// Strictly extract references from a shell command's output. Returns empty
/// unless `command_line` itself invokes Codex Companion or `codex exec`, so
/// commands like `git diff`, `cat`, or `rg` quoting banners never false-positive.
pub fn extract_codex_external_sessions_for_shell_command(
    command_line: &str,
    output: &str,
) -> Vec<CodexExternalSessionRef> {
    if output.trim().is_empty() {
        return Vec::new();
    }
    let is_companion = command_invokes_codex_companion(command_line);
    let is_exec = command_invokes_codex_exec(command_line);
    if !is_companion && !is_exec {
        return Vec::new();
    }
    let mut out = Vec::new();
    if is_companion {
        for caps in companion_banner_regex().captures_iter(output) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
            }
        }
        for caps in companion_thread_id_json_regex().captures_iter(output) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
            }
        }
        for caps in codex_resume_regex().captures_iter(output) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Companion);
            }
        }
    }
    if is_exec {
        for caps in exec_session_id_regex().captures_iter(output) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Exec);
            }
        }
        for caps in exec_thread_started_regex().captures_iter(output) {
            if let Some(m) = caps.get(1) {
                push_codex_external_ref(&mut out, m.as_str(), CodexExternalOrigin::Exec);
            }
        }
    }
    out
}

pub fn stamp_codex_external_sessions_meta(
    meta: &mut Option<Value>,
    refs: &[CodexExternalSessionRef],
) {
    if refs.is_empty() {
        return;
    }
    let obj = meta
        .get_or_insert_with(|| Value::Object(serde_json::Map::new()))
        .as_object_mut();
    let Some(map) = obj else {
        return;
    };
    map.insert(
        CODEX_EXTERNAL_SESSION_META_KEY.to_string(),
        json!({
            "childSessionId": refs[0].session_id,
            "origin": refs[0].origin.as_str(),
        }),
    );
    if refs.len() > 1 {
        let items: Vec<Value> = refs
            .iter()
            .map(|r| {
                json!({
                    "childSessionId": r.session_id,
                    "origin": r.origin.as_str(),
                })
            })
            .collect();
        map.insert(
            CODEX_EXTERNAL_SESSIONS_META_KEY.to_string(),
            Value::Array(items),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID_A: &str = "01A299F4-BB52-7801-B252-7B98E76EE8AA";
    const ID_A_LOWER: &str = "01a299f4-bb52-7801-b252-7b98e76ee8aa";
    const ID_B: &str = "01a29aa1-f0e5-7873-9f67-6af5057b4b20";

    #[test]
    fn extracts_companion_banner_and_normalizes_case() {
        let text = format!(
            "prefix...\n[codex] Starting Codex task thread.\n[codex] Thread ready ({ID_A}).\n[codex] Turn started"
        );
        let refs = extract_codex_external_sessions(None, &text, false);
        assert_eq!(
            refs,
            vec![CodexExternalSessionRef {
                session_id: ID_A_LOWER.to_string(),
                origin: CodexExternalOrigin::Companion,
            }]
        );
    }

    #[test]
    fn extracts_companion_resumed_and_gated_json_or_resume_refs() {
        let resumed = format!("[codex] Resumed thread ({ID_B}).");
        assert_eq!(
            extract_codex_external_sessions(None, &resumed, false),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Companion,
            }]
        );

        let json_out = format!(r#"{{"available":true,"threadId":"{ID_A}"}}"#);
        assert!(extract_codex_external_sessions(Some("cat state.json"), &json_out, false).is_empty());
        assert_eq!(
            extract_codex_external_sessions(
                Some("node scripts/codex-companion.mjs task-resume-candidate --json"),
                &json_out,
                false,
            ),
            vec![CodexExternalSessionRef {
                session_id: ID_A_LOWER.to_string(),
                origin: CodexExternalOrigin::Companion,
            }]
        );
        assert_eq!(
            extract_codex_external_sessions(None, &format!("codex resume {ID_B}"), true),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Companion,
            }]
        );
    }

    #[test]
    fn rejects_unrelated_session_id_output_without_codex_exec() {
        let text = format!("session id: {ID_B}\n");
        assert!(extract_codex_external_sessions(Some("node -e \"console.log(1)\""), &text, false).is_empty());
        assert!(extract_codex_external_sessions(None, &text, false).is_empty());
    }

    #[test]
    fn extracts_codex_exec_with_command_or_banner_and_prefers_companion() {
        let text = format!(
            "session id: {ID_B}\n{{\"type\":\"thread.started\",\"thread_id\":\"{ID_A}\"}}\n"
        );
        let refs = extract_codex_external_sessions(
            Some("codex -a never exec -s read-only --ephemeral \"check\""),
            &text,
            false,
        );
        assert_eq!(
            refs,
            vec![
                CodexExternalSessionRef {
                    session_id: ID_B.to_string(),
                    origin: CodexExternalOrigin::Exec,
                },
                CodexExternalSessionRef {
                    session_id: ID_A_LOWER.to_string(),
                    origin: CodexExternalOrigin::Exec,
                },
            ]
        );

        let with_banner = format!("OpenAI Codex v0.179.0\n--------\nsession id: {ID_B}\n");
        assert_eq!(
            extract_codex_external_sessions(None, &with_banner, false),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Exec,
            }]
        );

        let mut merged = refs.clone();
        merge_codex_external_refs(
            &mut merged,
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Companion,
            }],
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].origin, CodexExternalOrigin::Companion);
    }

    #[test]
    fn shell_command_extractor_rejects_non_codex_commands_even_with_banners() {
        let noisy = format!(
            "[codex] Thread ready ({ID_A}).\nOpenAI Codex v0.179.0\nsession id: {ID_B}\n"
        );
        assert!(extract_codex_external_sessions_for_shell_command("git diff", &noisy).is_empty());
        assert!(
            extract_codex_external_sessions_for_shell_command("cat rollout.log", &noisy).is_empty()
        );
        assert_eq!(
            extract_codex_external_sessions_for_shell_command(
                "node scripts/codex-companion.mjs task --json",
                &format!(r#"[codex] Thread ready ({ID_A}).\n{{"threadId":"{ID_B}"}}"#)
            ),
            vec![
                CodexExternalSessionRef {
                    session_id: ID_A_LOWER.to_string(),
                    origin: CodexExternalOrigin::Companion,
                },
                CodexExternalSessionRef {
                    session_id: ID_B.to_string(),
                    origin: CodexExternalOrigin::Companion,
                },
            ]
        );
        assert_eq!(
            extract_codex_external_sessions_for_shell_command(
                "codex -a never exec -s read-only \"audit\"",
                &format!("session id: {ID_B}\n")
            ),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Exec,
            }]
        );
        assert_eq!(
            extract_codex_external_sessions_for_shell_command(
                "/usr/local/bin/codex exec -s read-only \"audit\"",
                &format!("session id: {ID_B}\n")
            ),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Exec,
            }]
        );
        assert_eq!(
            extract_codex_external_sessions_for_shell_command(
                r#"& "C:\tools\codex.exe" exec "audit""#,
                &format!("session id: {ID_B}\n")
            ),
            vec![CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Exec,
            }]
        );
        assert!(extract_codex_external_sessions_for_shell_command(
            "git diff src/parsers/codex.rs && echo exec",
            &noisy
        )
        .is_empty());
    }

    #[test]
    fn stamps_single_and_multiple_meta_keys_and_leaves_empty_untouched() {
        let mut meta = None;
        stamp_codex_external_sessions_meta(&mut meta, &[]);
        assert!(meta.is_none());

        let one = vec![CodexExternalSessionRef {
            session_id: ID_A_LOWER.to_string(),
            origin: CodexExternalOrigin::Companion,
        }];
        stamp_codex_external_sessions_meta(&mut meta, &one);
        assert_eq!(
            meta,
            Some(json!({
                "codexExternalSession": {
                    "childSessionId": ID_A_LOWER,
                    "origin": "companion"
                }
            }))
        );

        let two = vec![
            CodexExternalSessionRef {
                session_id: ID_A_LOWER.to_string(),
                origin: CodexExternalOrigin::Companion,
            },
            CodexExternalSessionRef {
                session_id: ID_B.to_string(),
                origin: CodexExternalOrigin::Exec,
            },
        ];
        stamp_codex_external_sessions_meta(&mut meta, &two);
        assert_eq!(
            meta,
            Some(json!({
                "codexExternalSession": {
                    "childSessionId": ID_A_LOWER,
                    "origin": "companion"
                },
                "codexExternalSessions": [
                    { "childSessionId": ID_A_LOWER, "origin": "companion" },
                    { "childSessionId": ID_B, "origin": "exec" }
                ]
            }))
        );
    }
}
