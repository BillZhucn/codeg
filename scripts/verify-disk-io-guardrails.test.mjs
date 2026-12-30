import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  runGuardrails,
  stripCfgTestItems,
  stripRustComments,
} from "./verify-disk-io-guardrails.mjs"

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
)

const MINIMAL_FIXTURE_FILES = [
  ".github/workflows/fork-test.yml",
  ".github/workflows/fork-release.yml",
  "src-tauri/src/auto_sync.rs",
  "src-tauri/crates/codeg-core/src/db/service/import_service.rs",
  "src-tauri/crates/codeg-core/src/git_credential.rs",
  "src-tauri/crates/codeg-history/src/parsers/sqlite_ro.rs",
  "src-tauri/crates/codeg-history/src/parsers/summary_cache.rs",
  "src-tauri/crates/codeg-history/src/parsers/antigravity.rs",
  "src-tauri/crates/codeg-history/src/parsers/cursor.rs",
]

function withFixtureCopy(mutateFn) {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "codeg-disk-io-guardrails-")
  )
  try {
    for (const relPath of MINIMAL_FIXTURE_FILES) {
      const src = path.join(REPO_ROOT, relPath)
      const dst = path.join(tmpDir, relPath)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
    }
    mutateFn(tmpDir)
    return runGuardrails(tmpDir)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

test("stripRustComments preserves literals and strips comments including nested blocks", () => {
  const input = [
    'let a = "sqlite://foo?mode=ro // not a comment";',
    'let b = r#"// keep me /* keep me */ immutable=1"#;',
    'let c = br#"/* keep bytes */"#;',
    "let r#type = 1;",
    "fn borrow<'a, 'b>(x: &'a str, ch: char) -> char {",
    "    let slash = '/';",
    "    let quote = '\\'';",
    "    let bslash = b'/';",
    "    let _ = ch;",
    "    slash // trailing line comment immutable=1",
    "}",
    "/* outer /* nested // still comment */ still outer */",
    "let tail = 42;",
  ].join("\n")

  const stripped = stripRustComments(input)
  assert.match(stripped, /sqlite:\/\/foo\?mode=ro \/\/ not a comment/)
  assert.match(stripped, /r#"\/\/ keep me \/\* keep me \*\/ immutable=1"#/)
  assert.match(stripped, /br#"\/\* keep bytes \*\/"#/)
  assert.match(stripped, /let r#type = 1;/)
  assert.match(stripped, /fn borrow<'a, 'b>/)
  assert.match(stripped, /let slash = '\/';/)
  assert.match(stripped, /let quote = '\\'';/)
  assert.match(stripped, /let bslash = b'\/';/)
  assert.doesNotMatch(stripped, /trailing line comment/)
  assert.doesNotMatch(stripped, /still outer/)
  assert.match(stripped, /let tail = 42;/)
  assert.equal(stripped.split("\n").length, input.split("\n").length)
})

test("stripCfgTestItems removes #[cfg(test)] items while keeping #[cfg(windows)] and test-utils", () => {
  const input = [
    '#[cfg(any(test, feature = "test-utils"))]',
    "pub fn shared_helper() -> i32 { 1 }",
    '#[cfg(any(test, feature = "test-utils"))]',
    "pub mod testing { use rusqlite::Connection; }",
    "",
    "#[cfg(test)]",
    "#[allow(dead_code)]",
    "fn mid_file_test_helper() {",
    '    let s = "immutable=1 }";',
    "    let arr: [u8; 2] = [1, 2];",
    "}",
    "",
    "#[cfg(windows)]",
    "pub fn windows_prod() -> i32 { 2 }",
    "",
    "#[ cfg ( test ) ]",
    "mod tests {",
    "    use super::*;",
    "    fn inside() { let x = [0; 4]; }",
    "}",
  ].join("\n")

  const prod = stripCfgTestItems(input)
  assert.match(prod, /pub fn shared_helper/)
  assert.doesNotMatch(prod, /use rusqlite::Connection/)
  assert.match(prod, /pub fn windows_prod/)
  assert.doesNotMatch(prod, /mid_file_test_helper/)
  assert.doesNotMatch(prod, /immutable=1/)
  assert.doesNotMatch(prod, /mod tests/)
  assert.equal(prod.split("\n").length, input.split("\n").length)
})

test("runGuardrails passes on the current repository", () => {
  const res = runGuardrails(REPO_ROOT)
  assert.equal(
    res.ok,
    true,
    `Expected repository guardrails to pass, got:\n${res.errors.join("\n")}`
  )
  assert.ok(res.checkedParsers >= 3)
})

test("flags immutable=1 in a history parser production block", () => {
  const res = withFixtureCopy((dir) => {
    const p = path.join(
      dir,
      "src-tauri/crates/codeg-history/src/parsers/cursor.rs"
    )
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      `fn sneaky() { let _ = "file:x?mode=ro&immutable=1"; }\n${content}`,
      "utf8"
    )
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes("immutable=1")))
})

test("flags a new rusqlite parser missing summary_cache or with_read_tx", () => {
  const res = withFixtureCopy((dir) => {
    const p = path.join(
      dir,
      "src-tauri/crates/codeg-history/src/parsers/foo.rs"
    )
    fs.writeFileSync(
      p,
      `use rusqlite::Connection;\npub fn scan() -> Option<Connection> { None }\n`,
      "utf8"
    )
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes("foo.rs")))
  assert.ok(res.errors.some((e) => e.includes("with_read_tx")))
})

test("flags count(*) regression in antigravity.rs and cursor.rs", () => {
  const agyRes = withFixtureCopy((dir) => {
    const p = path.join(
      dir,
      "src-tauri/crates/codeg-history/src/parsers/antigravity.rs"
    )
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      content.replace(
        "SELECT 1 FROM steps LIMIT 1",
        "SELECT count(*) FROM steps"
      ),
      "utf8"
    )
  })
  assert.equal(agyRes.ok, false)
  assert.ok(agyRes.errors.some((e) => e.includes("antigravity.rs")))

  const curRes = withFixtureCopy((dir) => {
    const p = path.join(
      dir,
      "src-tauri/crates/codeg-history/src/parsers/cursor.rs"
    )
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      content.replace(
        "SELECT 1 FROM meta LIMIT 1",
        "SELECT count(*) FROM meta"
      ),
      "utf8"
    )
  })
  assert.equal(curRes.ok, false)
  assert.ok(curRes.errors.some((e) => e.includes("cursor.rs")))
})

test("flags per-folder import_local_conversations_core regression in auto_sync.rs", () => {
  const res = withFixtureCopy((dir) => {
    const p = path.join(dir, "src-tauri/src/auto_sync.rs")
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      `async fn bad_sync() { import_local_conversations_core(); }\n${content}`,
      "utf8"
    )
  })
  assert.equal(res.ok, false)
  assert.ok(
    res.errors.some((e) => e.includes("import_local_conversations_core"))
  )
})

test("flags missing idempotency check in git_credential.rs", () => {
  const res = withFixtureCopy((dir) => {
    const p = path.join(
      dir,
      "src-tauri/crates/codeg-core/src/git_credential.rs"
    )
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      content.replace(
        "place_helper(&script_path, &content)?",
        "exists_check()"
      ),
      "utf8"
    )
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes("git_credential.rs")))
})

test("flags dropped sqlite_ro test or guardrail step in workflow files", () => {
  const res = withFixtureCopy((dir) => {
    const p = path.join(dir, ".github/workflows/fork-test.yml")
    const content = fs.readFileSync(p, "utf8")
    fs.writeFileSync(
      p,
      content.replace(
        "cargo test -p codeg-history --lib parsers::sqlite_ro",
        ""
      ),
      "utf8"
    )
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes("parsers::sqlite_ro")))
})
