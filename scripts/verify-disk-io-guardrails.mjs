import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
)

const WORKFLOW_PATHS = [
  ".github/workflows/fork-test.yml",
  ".github/workflows/fork-release.yml",
]

const REQUIRED_WORKFLOW_SNIPPETS = [
  "node scripts/verify-disk-io-guardrails.mjs",
  "node --test scripts/verify-disk-io-guardrails.test.mjs",
  "cargo test -p codeg --lib auto_sync",
  "cargo test -p codeg-core --lib import_service",
  "cargo test -p codeg-core --lib git_credential",
  "cargo test -p codeg-history --lib parsers::antigravity",
  "cargo test -p codeg-history --lib parsers::cursor",
  "cargo test -p codeg-history --lib parsers::sqlite_ro",
  "cargo test -p codeg-history --lib parsers::summary_cache",
]

export function isIdentBoundaryBefore(source, index) {
  if (index <= 0) return true
  return !/[\p{ID_Continue}_]/u.test(source[index - 1])
}

export function consumeCharLiteral(source, quoteIndex) {
  if (source[quoteIndex] !== "'" || quoteIndex + 1 >= source.length) {
    return -1
  }
  if (source[quoteIndex + 1] === "\\") {
    let pos = quoteIndex + 2
    if (pos >= source.length || source[pos] === "\n" || source[pos] === "\r") {
      return -1
    }
    pos += 1
    const maxPos = Math.min(source.length, quoteIndex + 20)
    while (pos < maxPos) {
      const ch = source[pos]
      if (ch === "'") return pos + 1
      if (ch === "\n" || ch === "\r") return -1
      pos += 1
    }
    return -1
  }

  const next = source[quoteIndex + 1]
  if (next === "'" || next === "\n" || next === "\r") {
    return -1
  }
  const cp = source.codePointAt(quoteIndex + 1)
  const charLen = cp !== undefined && cp > 0xffff ? 2 : 1
  if (source[quoteIndex + 1 + charLen] === "'") {
    return quoteIndex + 2 + charLen
  }
  return -1
}

function consumeRustLiteral(source, index) {
  const ch = source[index]

  // Raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
  if (isIdentBoundaryBefore(source, index)) {
    const rIdx = ch === "b" || ch === "c" ? index + 1 : index
    if (source[rIdx] === "r") {
      let k = rIdx + 1
      while (source[k] === "#") k += 1
      if (source[k] === '"') {
        const hashes = k - (rIdx + 1)
        const closingHashes = "#".repeat(hashes)
        let pos = k + 1
        while (pos < source.length) {
          if (
            source[pos] === '"' &&
            source.startsWith(closingHashes, pos + 1)
          ) {
            return pos + 1 + hashes
          }
          pos += 1
        }
        return source.length
      }
    }
  }

  // Normal / byte / C string literals: "...", b"...", c"..."
  const isPrefixedStr =
    (ch === "b" || ch === "c") &&
    source[index + 1] === '"' &&
    isIdentBoundaryBefore(source, index)
  if (ch === '"' || isPrefixedStr) {
    let pos = (ch === '"' ? index : index + 1) + 1
    while (pos < source.length) {
      if (source[pos] === "\\") {
        pos += 2
        continue
      }
      if (source[pos] === '"') {
        return pos + 1
      }
      pos += 1
    }
    return source.length
  }

  // Byte char literal b'...' vs char literal '...'
  if (
    ch === "b" &&
    source[index + 1] === "'" &&
    isIdentBoundaryBefore(source, index)
  ) {
    return consumeCharLiteral(source, index + 1)
  }
  if (ch === "'") {
    return consumeCharLiteral(source, index)
  }

  return -1
}

export function blankPreservingNewlines(text) {
  let out = ""
  for (let i = 0; i < text.length; i += 1) {
    out += text[i] === "\n" ? "\n" : " "
  }
  return out
}

export function stripRustComments(source) {
  const chunks = []
  let i = 0
  let copyStart = 0

  while (i < source.length) {
    const litEnd = consumeRustLiteral(source, i)
    if (litEnd !== -1) {
      i = litEnd
      continue
    }

    if (source[i] === "/" && source[i + 1] === "/") {
      if (i > copyStart) chunks.push(source.slice(copyStart, i))
      const commentStart = i
      i += 2
      while (i < source.length && source[i] !== "\n") {
        i += 1
      }
      chunks.push(blankPreservingNewlines(source.slice(commentStart, i)))
      copyStart = i
      continue
    }

    if (source[i] === "/" && source[i + 1] === "*") {
      if (i > copyStart) chunks.push(source.slice(copyStart, i))
      const commentStart = i
      i += 2
      let depth = 1
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      chunks.push(blankPreservingNewlines(source.slice(commentStart, i)))
      copyStart = i
      continue
    }

    i += 1
  }

  if (copyStart < source.length) {
    chunks.push(source.slice(copyStart))
  }
  return chunks.join("")
}

