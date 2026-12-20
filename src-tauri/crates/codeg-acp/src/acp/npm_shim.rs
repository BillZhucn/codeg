//! Conservative direct `node.exe` launcher resolution for Windows npm `.cmd`
//! shims (Codex and Claude Code).
//!
//! Spawning a `.cmd` shim through `cmd.exe` adds a shell hop, breaks argument
//! quoting on complex flags/payloads, and fails on UNC working directories.
//! When a `.cmd` shim matches ONLY recognized npm `cmd-shim` boilerplate with a
//! single script under `node_modules/` and a regular `node.exe` runtime (never
//! `node.com`, `.cmd`, `.bat`, or `.js`), we return the direct `(node_exe,
//! script_path)` pair and otherwise fall back conservatively to the shim.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use crate::acp::qoder;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectNodeLaunch {
    pub node_exe: PathBuf,
    pub script_path: PathBuf,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockState {
    Outside,
    IfBranch,
    ElseBranch,
}

/// Parse a Windows npm-generated `.cmd` shim and resolve a direct `node.exe`
/// and script launch. Returns `None` conservatively on any unrecognized line,
/// extra env var, extra Node flag, multiple scripts, non-`.exe` `node` target
/// (including `node.com`), or missing/non-regular file.
pub(crate) fn resolve_windows_npm_shim_direct(
    cmd: &Path,
    env: &BTreeMap<String, String>,
) -> Option<DirectNodeLaunch> {
    if qoder::lower_extension(cmd) != "cmd" || !cmd.is_file() {
        return None;
    }
    let text = qoder::read_launcher(cmd)?;
    let shim_dir = qoder::absolutize(cmd.parent()?).ok()?;
    let rel_script = parse_npm_shim_script(&text)?;
    let script_path = qoder::absolutize(&shim_dir.join(&rel_script)).ok()?;
    if !script_path.is_file() {
        return None;
    }
    let node_exe = resolve_node_exe(&shim_dir, env)?;
    tracing::debug!(
        target: "codeg_lib::acp::npm_shim",
        "[ACP][npm_shim] resolved {} -> {} {}",
        cmd.display(),
        node_exe.display(),
        script_path.display()
    );
    Some(DirectNodeLaunch {
        node_exe,
        script_path,
    })
}

fn parse_npm_shim_script(text: &str) -> Option<String> {
    let mut block = BlockState::Outside;
    let mut script_rel: Option<String> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        let norm_lower = collapse_unquoted_spaces(&lower);

        if is_boilerplate_header(&norm_lower) {
            if block != BlockState::Outside {
                return None;
            }
            continue;
        }

        if norm_lower == r#"if exist "%dp0%\node.exe" ("#
            || norm_lower == r#"if exist "%~dp0\node.exe" ("#
            || norm_lower == r#"if exist "%~dp0node.exe" ("#
        {
            if block != BlockState::Outside {
                return None;
            }
            block = BlockState::IfBranch;
            continue;
        }

        if norm_lower == ") else (" {
            if block != BlockState::IfBranch {
                return None;
            }
            block = BlockState::ElseBranch;
            continue;
        }

        if norm_lower == ")" {
            if block == BlockState::Outside {
                return None;
            }
            block = BlockState::Outside;
            continue;
        }

        if is_single_line_prog_selection(&norm_lower) {
            if block != BlockState::Outside {
                return None;
            }
            continue;
        }

        if is_allowed_prog_assignment(&norm_lower) {
            continue;
        }

        if norm_lower == "set pathext=%pathext:;.js;=;%" {
            continue;
        }

        // Any other SET / IF / CALL / GOTO / label / command is rejected.
        if block != BlockState::Outside {
            return None;
        }

        if let Some(rel) = parse_invocation_line(line) {
            if script_rel.is_some() {
                return None;
            }
            script_rel = Some(rel);
            continue;
        }

        return None;
    }

    if block != BlockState::Outside {
        return None;
    }
    script_rel
}

fn is_boilerplate_header(norm_lower: &str) -> bool {
    matches!(
        norm_lower,
        "@echo off"
            | "goto start"
            | ":find_dp0"
            | "set dp0=%~dp0"
            | r#"set "dp0=%~dp0""#
            | "exit /b"
            | ":start"
            | "setlocal"
            | "call :find_dp0"
    )
}