function consumeBalanced(code, openIndex, openCh, closeCh) {
  let pos = openIndex + 1
  let depth = 1
  while (pos < code.length && depth > 0) {
    const litEnd = consumeRustLiteral(code, pos)
    if (litEnd !== -1) {
      pos = litEnd
      continue
    }
    if (code[pos] === openCh) depth += 1
    else if (code[pos] === closeCh) depth -= 1
    pos += 1
  }
  return pos
}

export function stripCfgTestItems(codeNoComments) {
  const chunks = []
  let i = 0
  let copyStart = 0

  while (i < codeNoComments.length) {
    const litEnd = consumeRustLiteral(codeNoComments, i)
    if (litEnd !== -1) {
      i = litEnd
      continue
    }

    if (codeNoComments[i] === "#" && codeNoComments[i + 1] === "[") {
      const attrEnd = consumeBalanced(codeNoComments, i + 1, "[", "]")
      const inner = codeNoComments.slice(i + 2, attrEnd - 1).replace(/\s+/g, "")

      if (
        inner === "cfg(test)" ||
        (inner === 'cfg(any(test,feature="test-utils"))' &&
          /^\s*pub mod testing\s*\{/.test(codeNoComments.slice(attrEnd)))
      ) {
        if (i > copyStart) chunks.push(codeNoComments.slice(copyStart, i))

        let pos = attrEnd
        while (pos < codeNoComments.length) {
          while (
            pos < codeNoComments.length &&
            /\s/.test(codeNoComments[pos])
          ) {
            pos += 1
          }
          if (codeNoComments[pos] === "#" && codeNoComments[pos + 1] === "[") {
            pos = consumeBalanced(codeNoComments, pos + 1, "[", "]")
            continue
          }
          break
        }

        let parenDepth = 0
        let bracketDepth = 0
        let braceDepth = 0
        let sawTopBrace = false
        while (pos < codeNoComments.length) {
          const strEnd = consumeRustLiteral(codeNoComments, pos)
          if (strEnd !== -1) {
            pos = strEnd
            continue
          }
          const c = codeNoComments[pos]
          if (c === "(") {
            parenDepth += 1
          } else if (c === ")" && parenDepth > 0) {
            parenDepth -= 1
          } else if (c === "[") {
            bracketDepth += 1
          } else if (c === "]" && bracketDepth > 0) {
            bracketDepth -= 1
          } else if (c === "{") {
            braceDepth += 1
            if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 1) {
              sawTopBrace = true
            }
          } else if (c === "}" && braceDepth > 0) {
            braceDepth -= 1
            if (
              sawTopBrace &&
              braceDepth === 0 &&
              parenDepth === 0 &&
              bracketDepth === 0
            ) {
              pos += 1
              break
            }
          } else if (
            c === ";" &&
            parenDepth === 0 &&
            bracketDepth === 0 &&
            braceDepth === 0
          ) {
            pos += 1
            break
          }
          pos += 1
        }

        chunks.push(blankPreservingNewlines(codeNoComments.slice(i, pos)))
        i = pos
        copyStart = pos
        continue
      }

      i = attrEnd
      continue
    }

    i += 1
  }

  if (copyStart < codeNoComments.length) {
    chunks.push(codeNoComments.slice(copyStart))
  }
  return chunks.join("")
}

function readUtf8NoBomSafe(rootDir, relPath, errors) {
  const fullPath = path.join(rootDir, relPath)
  if (!fs.existsSync(fullPath)) {
    errors.push(`Missing required file: ${relPath}`)
    return null
  }
  const buf = fs.readFileSync(fullPath)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    errors.push(`UTF-8 BOM detected in ${relPath}`)
    return null
  }
  return buf.toString("utf8")
}

function collectRustFiles(dirPath, rootDir) {
  const out = []
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectRustFiles(fullPath, rootDir))
    } else if (entry.isFile() && entry.name.endsWith(".rs")) {
      out.push(path.relative(rootDir, fullPath).replace(/\\/g, "/"))
    }
  }
  return out
}

function parseRustSources(rootDir, relPath, errors) {
  const raw = readUtf8NoBomSafe(rootDir, relPath, errors)
  if (raw === null) return null
  const noComments = stripRustComments(raw)
  const prod = stripCfgTestItems(noComments)
  return { raw, noComments, prod }
}