fn is_allowed_prog_assignment(norm_lower: &str) -> bool {
    matches!(
        norm_lower,
        r#"set "_prog=%dp0%\node.exe""#
            | r#"set "_prog=%~dp0\node.exe""#
            | r#"set "_prog=%~dp0node.exe""#
            | r#"set "_prog=node""#
            | r#"set _prog=%dp0%\node.exe"#
            | r#"set _prog=node"#
    )
}

fn is_single_line_prog_selection(norm_lower: &str) -> bool {
    matches!(
        norm_lower,
        r#"if exist "%dp0%\node.exe" (set "_prog=%dp0%\node.exe") else (set "_prog=node" & set pathext=%pathext:;.js;=;%)"#
            | r#"if exist "%~dp0\node.exe" (set "_prog=%~dp0\node.exe") else (set "_prog=node" & set pathext=%pathext:;.js;=;%)"#
            | r#"if exist "%~dp0node.exe" (set "_prog=%~dp0node.exe") else (set "_prog=node" & set pathext=%pathext:;.js;=;%)"#
    )
}

fn parse_invocation_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let lower = trimmed.to_ascii_lowercase();
    let exec_part = if let Some(rest) =
        strip_endlocal_prefix(trimmed, &lower)
    {
        rest.trim()
    } else {
        trimmed
    };

    let tokens = split_cmd_tokens(exec_part)?;
    if tokens.len() != 3 {
        return None;
    }
    let prog = &tokens[0];
    let script = &tokens[1];
    let rest = &tokens[2];
    if rest != "%*" {
        return None;
    }
    if !is_allowed_node_prog_token(prog) {
        return None;
    }
    extract_node_modules_script_rel(script)
}

fn strip_endlocal_prefix<'a>(original: &'a str, lower: &str) -> Option<&'a str> {
    const PREFIX: &str = "endlocal & goto #_undefined_# 2>nul || title %comspec% &";
    let collapsed_lower = collapse_unquoted_spaces(lower);
    if !collapsed_lower.starts_with(PREFIX) {
        return None;
    }
    // Find the last '&' inside the prefix portion on the original string.
    let mut amp_count = 0usize;
    for (idx, ch) in original.char_indices() {
        if ch == '&' {
            amp_count += 1;
            if amp_count == 2 {
                return Some(&original[idx + 1..]);
            }
        }
    }
    None
}

fn is_allowed_node_prog_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        r#""%_prog%""#
            | r#""%dp0%\node.exe""#
            | r#""%dp0%/node.exe""#
            | r#""%~dp0\node.exe""#
            | r#""%~dp0/node.exe""#
            | r#""%~dp0node.exe""#
            | "node"
            | r#""node""#
            | "node.exe"
            | r#""node.exe""#
    )
}

fn extract_node_modules_script_rel(token: &str) -> Option<String> {
    let inner = token.strip_prefix('"')?.strip_suffix('"')?;
    let lower = inner.to_ascii_lowercase();
    let after_dp0 = if lower.starts_with(r"%dp0%\") || lower.starts_with("%dp0%/") {
        &inner["%dp0%\\".len()..]
    } else if lower.starts_with(r"%~dp0\") || lower.starts_with("%~dp0/") {
        &inner["%~dp0\\".len()..]
    } else if lower.starts_with("%~dp0") {
        &inner["%~dp0".len()..]
    } else {
        return None;
    };

    if after_dp0.is_empty()
        || after_dp0.contains([
            '%', '"', '\'', ';', '&', '|', '<', '>', '^', '!', '`',
        ])
    {
        return None;
    }

    let posix = after_dp0.replace('\\', "/");
    if !posix.to_ascii_lowercase().starts_with("node_modules/") {
        return None;
    }
    let rel_path = Path::new(&posix);
    if !rel_path.components().all(|c| {
        !matches!(
            c,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return None;
    }
    let ext = qoder::lower_extension(rel_path);
    if !matches!(ext.as_str(), "js" | "mjs" | "cjs") {
        return None;
    }
    Some(posix)
}

fn split_cmd_tokens(input: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    let mut chars = input.chars().peekable();
    while let Some(&ch) = chars.peek() {
        if ch.is_ascii_whitespace() {
            chars.next();
            continue;
        }
        if ch == '"' {
            let mut tok = String::new();
            tok.push(chars.next()?);
            let mut closed = false;
            for next in chars.by_ref() {
                tok.push(next);
                if next == '"' {
                    closed = true;
                    break;
                }
            }
            if !closed {
                return None;
            }
            tokens.push(tok);
        } else {
            let mut tok = String::new();
            while let Some(&next) = chars.peek() {
                if next.is_ascii_whitespace() || next == '"' {
                    break;
                }
                tok.push(chars.next()?);
            }
            tokens.push(tok);
        }
    }
    Some(tokens)
}

fn collapse_unquoted_spaces(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_quotes = false;
    let mut prev_space = false;
    for ch in input.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
            prev_space = false;
            out.push(ch);
        } else if !in_quotes && ch.is_ascii_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            prev_space = false;
            out.push(ch);
        }
    }
    out.trim().to_string()
}