export function runGuardrails(rootDir = DEFAULT_ROOT) {
  const errors = []
  const parsersDirRel = "src-tauri/crates/codeg-history/src/parsers"
  const parsersDirFull = path.join(rootDir, parsersDirRel)

  // Group 1: Single-pass auto_sync and zero-write convergence
  const autoSyncRel = "src-tauri/src/auto_sync.rs"
  const autoSync = parseRustSources(rootDir, autoSyncRel, errors)
  if (autoSync) {
    if (!autoSync.prod.includes("collect_all_local_summaries_once")) {
      errors.push(
        `${autoSyncRel} must call collect_all_local_summaries_once for single-pass sync`
      )
    }
    if (!autoSync.prod.includes("auto_sync_summaries_for_folders")) {
      errors.push(
        `${autoSyncRel} must dispatch batches via auto_sync_summaries_for_folders`
      )
    }
    if (/\bimport_local_conversations_core\b/.test(autoSync.prod)) {
      errors.push(
        `${autoSyncRel} must NOT call import_local_conversations_core per folder`
      )
    }
    if (/\blist_conversations\b/.test(autoSync.prod)) {
      errors.push(
        `${autoSyncRel} must NOT call list_conversations directly (use collect_all_local_summaries_once)`
      )
    }
  }

  const importServiceRel =
    "src-tauri/crates/codeg-core/src/db/service/import_service.rs"
  const importService = parseRustSources(rootDir, importServiceRel, errors)
  if (importService) {
    if (
      !/pub\s+async\s+fn\s+collect_all_local_summaries_once\b/.test(
        importService.prod
      )
    ) {
      errors.push(
        `${importServiceRel} must export pub async fn collect_all_local_summaries_once`
      )
    }
    if (
      !/pub\s+async\s+fn\s+auto_sync_summaries_for_folders\b/.test(
        importService.prod
      )
    ) {
      errors.push(
        `${importServiceRel} must export pub async fn auto_sync_summaries_for_folders`
      )
    }
    if (
      !importService.noComments.includes(
        "auto_sync_summaries_for_folders_only_invalidates_token_usage_when_row_changes"
      )
    ) {
      errors.push(
        `${importServiceRel} must retain regression test auto_sync_summaries_for_folders_only_invalidates_token_usage_when_row_changes`
      )
    }
  }

  // Group 2: SQLite locking safety & summary caching across ALL history parsers
  let parserFiles = []
  if (!fs.existsSync(parsersDirFull)) {
    errors.push(`Missing history parsers directory: ${parsersDirRel}`)
  } else {
    parserFiles = collectRustFiles(parsersDirFull, rootDir)
    if (parserFiles.length === 0) {
      errors.push(`No .rs files found under ${parsersDirRel}`)
    }
  }

  for (const relPath of parserFiles) {
    const parsed = parseRustSources(rootDir, relPath, errors)
    if (!parsed) continue

    if (/immutable\s*=\s*1/i.test(parsed.prod)) {
      errors.push(
        `${relPath} must NOT pass immutable=1 to SQLite (bypasses locks and hot rollback recovery)`
      )
    }

    const baseName = path.posix.basename(relPath)
    // A separate unit-test file is only exempt when its parent gates it.
    if (baseName === "tests.rs") {
      const parent = path.posix.dirname(relPath)
      const parentModule = [parent + ".rs", parent + "/mod.rs"].find((p) =>
        fs.existsSync(path.join(rootDir, p))
      )
      if (
        parentModule &&
        /^\s*#\[cfg\(test\)\]\s*mod tests;/m.test(
          stripRustComments(
            fs.readFileSync(path.join(rootDir, parentModule), "utf8")
          )
        )
      )
        continue
    }
    if (
      baseName !== "sqlite_ro.rs" &&
      baseName !== "summary_cache.rs" &&
      /\brusqlite\b/.test(parsed.prod)
    ) {
      if (
        !parsed.prod.includes(
          "summary_cache::get_or_parse_sqlite_with_companions"
        )
      ) {
        errors.push(
          `${relPath} imports rusqlite and must cache summaries via summary_cache::get_or_parse_sqlite_with_companions`
        )
      }
      if (!parsed.prod.includes("sqlite_ro::with_read_tx")) {
        errors.push(
          `${relPath} imports rusqlite and must read summaries via sqlite_ro::with_read_tx`
        )
      }
    }
  }

  const antigravityRel = `${parsersDirRel}/antigravity.rs`
  const antigravity = parseRustSources(rootDir, antigravityRel, errors)
  if (antigravity) {
    if (
      /SELECT\s+count\s*\(\s*\*\s*\)\s+FROM\s+steps/i.test(antigravity.prod)
    ) {
      errors.push(
        `${antigravityRel} must NOT scan steps with SELECT count(*) FROM steps`
      )
    }
    if (!/SELECT\s+1\s+FROM\s+steps\s+LIMIT\s+1/i.test(antigravity.prod)) {
      errors.push(
        `${antigravityRel} must probe steps with O(1) SELECT 1 FROM steps LIMIT 1`
      )
    }
    if (!antigravity.prod.includes("load_summary_index_cached")) {
      errors.push(
        `${antigravityRel} must cache conversation_summaries.db via load_summary_index_cached`
      )
    }
  }

  const cursorRel = `${parsersDirRel}/cursor.rs`
  const cursor = parseRustSources(rootDir, cursorRel, errors)
  if (cursor) {
    if (/SELECT\s+count\s*\(\s*\*\s*\)\s+FROM\s+meta/i.test(cursor.prod)) {
      errors.push(
        `${cursorRel} must NOT scan meta with SELECT count(*) FROM meta`
      )
    }
    if (!/SELECT\s+1\s+FROM\s+meta\s+LIMIT\s+1/i.test(cursor.prod)) {
      errors.push(
        `${cursorRel} must probe meta with O(1) SELECT 1 FROM meta LIMIT 1`
      )
    }
  }

  const sqliteRoRel = `${parsersDirRel}/sqlite_ro.rs`
  const sqliteRo = parseRustSources(rootDir, sqliteRoRel, errors)
  if (sqliteRo) {
    if (
      !/open_with_fallback\(\s*db_path,\s*false,\s*&probe\s*\)/.test(
        sqliteRo.prod
      )
    ) {
      errors.push(
        `${sqliteRoRel} open_snapshot must keep open_with_fallback(db_path, false, &probe) transaction-free for PRAGMA data_version polling`
      )
    }
    if (!sqliteRo.prod.includes("BEGIN DEFERRED")) {
      errors.push(
        `${sqliteRoRel} must enter BEGIN DEFERRED read transaction for with_read_tx`
      )
    }
    if (!/fn\s+has_hot_journal\b/.test(sqliteRo.prod)) {
      errors.push(`${sqliteRoRel} must retain fn has_hot_journal`)
    }
    if (!/fn\s+read_wal_index_header\b/.test(sqliteRo.prod)) {
      errors.push(`${sqliteRoRel} must retain fn read_wal_index_header`)
    }
    if (!sqliteRo.prod.includes("SHM_INDEX_HDR_PAIR_BYTES")) {
      errors.push(`${sqliteRoRel} must retain SHM_INDEX_HDR_PAIR_BYTES check`)
    }
  }

  // Group 3: Idempotent periodic disk writes
  const gitCredRel = "src-tauri/crates/codeg-core/src/git_credential.rs"
  const gitCred = parseRustSources(rootDir, gitCredRel, errors)
  if (gitCred) {
    const calls = gitCred.prod.match(
      /place_helper\(\s*&script_path,\s*&content\s*\)\?/g
    )
    if (
      calls?.length !== 2 ||
      !/if is_in_place\(path, content\)\s*\{\s*return Ok\(\(\)\);/.test(
        gitCred.prod
      ) ||
      !gitCred.prod.includes(
        "std::fs::read(path).is_ok_and(|there| there == content.as_bytes())"
      ) ||
      !gitCred.prod.includes("codeg_extension::atomic::rename(&part, path)")
    ) {
      errors.push(
        `${gitCredRel} must skip identical helpers in both branches and replace changed helpers atomically`
      )
    }
    if (
      !gitCred.noComments.includes(
        "test_create_credential_helper_script_skips_unchanged_rewrite"
      )
    ) {
      errors.push(
        `${gitCredRel} must retain test_create_credential_helper_script_skips_unchanged_rewrite`
      )
    }
  }

  // Group 4: CI & Release workflow enforcement parity
  for (const wfRel of WORKFLOW_PATHS) {
    const wf = readUtf8NoBomSafe(rootDir, wfRel, errors)
    if (wf === null) continue
    for (const snippet of REQUIRED_WORKFLOW_SNIPPETS) {
      if (!wf.includes(snippet)) {
        errors.push(`${wfRel} is missing required check: ${snippet}`)
      }
    }
    const hasHistoryClippy = wf
      .split(/\r?\n/)
      .some(
        (line) =>
          line.includes("cargo clippy") && line.includes("-p codeg-history")
      )
    if (!hasHistoryClippy) {
      errors.push(`${wfRel} is missing cargo clippy check for -p codeg-history`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedParsers: parserFiles.length,
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const result = runGuardrails()
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`FAIL: ${err}`)
    }
    process.exit(1)
  }
  console.log(
    `OK: background disk I/O guardrails verified (${result.checkedParsers} parser files checked, ${WORKFLOW_PATHS.length} workflows verified)`
  )
}