/// Resolve `node.exe` beside the shim first, else on `PATH` with `.JS` removed
/// from `PATHEXT`. Strictly accepts `.exe` regular files ONLY — explicitly
/// rejecting `node.com`, `.js`, `.cmd`, `.bat`, `.ps1`, and extensionless files.
fn resolve_node_exe(shim_dir: &Path, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let beside = shim_dir.join("node.exe");
    if beside.is_file() {
        return qoder::absolutize(&beside).ok();
    }

    let mut node_env = env.clone();
    let pathext = qoder::env_lookup(env, "PATHEXT")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".into());
    let node_pathext = pathext
        .split(';')
        .filter(|ext| !ext.eq_ignore_ascii_case(".JS"))
        .collect::<Vec<_>>()
        .join(";");
    if node_pathext.is_empty() {
        return None;
    }
    node_env.retain(|key, _| !key.eq_ignore_ascii_case("PATHEXT"));
    node_env.insert("PATHEXT".into(), node_pathext);

    let node = qoder::which_in_path("node", &node_env)?;
    if qoder::lower_extension(&node) != "exe" || !node.is_file() {
        return None;
    }
    Some(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn standard_npm_shim(script: &str) -> String {
        format!(
            "@ECHO off\r\n\
             GOTO start\r\n\
             :find_dp0\r\n\
             SET dp0=%~dp0\r\n\
             EXIT /b\r\n\
             :start\r\n\
             SETLOCAL\r\n\
             CALL :find_dp0\r\n\
             \r\n\
             IF EXIST \"%dp0%\\node.exe\" (\r\n\
               SET \"_prog=%dp0%\\node.exe\"\r\n\
             ) ELSE (\r\n\
               SET \"_prog=node\"\r\n\
               SET PATHEXT=%PATHEXT:;.JS;=;%\r\n\
             )\r\n\
             \r\n\
             endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\{script}\" %*\r\n"
        )
    }

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn env_with_path(dirs: &[&Path], pathext: Option<&str>) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        let joined = std::env::join_paths(dirs).unwrap();
        env.insert("PATH".into(), joined.to_string_lossy().into_owned());
        if let Some(ext) = pathext {
            env.insert("PATHEXT".into(), ext.into());
        }
        env
    }

    #[test]
    fn resolves_representative_npm_shim_with_sibling_node_exe() {
        let tmp = tempfile::tempdir().unwrap();
        let shim_dir = tmp.path();
        let node = shim_dir.join("node.exe");
        let script_rel = r"node_modules\@openai\codex-acp\bin\codex-acp.js";
        let script = shim_dir.join(script_rel.replace('\\', "/"));
        let shim = shim_dir.join("codex-acp.cmd");
        write_file(&node, "");
        write_file(&script, "console.log('ok');");
        write_file(&shim, &standard_npm_shim(script_rel));

        let env = env_with_path(&[], None);
        let launch = resolve_windows_npm_shim_direct(&shim, &env).expect("should resolve");
        assert_eq!(launch.node_exe, std::path::absolute(&node).unwrap());
        assert_eq!(launch.script_path, std::path::absolute(&script).unwrap());
    }

    #[test]
    fn resolves_representative_npm_shim_for_mjs_and_cjs_from_path_node_exe() {
        for rel in [
            r"node_modules\@anthropic-ai\claude-agent-acp\dist\index.mjs",
            r"node_modules\@openai\codex-acp\dist\cli.cjs",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let shim_dir = tmp.path().join("shim");
            let bin_dir = tmp.path().join("node-bin");
            let node = bin_dir.join("node.exe");
            let script = shim_dir.join(rel.replace('\\', "/"));
            let shim = shim_dir.join("agent.cmd");
            write_file(&node, "");
            write_file(&script, "");
            write_file(&shim, &standard_npm_shim(rel));

            let env = env_with_path(&[&bin_dir], Some(".COM;.EXE;.BAT;.CMD"));
            let launch = resolve_windows_npm_shim_direct(&shim, &env).expect("should resolve");
            assert_eq!(launch.node_exe, std::path::absolute(&node).unwrap());
            assert_eq!(launch.script_path, std::path::absolute(&script).unwrap());
        }
    }

    #[test]
    fn rejects_node_com_on_path_even_before_node_exe() {
        let tmp = tempfile::tempdir().unwrap();
        let shim_dir = tmp.path().join("shim");
        let com_dir = tmp.path().join("com-bin");
        let exe_dir = tmp.path().join("exe-bin");
        let script_rel = r"node_modules\@openai\codex-acp\bin\codex-acp.js";
        let script = shim_dir.join(script_rel.replace('\\', "/"));
        let shim = shim_dir.join("codex-acp.cmd");
        write_file(&com_dir.join("node.com"), "");
        write_file(&exe_dir.join("node.exe"), "");
        write_file(&script, "");
        write_file(&shim, &standard_npm_shim(script_rel));

        // Only node.com
        let env_only_com = env_with_path(&[&com_dir], Some(".COM;.EXE;.BAT;.CMD"));
        assert!(resolve_windows_npm_shim_direct(&shim, &env_only_com).is_none());

        // node.com earlier on PATH than node.exe
        let env_com_first = env_with_path(&[&com_dir, &exe_dir], Some(".COM;.EXE;.BAT;.CMD"));
        assert!(resolve_windows_npm_shim_direct(&shim, &env_com_first).is_none());

        // Wrappers .cmd / .bat / .js also rejected
        for wrapper in ["node.cmd", "node.bat", "node.js"] {
            let wrap_tmp = tempfile::tempdir().unwrap();
            let wrap_dir = wrap_tmp.path();
            write_file(&wrap_dir.join(wrapper), "");
            let env_wrap = env_with_path(&[wrap_dir], Some(".JS;.CMD;.BAT;.EXE"));
            assert!(
                resolve_windows_npm_shim_direct(&shim, &env_wrap).is_none(),
                "must reject {wrapper}"
            );
        }
    }

    #[test]
    fn rejects_extra_flags_extra_env_multiple_scripts_and_invalid_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let shim_dir = tmp.path();
        let node = shim_dir.join("node.exe");
        let script_rel = r"node_modules\@openai\codex-acp\bin\codex-acp.js";
        let script = shim_dir.join(script_rel.replace('\\', "/"));
        let shim = shim_dir.join("codex-acp.cmd");
        write_file(&node, "");
        write_file(&script, "");
        let env = env_with_path(&[], None);

        // Extra Node flag
        let extra_flag = standard_npm_shim(script_rel).replace(
            &format!(r#""%_prog%"  "%dp0%\{script_rel}""#),
            &format!(r#""%_prog%" --max-old-space-size=4096 "%dp0%\{script_rel}""#),
        );
        write_file(&shim, &extra_flag);
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Extra env var beyond boilerplate
        let extra_env = standard_npm_shim(script_rel).replace(
            "SETLOCAL\r\n",
            "SETLOCAL\r\nSET NODE_OPTIONS=--no-warnings\r\n",
        );
        write_file(&shim, &extra_env);
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Multiple script invocation lines
        let multi = format!(
            "{}\r\n\"%_prog%\" \"%dp0%\\{script_rel}\" %*\r\n",
            standard_npm_shim(script_rel)
        );
        write_file(&shim, &multi);
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Missing script
        write_file(
            &shim,
            &standard_npm_shim(r"node_modules\@openai\codex-acp\bin\missing.js"),
        );
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Non-JS script extension
        let non_js_rel = r"node_modules\@openai\codex-acp\bin\codex-acp.sh";
        write_file(&shim_dir.join(non_js_rel.replace('\\', "/")), "");
        write_file(&shim, &standard_npm_shim(non_js_rel));
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Path traversal outside node_modules
        write_file(
            &shim,
            &standard_npm_shim(r"node_modules\..\evil.js"),
        );
        assert!(resolve_windows_npm_shim_direct(&shim, &env).is_none());

        // Non-.cmd launcher file
        let bat = shim_dir.join("codex-acp.bat");
        write_file(&bat, &standard_npm_shim(script_rel));
        assert!(resolve_windows_npm_shim_direct(&bat, &env).is_none());
    }
}
