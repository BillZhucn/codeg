import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { stripRustComments } from "./verify-disk-io-guardrails.mjs"

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
)

export const MIDDLE_CRATES = [
  "codeg-core",
  "codeg-acp",
  "codeg-work",
  "codeg-harness",
  "codeg-personal-agent",
]

const BOXED_ASYNC_ATTR_RE =
  /#\s*\[\s*(?:(?:::)?codeg_macros\s*::\s*)?boxed_async(?:\s*\(\s*\?\s*Send\s*\))?\s*\]/g
const TAURI_COMMAND_ATTR_RE =
  /#\s*\[\s*(?:cfg_attr\s*\([^)]*,\s*)?(?:(?:::)?tauri\s*::\s*)?command\b/g
const IGNORE_COMMENT_RE =
  /(?:\/\/[^\n]*\bboxed_async\s*:\s*ignore\b|\/\*[\s\S]*?\bboxed_async\s*:\s*ignore\b[\s\S]*?\*\/)/

const WRAPPER_TYPES = new Set([
  "Arc",
  "Weak",
  "Mutex",
  "RwLock",
  "Option",
  "OnceLock",
  "LazyLock",
  "Box",
  "RefCell",
  "Cell",
  "Vec",
])

const NON_CALL_KEYWORDS = new Set([
  "fn",
  "struct",
  "enum",
  "trait",
  "type",
  "mod",
  "macro_rules",
  "let",
  "mut",
  "ref",
  "async",
  "if",
  "while",
  "match",
  "for",
  "return",
  "impl",
  "where",
  "in",
  "as",
  "pub",
  "use",
  "const",
  "static",
  "else",
  "loop",
  "move",
  "unsafe",
  "extern",
  "crate",
  "super",
  "self",
  "Self",
  "Some",
  "None",
  "Ok",
  "Err",
])

const DECL_PREFIX_KEYWORDS = new Set([
  "fn",
  "struct",
  "enum",
  "trait",
  "type",
  "mod",
  "macro_rules",
  "impl",
  "use",
  "const",
  "static",
  "extern",
])

function isIdentBoundaryBefore(source, index) {
  if (index <= 0) return true
  return !/[\p{ID_Continue}_]/u.test(source[index - 1])
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch)
}

function blankPreservingNewlines(text) {
  let out = ""
  for (let i = 0; i < text.length; i += 1) {
    out += text[i] === "\n" ? "\n" : " "
  }
  return out
}

function consumeCharLiteral(source, quoteIndex) {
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
            return {
              end: pos + 1 + hashes,
              innerStart: k + 1,
              innerEnd: pos,
            }
          }
          pos += 1
        }
        return {
          end: source.length,
          innerStart: k + 1,
          innerEnd: source.length,
        }
      }
    }
  }

  // Normal / byte / C string literals: "...", b"...", c"..."
  const isPrefixedStr =
    (ch === "b" || ch === "c") &&
    source[index + 1] === '"' &&
    isIdentBoundaryBefore(source, index)
  if (ch === '"' || isPrefixedStr) {
    const openQuote = ch === '"' ? index : index + 1
    let pos = openQuote + 1
    while (pos < source.length) {
      if (source[pos] === "\\") {
        pos += 2
        continue
      }
      if (source[pos] === '"') {
        return {
          end: pos + 1,
          innerStart: openQuote + 1,
          innerEnd: pos,
        }
      }
      pos += 1
    }
    return {
      end: source.length,
      innerStart: openQuote + 1,
      innerEnd: source.length,
    }
  }

  // Byte char literal b'...' vs char literal '...' (leaves lifetimes intact)
  if (
    ch === "b" &&
    source[index + 1] === "'" &&
    isIdentBoundaryBefore(source, index)
  ) {
    const end = consumeCharLiteral(source, index + 1)
    if (end !== -1) {
      return { end, innerStart: index + 2, innerEnd: end - 1 }
    }
    return null
  }
  if (ch === "'") {
    const end = consumeCharLiteral(source, index)
    if (end !== -1) {
      return { end, innerStart: index + 1, innerEnd: end - 1 }
    }
  }

  return null
}

/**
 * Blank out the interiors of Rust string, raw-string, byte-string, C-string,
 * and char literals while preserving newlines, offsets, and Rust lifetimes.
 */
export function blankRustLiterals(source) {
  const chunks = []
  let i = 0
  let copyStart = 0

  while (i < source.length) {
    const lit = consumeRustLiteral(source, i)
    if (lit) {
      if (lit.innerStart > copyStart) {
        chunks.push(source.slice(copyStart, lit.innerStart))
      }
      if (lit.innerEnd > lit.innerStart) {
        chunks.push(
          blankPreservingNewlines(source.slice(lit.innerStart, lit.innerEnd))
        )
      }
      copyStart = lit.innerEnd
      i = lit.end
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
    const lit = consumeRustLiteral(code, pos)
    if (lit) {
      pos = lit.end
      continue
    }
    if (code[pos] === openCh) depth += 1
    else if (code[pos] === closeCh) depth -= 1
    pos += 1
  }
  return pos
}

function splitTopLevelCommas(text) {
  const parts = []
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "(") paren += 1
    else if (ch === ")" && paren > 0) paren -= 1
    else if (ch === "[") bracket += 1
    else if (ch === "]" && bracket > 0) bracket -= 1
    else if (ch === "{") brace += 1
    else if (ch === "}" && brace > 0) brace -= 1
    else if (ch === "<") angle += 1
    else if (ch === ">" && angle > 0) angle -= 1
    else if (
      ch === "," &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0 &&
      angle === 0
    ) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

export function isTestOnlyCfgExpr(rawInner) {
  const expr = rawInner.replace(/\s+/g, "")
  if (!expr.startsWith("cfg(") || !expr.endsWith(")")) return false
  return evalTestOnlyCfgPredicate(expr.slice(4, -1))
}

function evalTestOnlyCfgPredicate(pred) {
  if (!pred) return false
  if (pred === "test" || pred === 'feature="test-utils"') return true
  if (pred.startsWith("not(") && pred.endsWith(")")) return false
  if (pred.startsWith("any(") && pred.endsWith(")")) {
    const args = splitTopLevelCommas(pred.slice(4, -1)).filter(Boolean)
    return args.length > 0 && args.every((a) => evalTestOnlyCfgPredicate(a))
  }
  if (pred.startsWith("all(") && pred.endsWith(")")) {
    const args = splitTopLevelCommas(pred.slice(4, -1)).filter(Boolean)
    return args.some((a) => evalTestOnlyCfgPredicate(a))
  }
  return false
}

function consumeAnnotatedItemEnd(codeNoComments, startAfterAttr) {
  let pos = startAfterAttr
  while (pos < codeNoComments.length) {
    while (pos < codeNoComments.length && /\s/.test(codeNoComments[pos])) {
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
    const lit = consumeRustLiteral(codeNoComments, pos)
    if (lit) {
      pos = lit.end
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
  return pos
}

export function isWholeFileTestOnly(codeNoComments) {
  let i = 0
  let braceDepth = 0
  while (i < codeNoComments.length) {
    const lit = consumeRustLiteral(codeNoComments, i)
    if (lit) {
      i = lit.end
      continue
    }
    const ch = codeNoComments[i]
    if (ch === "{") {
      braceDepth += 1
      i += 1
      continue
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1
      i += 1
      continue
    }
    if (
      braceDepth === 0 &&
      ch === "#" &&
      codeNoComments[i + 1] === "!" &&
      codeNoComments[i + 2] === "["
    ) {
      const attrEnd = consumeBalanced(codeNoComments, i + 2, "[", "]")
      const inner = codeNoComments.slice(i + 3, attrEnd - 1)
      if (isTestOnlyCfgExpr(inner)) return true
      i = attrEnd
      continue
    }
    i += 1
  }
  return false
}

function stripNestedInnerTestOnlyBlocks(codeNoComments) {
  const ranges = []
  const braceStack = []
  let i = 0

  while (i < codeNoComments.length) {
    const lit = consumeRustLiteral(codeNoComments, i)
    if (lit) {
      i = lit.end
      continue
    }
    const ch = codeNoComments[i]
    if (ch === "{") {
      braceStack.push(i)
      i += 1
      continue
    }
    if (ch === "}") {
      if (braceStack.length > 0) braceStack.pop()
      i += 1
      continue
    }
    if (
      braceStack.length > 0 &&
      ch === "#" &&
      codeNoComments[i + 1] === "!" &&
      codeNoComments[i + 2] === "["
    ) {
      const attrEnd = consumeBalanced(codeNoComments, i + 2, "[", "]")
      const inner = codeNoComments.slice(i + 3, attrEnd - 1)
      if (isTestOnlyCfgExpr(inner)) {
        const openIdx = braceStack.pop()
        const blockEnd = consumeBalanced(codeNoComments, openIdx, "{", "}")
        const blankStart = openIdx + 1
        const blankEnd = Math.max(blankStart, blockEnd - 1)
        ranges.push([blankStart, blankEnd])
        i = blockEnd
        continue
      }
      i = attrEnd
      continue
    }
    i += 1
  }

  if (ranges.length === 0) return codeNoComments
  const chunks = []
  let pos = 0
  for (const [start, end] of ranges) {
    if (start > pos) chunks.push(codeNoComments.slice(pos, start))
    if (end > start) {
      chunks.push(blankPreservingNewlines(codeNoComments.slice(start, end)))
    }
    pos = end
  }
  if (pos < codeNoComments.length) {
    chunks.push(codeNoComments.slice(pos))
  }
  return chunks.join("")
}

/**
 * Strip items guarded by `#[cfg(test)]`, `#[cfg(feature = "test-utils")]`,
 * `#[cfg(any(test, feature = "test-utils"))]`, or `#[cfg(all(test, ...))]`,
 * blanking the whole file when guarded by a file-level `#![cfg(...)]` and
 * blanking only the enclosing block when `#![cfg(...)]` appears inside an
 * inline module. Must be called on comment-stripped source BEFORE
 * `blankRustLiterals`.
 */
export function stripTestOnlyItems(codeNoComments) {
  if (isWholeFileTestOnly(codeNoComments)) {
    return blankPreservingNewlines(codeNoComments)
  }

  const withoutNestedInner = stripNestedInnerTestOnlyBlocks(codeNoComments)
  const chunks = []
  let i = 0
  let copyStart = 0

  while (i < withoutNestedInner.length) {
    const lit = consumeRustLiteral(withoutNestedInner, i)
    if (lit) {
      i = lit.end
      continue
    }
    if (withoutNestedInner[i] === "#" && withoutNestedInner[i + 1] === "[") {
      const attrEnd = consumeBalanced(withoutNestedInner, i + 1, "[", "]")
      const inner = withoutNestedInner.slice(i + 2, attrEnd - 1)
      if (isTestOnlyCfgExpr(inner)) {
        if (i > copyStart) chunks.push(withoutNestedInner.slice(copyStart, i))
        const itemEnd = consumeAnnotatedItemEnd(withoutNestedInner, attrEnd)
        chunks.push(
          blankPreservingNewlines(withoutNestedInner.slice(i, itemEnd))
        )
        i = itemEnd
        copyStart = itemEnd
        continue
      }
      i = attrEnd
      continue
    }
    i += 1
  }

  if (copyStart < withoutNestedInner.length) {
    chunks.push(withoutNestedInner.slice(copyStart))
  }
  return chunks.join("")
}

function findTestOnlyModDecls(codeNoComments) {
  const names = []
  let i = 0
  while (i < codeNoComments.length) {
    const lit = consumeRustLiteral(codeNoComments, i)
    if (lit) {
      i = lit.end
      continue
    }
    if (codeNoComments[i] === "#" && codeNoComments[i + 1] === "[") {
      const attrEnd = consumeBalanced(codeNoComments, i + 1, "[", "]")
      const inner = codeNoComments.slice(i + 2, attrEnd - 1)
      if (isTestOnlyCfgExpr(inner)) {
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
        const rest = codeNoComments.slice(pos, pos + 200)
        const modMatch = rest.match(
          /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/
        )
        if (modMatch) {
          names.push(modMatch[1])
        }
      }
      i = attrEnd
      continue
    }
    i += 1
  }
  return names
}

/**
 * Given a list of repo-relative `.rs` file paths under a source root (e.g.
 * `src-tauri/src`), return a Set of excluded paths declared via test-only
 * `mod <name>;` statements in parent files.
 */
export function collectTestOnlyModuleFiles(relFiles, readFile) {
  const excluded = new Set()
  const dirPrefixes = []

  for (const rel of relFiles) {
    const raw = readFile(rel)
    if (raw === null) continue
    if (!raw.includes("cfg") || !raw.includes("mod")) continue
    const noComments = stripRustComments(raw)
    const modNames = findTestOnlyModDecls(noComments)
    if (modNames.length === 0) continue

    const norm = rel.replace(/\\/g, "/")
    const base = path.posix.basename(norm)
    const dir = path.posix.dirname(norm)
    const modDir =
      base === "mod.rs" || base === "lib.rs" || base === "main.rs"
        ? dir
        : path.posix.join(dir, base.replace(/\.rs$/, ""))

    for (const name of modNames) {
      excluded.add(path.posix.join(modDir, `${name}.rs`))
      dirPrefixes.push(`${path.posix.join(modDir, name)}/`)
    }
  }

  for (const rel of relFiles) {
    const norm = rel.replace(/\\/g, "/")
    if (dirPrefixes.some((p) => norm.startsWith(p))) {
      excluded.add(norm)
    }
  }

  return excluded
}

function stripLeadingAttrs(code, startOffset = 0) {
  let pos = startOffset
  while (pos < code.length) {
    while (pos < code.length && /\s/.test(code[pos])) pos += 1
    if (code[pos] === "#" && code[pos + 1] === "[") {
      pos = consumeBalanced(code, pos + 1, "[", "]")
      continue
    }
    break
  }
  return pos
}

function findMatchingAngle(text, openIndex) {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "<") depth += 1
    else if (ch === ">") {
      // Skip `->`
      if (i > 0 && text[i - 1] === "-") continue
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function hasNonLifetimeGenericParam(genericsInner) {
  const parts = splitTopLevelCommas(genericsInner)
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) continue
    if (!part.startsWith("'")) return true
  }
  return false
}

function classifyImplHeader(headerNoAttrs) {
  const match = headerNoAttrs.match(/^(?:unsafe\s+)?impl\b/)
  if (!match) return null

  let pos = match[0].length
  while (pos < headerNoAttrs.length && /\s/.test(headerNoAttrs[pos])) pos += 1

  if (headerNoAttrs[pos] === "<") {
    const closeAngle = findMatchingAngle(headerNoAttrs, pos)
    if (closeAngle === -1) return { kind: "ignore" }
    const genericsInner = headerNoAttrs.slice(pos + 1, closeAngle)
    if (hasNonLifetimeGenericParam(genericsInner)) {
      return { kind: "ignore" }
    }
    pos = closeAngle + 1
  }

  // Scan target type up to top-level `where`, checking for standalone `for`.
  let angle = 0
  let paren = 0
  let bracket = 0
  const typeStart = pos
  let typeEnd = headerNoAttrs.length
  for (let i = pos; i < headerNoAttrs.length; i += 1) {
    const ch = headerNoAttrs[i]
    if (ch === "<") angle += 1
    else if (ch === ">" && angle > 0 && headerNoAttrs[i - 1] !== "-") {
      angle -= 1
    } else if (ch === "(") paren += 1
    else if (ch === ")" && paren > 0) paren -= 1
    else if (ch === "[") bracket += 1
    else if (ch === "]" && bracket > 0) bracket -= 1
    else if (angle === 0 && paren === 0 && bracket === 0) {
      if (
        headerNoAttrs.startsWith("for", i) &&
        !isIdentChar(headerNoAttrs[i - 1]) &&
        !isIdentChar(headerNoAttrs[i + 3])
      ) {
        return { kind: "ignore" }
      }
      if (
        headerNoAttrs.startsWith("where", i) &&
        !isIdentChar(headerNoAttrs[i - 1]) &&
        !isIdentChar(headerNoAttrs[i + 5])
      ) {
        typeEnd = i
        break
      }
    }
  }

  let target = headerNoAttrs.slice(typeStart, typeEnd).trim()
  // Strip trailing generic args (e.g. `Foo<'a>`)
  while (target.endsWith(">")) {
    let depth = 0
    let openAt = -1
    for (let i = target.length - 1; i >= 0; i -= 1) {
      if (target[i] === ">" && target[i - 1] !== "-") depth += 1
      else if (target[i] === "<") {
        depth -= 1
        if (depth === 0) {
          openAt = i
          break
        }
      }
    }
    if (openAt === -1) break
    target = target.slice(0, openAt).trim()
  }
  const ownerMatch = target.match(/([A-Za-z_][A-Za-z0-9_]*)$/)
  if (!ownerMatch) return { kind: "ignore" }
  return {
    kind: "inherent_impl",
    ownerType: ownerMatch[1],
    localName: target === ownerMatch[1],
  }
}

function classifyScopeOpen(header) {
  const start = stripLeadingAttrs(header, 0)
  const trimmed = header.slice(start).trim()

  if (/^macro_rules\s*!\s*[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    return { kind: "ignore" }
  }
  if (
    /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+[A-Za-z_]/.test(trimmed)
  ) {
    return { kind: "ignore" }
  }
  if (/^(?:unsafe\s+)?impl\b/.test(trimmed)) {
    return classifyImplHeader(trimmed) ?? { kind: "ignore" }
  }
  const modMatch = trimmed.match(
    /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)$/
  )
  if (modMatch) {
    return { kind: "mod", modName: modMatch[1] }
  }
  if (
    /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:default|const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+[A-Za-z_]/.test(
      trimmed
    )
  ) {
    return { kind: "fn_body" }
  }
  if (/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum|union)\b/.test(trimmed)) {
    return { kind: "type_body" }
  }
  return { kind: "other" }
}

function isDeclScope(stack) {
  for (let i = 0; i < stack.length; i += 1) {
    const k = stack[i].kind
    if (k === "mod") continue
    if (k === "inherent_impl" && i === stack.length - 1) continue
    return false
  }
  return true
}

function stripHigherRankedFnTypes(typeText) {
  let out = ""
  let i = 0
  while (i < typeText.length) {
    const rest = typeText.slice(i)
    const bareFnMatch = rest.match(
      /^(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s*\(/
    )
    const fnTraitMatch = rest.match(/^(?:Fn|FnMut|FnOnce)\s*\(/)
    const match = bareFnMatch || fnTraitMatch
    if (match && isIdentBoundaryBefore(typeText, i)) {
      const openParen = i + match[0].length - 1
      const closeParen = consumeBalanced(typeText, openParen, "(", ")")
      let pos = closeParen
      while (pos < typeText.length && /\s/.test(typeText[pos])) pos += 1
      if (typeText.startsWith("->", pos)) {
        pos += 2
        let angle = 0
        let paren = 0
        let bracket = 0
        while (pos < typeText.length) {
          const ch = typeText[pos]
          if (ch === "<") angle += 1
          else if (ch === ">" && angle > 0 && typeText[pos - 1] !== "-") {
            angle -= 1
          } else if (ch === "(") paren += 1
          else if (ch === ")" && paren > 0) paren -= 1
          else if (ch === "[") bracket += 1
          else if (ch === "]" && bracket > 0) bracket -= 1
          else if (
            angle === 0 &&
            paren === 0 &&
            bracket === 0 &&
            (ch === "+" || ch === "," || ch === ">" || ch === ")" || ch === "=")
          ) {
            break
          }
          pos += 1
        }
      }
      out += " "
      i = pos
      continue
    }
    out += typeText[i]
    i += 1
  }
  return out
}

function hasElidedLifetimeInReturn(retType) {
  if (!retType) return false
  const cleaned = stripHigherRankedFnTypes(retType)
  if (/'_\b/.test(cleaned)) return true
  if (/&(?:\s*mut\b)?\s*(?!'[A-Za-z_])/.test(cleaned)) return true
  return false
}

function hasSelfReceiver(paramsInner) {
  const parts = splitTopLevelCommas(paramsInner)
  const first = (parts[0] ?? "").trim()
  if (!first) return false
  // Strip any parameter attributes like `#[allow(...)] &self`
  const afterAttrs = first.slice(stripLeadingAttrs(first, 0)).trim()
  return /^(?:&\s*(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?self\b|(?:mut\s+)?self(?:\s*:|$))/.test(
    afterAttrs
  )
}

function hasVariadicParam(paramsInner) {
  return splitTopLevelCommas(paramsInner).some((p) => p.trim().endsWith("..."))
}

function parseFnSignatureFromHeader(headerNoAttrs) {
  const prefixMatch = headerNoAttrs.match(
    /^(pub(?:\s*\([^)]*\))?\s+)?((?:(?:default|const|unsafe|async|extern(?:\s+"[^"]*")?)\s+)*)fn\s+([A-Za-z_][A-Za-z0-9_]*)/
  )
  if (!prefixMatch) return null

  const visRaw = (prefixMatch[1] ?? "").trim()
  const modsRaw = prefixMatch[2] ?? ""
  const name = prefixMatch[3]
  const isAsync = /\basync\b/.test(modsRaw)
  const isPub = visRaw === "pub"
  const isConst = /\bconst\b/.test(modsRaw)
  const isUnsafe = /\bunsafe\b/.test(modsRaw)
  const isExtern = /\bextern\b/.test(modsRaw)

  let pos = prefixMatch[0].length
  while (pos < headerNoAttrs.length && /\s/.test(headerNoAttrs[pos])) pos += 1

  let genericsInner = ""
  if (headerNoAttrs[pos] === "<") {
    const closeAngle = findMatchingAngle(headerNoAttrs, pos)
    if (closeAngle === -1) return null
    genericsInner = headerNoAttrs.slice(pos + 1, closeAngle)
    pos = closeAngle + 1
    while (pos < headerNoAttrs.length && /\s/.test(headerNoAttrs[pos])) pos += 1
  }

  if (headerNoAttrs[pos] !== "(") return null
  const closeParen = consumeBalanced(headerNoAttrs, pos, "(", ")")
  const paramsInner = headerNoAttrs.slice(pos + 1, closeParen - 1)
  pos = closeParen

  let afterParams = headerNoAttrs.slice(pos).trim()
  // Strip top-level `where ...` clause before checking return type
  let angle = 0
  let paren = 0
  let bracket = 0
  for (let i = 0; i < afterParams.length; i += 1) {
    const ch = afterParams[i]
    if (ch === "<") angle += 1
    else if (ch === ">" && angle > 0 && afterParams[i - 1] !== "-") angle -= 1
    else if (ch === "(") paren += 1
    else if (ch === ")" && paren > 0) paren -= 1
    else if (ch === "[") bracket += 1
    else if (ch === "]" && bracket > 0) bracket -= 1
    else if (
      angle === 0 &&
      paren === 0 &&
      bracket === 0 &&
      afterParams.startsWith("where", i) &&
      !isIdentChar(afterParams[i - 1]) &&
      !isIdentChar(afterParams[i + 5])
    ) {
      afterParams = afterParams.slice(0, i).trim()
      break
    }
  }

  const retType = afterParams.startsWith("->")
    ? afterParams.slice(2).trim()
    : ""

  const eligible =
    isAsync &&
    isPub &&
    !isConst &&
    !isUnsafe &&
    !isExtern &&
    !hasVariadicParam(paramsInner) &&
    !hasNonLifetimeGenericParam(genericsInner) &&
    !/\bimpl\s+/.test(paramsInner) &&
    !/\bimpl\s+/.test(retType) &&
    !hasElidedLifetimeInReturn(retType)

  return {
    name,
    isAsync,
    isPub,
    isSelfMethod: hasSelfReceiver(paramsInner),
    eligible,
    sigOffsetInHeader: prefixMatch.index ?? 0,
  }
}

function analyzeAttrBlock(attrText) {
  const boxedMatches = Array.from(attrText.matchAll(BOXED_ASYNC_ATTR_RE))
  const tauriMatches = Array.from(attrText.matchAll(TAURI_COMMAND_ATTR_RE))
  const hasBoxedAsync = boxedMatches.length > 0
  const hasTauriCommand = tauriMatches.length > 0
  const badPlacement =
    hasBoxedAsync &&
    hasTauriCommand &&
    boxedMatches[0].index < tauriMatches[0].index
  return {
    hasBoxedAsync,
    hasTauriCommand,
    badPlacement,
    boxedOffset: hasBoxedAsync ? boxedMatches[0].index : -1,
  }
}

function lineNumberAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1
  }
  return line
}

function moduleInfoFromRelPath(relPath) {
  const norm = relPath.replace(/\\/g, "/")
  const match = norm.match(/^src-tauri\/crates\/([^/]+)\/src\/(.+)\.rs$/)
  if (!match) {
    return {
      crate: "",
      crateIdent: "",
      modulePath: [],
      moduleName: path.posix.basename(norm, ".rs"),
      ancestorMods: [],
    }
  }
  const crate = match[1]
  const crateIdent = crate.replace(/-/g, "_")
  const parts = match[2].split("/")
  const last = parts[parts.length - 1]
  const modulePath =
    last === "lib" || last === "main" || last === "mod"
      ? parts.slice(0, -1)
      : parts
  const moduleName =
    modulePath.length > 0 ? modulePath[modulePath.length - 1] : crateIdent
  const ancestorMods = modulePath.length > 1 ? modulePath.slice(0, -1) : []
  return { crate, crateIdent, modulePath, moduleName, ancestorMods }
}

function isThinWrapperBody(bodyText, fnName, boxedFnNamesInFile) {
  const nonEmptyLines = bodyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (nonEmptyLines.length > 12) return false
  const awaitMatches = bodyText.match(/\.await\b/g)
  if (awaitMatches && awaitMatches.length > 1) return false

  const coreCallRe = new RegExp(`\\b${fnName}_core\\s*(?:::<[^>]*>)?\\s*\\(`)
  if (coreCallRe.test(bodyText)) return true
  for (const boxedName of boxedFnNamesInFile) {
    if (boxedName === fnName) continue
    const callRe = new RegExp(`\\b${boxedName}\\s*(?:::<[^>]*>)?\\s*\\(`)
    if (callRe.test(bodyText)) return true
  }
  return false
}

function hasImmediateIgnoreComment(rawSource, stmtStart, fnOffset) {
  const region = rawSource.slice(stmtStart, fnOffset)
  const lines = region.split("\n")
  const kept = []
  let inBlockComment = false
  let attrDepth = 0

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue
    if (inBlockComment) {
      kept.push(line)
      if (trimmed.includes("/*")) {
        inBlockComment = false
      }
      continue
    }
    if (attrDepth > 0) {
      for (let k = line.length - 1; k >= 0; k -= 1) {
        if (line[k] === "]") attrDepth += 1
        else if (line[k] === "[") attrDepth -= 1
      }
      if (attrDepth <= 0) {
        attrDepth = 0
      }
      continue
    }
    if (trimmed.startsWith("//")) {
      kept.push(line)
      continue
    }
    if (trimmed.endsWith("*/")) {
      kept.push(line)
      if (
        !trimmed.startsWith("/*") ||
        trimmed.indexOf("/*") > trimmed.lastIndexOf("*/")
      ) {
        inBlockComment = true
      }
      continue
    }
    const withoutTrailingComment = trimmed.replace(/\/\/.*$/, "").trim()
    if (withoutTrailingComment.endsWith("]")) {
      let d = 0
      for (let k = withoutTrailingComment.length - 1; k >= 0; k -= 1) {
        if (withoutTrailingComment[k] === "]") d += 1
        else if (withoutTrailingComment[k] === "[") d -= 1
      }
      if (d === 0 && withoutTrailingComment.startsWith("#[")) {
        continue
      }
      if (d > 0) {
        attrDepth = d
        continue
      }
    }
    if (trimmed.startsWith("#[") && !trimmed.includes(";")) {
      continue
    }
    break
  }

  if (kept.length === 0) return false
  return IGNORE_COMMENT_RE.test(kept.reverse().join("\n"))
}

/**
 * Parse a middle-layer Rust source file and return eligible `pub async fn`
 * items (with their `#[boxed_async]` / `#[tauri::command]` metadata and
 * enclosing module / inherent impl info) plus any `#[boxed_async]`-above-
 * `#[tauri::command]` placement errors.
 */
export function parseMiddleLayerFile(rawSource, relPath) {
  const norm = relPath.replace(/\\/g, "/")
  const noComments = stripRustComments(rawSource)
  if (isWholeFileTestOnly(noComments)) {
    return { functions: [], placementErrors: [], isTestOnly: true }
  }
  const prodRaw = stripTestOnlyItems(noComments)
  const code = blankRustLiterals(prodRaw)
  const modInfo = moduleInfoFromRelPath(norm)

  // A public method on a restricted type cannot be called from another
  // crate. Match only unqualified impls in the defining inline module.
  const internalTypes = new Set()
  const exportedTypes = new Set()
  const typeKey = (mods, name) => [...mods, name].join("::")
  const functions = []
  const placementErrors = []
  const scopeStack = []
  let stmtStart = 0

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if (ch === "{") {
      const header = code.slice(stmtStart, i)
      const inDecl = isDeclScope(scopeStack)
      const sigStart = stripLeadingAttrs(header, 0)
      const attrText = header.slice(0, sigStart)
      const headerNoAttrs = header.slice(sigStart).trim()

      const openInfo = inDecl ? classifyScopeOpen(header) : { kind: "ignore" }

      if (inDecl && openInfo.kind === "type_body") {
        const decl = headerNoAttrs.match(
          /^(?:(pub(?:\s*\([^)]*\))?)\s+)?(?:struct|enum|union)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
        )
        if (decl) {
          const mods = scopeStack
            .filter((s) => s.kind === "mod")
            .map((s) => s.modName)
          const types = decl[1] === "pub" ? exportedTypes : internalTypes
          types.add(typeKey(mods, decl[2]))
        }
      }

      if (inDecl && openInfo.kind === "fn_body") {
        const sig = parseFnSignatureFromHeader(headerNoAttrs)
        const attrs = analyzeAttrBlock(attrText)
        const fnOffset = stmtStart + sigStart
        const hasIgnoreComment = hasImmediateIgnoreComment(
          rawSource,
          stmtStart,
          fnOffset
        )
        const line = lineNumberAt(code, fnOffset)

        if (attrs.badPlacement) {
          placementErrors.push({
            file: norm,
            line: lineNumberAt(code, stmtStart + attrs.boxedOffset),
            name: sig?.name ?? "unknown",
            message:
              "#[codeg_macros::boxed_async] must be placed below #[tauri::command] / #[cfg_attr(..., tauri::command)]",
          })
        }

        if (sig && sig.eligible) {
          const closeBrace = consumeBalanced(code, i, "{", "}")
          const bodyText = code.slice(i + 1, Math.max(i + 1, closeBrace - 1))
          const topScope = scopeStack[scopeStack.length - 1]
          const isInImpl = topScope?.kind === "inherent_impl"
          const kind = isInImpl
            ? sig.isSelfMethod
              ? "method"
              : "assoc_fn"
            : "fn"
          const ownerType = isInImpl ? topScope.ownerType : null
          const modChain = scopeStack
            .filter((s) => s.kind === "mod")
            .map((s) => s.modName)
          const key = `${kind}:${ownerType ?? ""}:${modChain.join("::")}:${sig.name}`

          functions.push({
            key,
            crate: modInfo.crate,
            crateIdent: modInfo.crateIdent,
            relPath: norm,
            modulePath: modInfo.modulePath,
            moduleName: modInfo.moduleName,
            ancestorMods: modInfo.ancestorMods,
            modChain,
            kind,
            ownerType,
            name: sig.name,
            line,
            hasBoxedAsync: attrs.hasBoxedAsync,
            hasTauriCommand: attrs.hasTauriCommand,
            hasIgnoreComment,
            isThinTauriWrapper: false,
            _localOwner: isInImpl && topScope.localName,
            _bodyText: bodyText,
          })
        }
      }

      scopeStack.push(openInfo)
      stmtStart = i + 1
    } else if (ch === "}") {
      if (scopeStack.length > 0) scopeStack.pop()
      stmtStart = i + 1
    } else if (ch === ";") {
      stmtStart = i + 1
    }
  }

  const visibleFunctions = functions.filter((fn) => {
    if (!fn._localOwner) return true
    const key = typeKey(fn.modChain, fn.ownerType)
    return !internalTypes.has(key) || exportedTypes.has(key)
  })
  const boxedFnNamesInFile = new Set(
    visibleFunctions.filter((f) => f.hasBoxedAsync).map((f) => f.name)
  )
  for (const fn of visibleFunctions) {
    delete fn._localOwner
    if (fn.hasTauriCommand && !fn.hasBoxedAsync) {
      fn.isThinTauriWrapper = isThinWrapperBody(
        fn._bodyText,
        fn.name,
        boxedFnNamesInFile
      )
    }
    delete fn._bodyText
  }

  return { functions: visibleFunctions, placementErrors, isTestOnly: false }
}

function unwrapInnerTypeName(typeExpr) {
  let cur = typeExpr.trim()
  while (cur.startsWith("&")) {
    cur = cur.replace(/^&\s*(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?/, "")
  }
  while (cur.includes("<") && cur.endsWith(">")) {
    const open = cur.indexOf("<")
    const outerRaw = cur.slice(0, open).trim()
    const outerIdent = outerRaw.split("::").pop()?.trim() ?? ""
    if (!WRAPPER_TYPES.has(outerIdent)) {
      cur = outerRaw
      break
    }
    cur = cur.slice(open + 1, -1).trim()
  }
  if (!cur || cur === "()") return null
  const last = cur.split("::").pop()?.trim() ?? ""
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(last) ? last : null
}

/**
 * Parse `pub struct AppState { ... }` from `src-tauri/src/app_state.rs` into
 * a `fieldName -> innerTypeName` map so method calls like
 * `state.delegation_broker.detach_child()` resolve to `DelegationBroker`.
 */
export function parseAppStateFieldTypes(rawSource) {
  const fields = new Map()
  const code = blankRustLiterals(stripRustComments(rawSource))
  const match = code.match(/\bpub\s+struct\s+AppState\s*\{/)
  if (!match) return fields
  const openBrace = match.index + match[0].length - 1
  const closeBrace = consumeBalanced(code, openBrace, "{", "}")
  const body = code.slice(openBrace + 1, closeBrace - 1)
  for (const rawEntry of splitTopLevelCommas(body)) {
    const entry = rawEntry.trim()
    if (!entry) continue
    const fieldMatch = entry.match(
      /^(?:pub(?:\s*\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/
    )
    if (!fieldMatch) continue
    const typeName = unwrapInnerTypeName(fieldMatch[2])
    if (typeName) {
      fields.set(fieldMatch[1], typeName)
    }
  }
  return fields
}

function parseInvokeHandlerCommands(rawSource) {
  const entries = []
  const code = blankRustLiterals(stripRustComments(rawSource))
  const re = /\bgenerate_handler\s*!\s*\[/g
  let match
  while ((match = re.exec(code)) !== null) {
    const openBracket = match.index + match[0].length - 1
    const closeBracket = consumeBalanced(code, openBracket, "[", "]")
    const body = code.slice(openBracket + 1, closeBracket - 1)
    for (const rawItem of splitTopLevelCommas(body)) {
      const item = rawItem.replace(/\s+/g, "").trim()
      if (!item) continue
      const segments = item.split("::").filter(Boolean)
      if (segments.length === 0) continue
      entries.push({
        fullPath: item,
        segments,
        name: segments[segments.length - 1],
      })
    }
  }
  return entries
}

function parseUseTree(text, prefix, out) {
  const trimmed = text.trim()
  if (!trimmed) return

  // Split by top-level `::` only when prefix ends cleanly, else handle `{...}`
  let braceAt = -1
  let braceDepth = 0
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "{") {
      if (braceDepth === 0) {
        braceAt = i
        break
      }
      braceDepth += 1
    } else if (trimmed[i] === "}") {
      braceDepth -= 1
    }
  }

  if (braceAt !== -1) {
    const closeBrace = consumeBalanced(trimmed, braceAt, "{", "}")
    const head = trimmed
      .slice(0, braceAt)
      .replace(/::\s*$/, "")
      .trim()
    const headSegs = head
      ? head
          .split("::")
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    const nextPrefix = [...prefix, ...headSegs]
    const inner = trimmed.slice(braceAt + 1, closeBrace - 1)
    for (const part of splitTopLevelCommas(inner)) {
      parseUseTree(part, nextPrefix, out)
    }
    return
  }

  const aliasMatch = trimmed.match(
    /^([\s\S]+?)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/
  )
  const pathPart = (aliasMatch ? aliasMatch[1] : trimmed).trim()
  const alias = aliasMatch ? aliasMatch[2] : null
  const segs = pathPart
    .split("::")
    .map((s) => s.trim())
    .filter(Boolean)
  const fullSegs = [...prefix, ...segs]
  if (fullSegs.length === 0) return

  const last = fullSegs[fullSegs.length - 1]
  if (last === "*") {
    out.wildcardPaths.push(fullSegs.slice(0, -1))
    return
  }
  if (last === "self") {
    const targetSegs = fullSegs.slice(0, -1)
    if (targetSegs.length === 0) return
    const orig = targetSegs[targetSegs.length - 1]
    const local = alias ?? orig
    if (alias && alias !== orig) {
      out.moduleAliases.set(alias, orig)
    }
    out.importedSymbols.push({ local, orig, segments: targetSegs })
    return
  }

  const local = alias ?? last
  if (alias && alias !== last) {
    out.moduleAliases.set(alias, last)
  }
  out.importedSymbols.push({ local, orig: last, segments: fullSegs })
}

function blankAttributes(code) {
  const chunks = []
  let i = 0
  let copyStart = 0
  while (i < code.length) {
    if (code[i] === "#" && code[i + 1] === "[") {
      if (i > copyStart) chunks.push(code.slice(copyStart, i))
      const end = consumeBalanced(code, i + 1, "[", "]")
      chunks.push(blankPreservingNewlines(code.slice(i, end)))
      i = end
      copyStart = end
      continue
    }
    if (code[i] === "#" && code[i + 1] === "!" && code[i + 2] === "[") {
      if (i > copyStart) chunks.push(code.slice(copyStart, i))
      const end = consumeBalanced(code, i + 2, "[", "]")
      chunks.push(blankPreservingNewlines(code.slice(i, end)))
      i = end
      copyStart = end
      continue
    }
    i += 1
  }
  if (copyStart < code.length) chunks.push(code.slice(copyStart))
  return chunks.join("")
}

function skipTurbofishBeforeParen(code, afterIdent) {
  let pos = afterIdent
  while (pos < code.length && /\s/.test(code[pos])) pos += 1
  if (code.startsWith("::<", pos)) {
    const closeAngle = findMatchingAngle(code, pos + 2)
    if (closeAngle === -1) return -1
    pos = closeAngle + 1
    while (pos < code.length && /\s/.test(code[pos])) pos += 1
  }
  return code[pos] === "(" ? pos : -1
}

function parseRootFile(rawSource, relPath, appStateFields) {
  const noComments = stripRustComments(rawSource)
  if (isWholeFileTestOnly(noComments)) return null
  const prodRaw = stripTestOnlyItems(noComments)
  const code = blankAttributes(blankRustLiterals(prodRaw))

  const useInfo = {
    importedSymbols: [],
    moduleAliases: new Map(),
    wildcardPaths: [],
  }
  const useRe = /(?:^|[\s;{}])(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([\s\S]*?);/g
  let useMatch
  while ((useMatch = useRe.exec(code)) !== null) {
    parseUseTree(useMatch[1], [], useInfo)
  }

  const importedByLocal = new Map()
  for (const sym of useInfo.importedSymbols) {
    const list = importedByLocal.get(sym.local) ?? []
    list.push(sym)
    importedByLocal.set(sym.local, list)
  }

  const methodCalls = new Set()
  const qualifiedCalls = []
  const bareCalls = new Set()
  const referencedIdents = new Set()
  const accessedAppStateFields = new Set()

  // Strip `use ...;` statements before call/ident scanning so imported names
  // are not counted as type references for unrelated method calls.
  const scanCode = code.replace(
    /(?:^|[\s;{}])(?:pub(?:\s*\([^)]*\))?\s+)?use\s+[\s\S]*?;/g,
    (m) => blankPreservingNewlines(m)
  )

  for (const m of scanCode.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    referencedIdents.add(m[1])
  }

  for (const m of scanCode.matchAll(
    /(?<!\.)\.\s*([A-Za-z_][A-Za-z0-9_]*)\b/g
  )) {
    const ident = m[1]
    if (appStateFields.has(ident)) {
      accessedAppStateFields.add(ident)
    }
    if (ident === "await") continue
    const paren = skipTurbofishBeforeParen(scanCode, m.index + m[0].length)
    if (paren !== -1) {
      methodCalls.add(ident)
    }
  }

  const qualRe =
    /(?<![A-Za-z0-9_:])([A-Za-z_][A-Za-z0-9_]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)+)/g
  let qm
  while ((qm = qualRe.exec(scanCode)) !== null) {
    const paren = skipTurbofishBeforeParen(scanCode, qm.index + qm[0].length)
    if (paren === -1) continue
    const segments = qm[1].split("::").map((s) => s.trim())
    const name = segments[segments.length - 1]
    if (NON_CALL_KEYWORDS.has(name)) continue
    qualifiedCalls.push({
      segments,
      qual: segments[segments.length - 2],
      name,
      fullPath: segments.join("::"),
    })
  }

  const bareRe = /(?<![.\w:])([A-Za-z_][A-Za-z0-9_]*)/g
  let bm
  while ((bm = bareRe.exec(scanCode)) !== null) {
    const ident = bm[1]
    if (NON_CALL_KEYWORDS.has(ident)) continue
    const paren = skipTurbofishBeforeParen(scanCode, bm.index + bm[0].length)
    if (paren === -1) continue
    const before = scanCode.slice(Math.max(0, bm.index - 24), bm.index)
    const prevWordMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/)
    if (prevWordMatch && DECL_PREFIX_KEYWORDS.has(prevWordMatch[1])) continue
    // Also skip `::ident` handled by qualifiedCalls (negative lookbehind covers `:`).
    if (importedByLocal.has(ident) || useInfo.wildcardPaths.length > 0) {
      bareCalls.add(ident)
    }
  }

  return {
    relPath: relPath.replace(/\\/g, "/"),
    importedByLocal,
    moduleAliases: useInfo.moduleAliases,
    wildcardPaths: useInfo.wildcardPaths,
    methodCalls,
    qualifiedCalls,
    bareCalls,
    referencedIdents,
    accessedAppStateFields,
  }
}

function walkRsFiles(rootDir, relDir, out = []) {
  const full = path.join(rootDir, relDir)
  if (!fs.existsSync(full)) return out
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "target") continue
      walkRsFiles(rootDir, childRel, out)
    } else if (entry.name.endsWith(".rs")) {
      out.push(childRel)
    }
  }
  return out
}

export function buildRootCallIndex(rootDir, readFile, relFiles = null) {
  const files = relFiles ?? walkRsFiles(rootDir, "src-tauri/src")
  const excluded = collectTestOnlyModuleFiles(files, readFile)

  const appStateRaw = readFile("src-tauri/src/app_state.rs")
  const appStateFields = appStateRaw
    ? parseAppStateFieldTypes(appStateRaw)
    : new Map()

  const invokeRaw = readFile("src-tauri/src/invoke_handler.rs")
  const invokeCommands = invokeRaw ? parseInvokeHandlerCommands(invokeRaw) : []

  const parsedFiles = []
  for (const rel of files) {
    const norm = rel.replace(/\\/g, "/")
    if (excluded.has(norm)) continue
    const raw = readFile(norm)
    if (raw === null) continue
    const parsed = parseRootFile(raw, norm, appStateFields)
    if (parsed) parsedFiles.push(parsed)
  }

  return {
    appStateFields,
    invokeCommands,
    files: parsedFiles,
    readFile,
    reexportCache: new Map(),
  }
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isSuffixPath(relSegs, targetPath) {
  if (relSegs.length === 0 || relSegs.length > targetPath.length) return false
  const offset = targetPath.length - relSegs.length
  for (let i = 0; i < relSegs.length; i += 1) {
    if (targetPath[offset + i] !== relSegs[i]) return false
  }
  return true
}

function stripLeadingPathPrefixes(segs, crateIdent) {
  let start = 0
  while (start < segs.length) {
    const s = segs[start]
    if (
      s === "crate" ||
      s === "self" ||
      s === "super" ||
      s === "codeg_lib" ||
      s === crateIdent
    ) {
      start += 1
    } else {
      break
    }
  }
  return segs.slice(start)
}

function candidateFullModPath(candidate) {
  return [...(candidate.modulePath ?? []), ...(candidate.modChain ?? [])]
}

function moduleReexportsSymbol(
  index,
  crate,
  modSegs,
  fnName,
  targetSubPath,
  visited = new Set()
) {
  const visitKey = `${crate}:${modSegs.join("::")}`
  if (visited.has(visitKey)) return false
  visited.add(visitKey)

  const remaining = targetSubPath.slice(modSegs.length)
  if (remaining.length === 0) return true

  const crateIdent = crate.replace(/-/g, "_")
  const baseDir = path.posix.join("src-tauri/crates", crate, "src", ...modSegs)
  const candidates =
    modSegs.length === 0
      ? [`${baseDir}/lib.rs`]
      : [`${baseDir}/mod.rs`, `${baseDir}.rs`]

  for (const rel of candidates) {
    let cached = index.reexportCache.get(rel)
    if (!cached) {
      const raw = index.readFile(rel)
      if (raw === null) continue
      const code = blankRustLiterals(stripTestOnlyItems(stripRustComments(raw)))
      const useInfo = {
        importedSymbols: [],
        moduleAliases: new Map(),
        wildcardPaths: [],
      }
      const pubUseRe = /(?:^|[\s;{}])pub(?:\s*\([^)]*\))?\s+use\s+([\s\S]*?);/g
      let m
      while ((m = pubUseRe.exec(code)) !== null) {
        parseUseTree(m[1], [], useInfo)
      }
      cached = {
        importedSymbols: useInfo.importedSymbols,
        wildcardPaths: useInfo.wildcardPaths,
      }
      index.reexportCache.set(rel, cached)
    }

    const nextMod = remaining[0]
    for (const sym of cached.importedSymbols) {
      if (sym.local !== fnName) continue
      const pubSegs = sym.segments.slice(0, -1).filter(Boolean)
      if (pubSegs.length === 0) continue
      if (pubSegs[0].startsWith("codeg_") && pubSegs[0] !== crateIdent) {
        continue
      }
      const pubRel = stripLeadingPathPrefixes(pubSegs, crateIdent)
      if (
        arraysEqual(pubRel, remaining) ||
        arraysEqual(pubRel, targetSubPath)
      ) {
        return true
      }
      if (
        remaining.length > 1 &&
        (arraysEqual(pubRel, [nextMod]) ||
          arraysEqual(pubRel, [...modSegs, nextMod])) &&
        moduleReexportsSymbol(
          index,
          crate,
          [...modSegs, nextMod],
          fnName,
          targetSubPath,
          visited
        )
      ) {
        return true
      }
    }

    for (const wildSegs of cached.wildcardPaths) {
      const segs = wildSegs.filter(Boolean)
      if (segs.length === 0) continue
      if (segs[0].startsWith("codeg_") && segs[0] !== crateIdent) continue
      const wildRel = stripLeadingPathPrefixes(segs, crateIdent)
      if (
        arraysEqual(wildRel, remaining) ||
        arraysEqual(wildRel, targetSubPath)
      ) {
        return true
      }
      if (
        remaining.length > 1 &&
        (arraysEqual(wildRel, [nextMod]) ||
          arraysEqual(wildRel, [...modSegs, nextMod])) &&
        moduleReexportsSymbol(
          index,
          crate,
          [...modSegs, nextMod],
          fnName,
          targetSubPath,
          visited
        )
      ) {
        return true
      }
    }
  }
  return false
}

function rootLibReexportsCandidate(index, candidate) {
  const cacheKey = "root:src-tauri/src/lib.rs"
  let cached = index.reexportCache.get(cacheKey)
  if (!cached) {
    const raw = index.readFile("src-tauri/src/lib.rs")
    const useInfo = {
      importedSymbols: [],
      moduleAliases: new Map(),
      wildcardPaths: [],
    }
    if (raw !== null) {
      const code = blankRustLiterals(stripTestOnlyItems(stripRustComments(raw)))
      const pubUseRe = /(?:^|[\s;{}])pub(?:\s*\([^)]*\))?\s+use\s+([\s\S]*?);/g
      let m
      while ((m = pubUseRe.exec(code)) !== null) {
        parseUseTree(m[1], [], useInfo)
      }
    }
    cached = {
      importedSymbols: useInfo.importedSymbols,
      wildcardPaths: useInfo.wildcardPaths,
    }
    index.reexportCache.set(cacheKey, cached)
  }

  for (const sym of cached.importedSymbols) {
    if (
      sym.local === candidate.name &&
      pathMatchesCandidate(index, candidate, sym.segments, true, false)
    ) {
      return true
    }
  }
  return cached.wildcardPaths.some((segs) =>
    pathMatchesCandidate(index, candidate, segs, false, false)
  )
}

function pathMatchesCandidate(
  index,
  candidate,
  segments,
  isExactSymbol,
  allowRootLib = true
) {
  const segs = (isExactSymbol ? segments.slice(0, -1) : segments).filter(
    Boolean
  )
  if (segs.length === 0 || segs.includes("web") || segs.includes("handlers")) {
    return false
  }
  if (
    segs[0].startsWith("codeg_") &&
    segs[0] !== candidate.crateIdent &&
    segs[0] !== "codeg_lib"
  ) {
    return false
  }

  const relSegs = stripLeadingPathPrefixes(segs, candidate.crateIdent)
  const fullModPath = candidateFullModPath(candidate)
  const targetMod = segs[segs.length - 1]

  // Case 1: direct crate-root import `codeg_core::foo`
  if (relSegs.length === 0 && targetMod === candidate.crateIdent) {
    if (fullModPath.length === 0) return true
    return moduleReexportsSymbol(
      index,
      candidate.crate,
      [],
      candidate.name,
      fullModPath
    )
  }

  // Case 2: root crate `lib.rs` re-export `crate::foo` / `codeg_lib::foo`
  if (
    relSegs.length === 0 &&
    (targetMod === "crate" || targetMod === "codeg_lib")
  ) {
    return allowRootLib ? rootLibReexportsCandidate(index, candidate) : false
  }

  // Case 3: direct defining module match
  if (
    fullModPath.length > 0 &&
    targetMod === fullModPath[fullModPath.length - 1] &&
    isSuffixPath(relSegs, fullModPath)
  ) {
    return true
  }

  // Case 4: verified ancestor module re-export
  for (let i = 0; i < fullModPath.length - 1; i += 1) {
    if (targetMod === fullModPath[i]) {
      const ancPath = fullModPath.slice(0, i + 1)
      if (
        isSuffixPath(relSegs, ancPath) &&
        moduleReexportsSymbol(
          index,
          candidate.crate,
          ancPath,
          candidate.name,
          fullModPath
        )
      ) {
        return true
      }
    }
  }

  return false
}

function expandQualifiedSegments(file, segments) {
  const first = segments[0]
  const entries = file.importedByLocal.get(first)
  if (!entries || entries.length === 0) return [segments]
  const rest = segments.slice(1)
  return entries.map((e) => [...e.segments, ...rest])
}

/**
 * Determine whether a candidate middle-layer function/method is directly
 * awaited / called from `src-tauri/src/` (or registered as a non-thin
 * `#[tauri::command]` in `invoke_handler.rs`). Returns an array of concise
 * root call-site descriptions (empty if not matched).
 */
export function findRootCallSites(candidate, index) {
  const hits = []

  if (candidate.hasTauriCommand && !candidate.isThinTauriWrapper) {
    for (const cmd of index.invokeCommands) {
      if (cmd.name !== candidate.name) continue
      if (
        cmd.segments.length === 1 ||
        pathMatchesCandidate(index, candidate, cmd.segments, true)
      ) {
        hits.push(`src-tauri/src/invoke_handler.rs (${cmd.fullPath})`)
      }
    }
  }

  for (const file of index.files) {
    if (candidate.kind === "fn") {
      for (const q of file.qualifiedCalls) {
        if (q.name !== candidate.name) continue
        const expanded = expandQualifiedSegments(file, q.segments)
        if (
          expanded.some((segs) =>
            pathMatchesCandidate(index, candidate, segs, true)
          )
        ) {
          hits.push(`${file.relPath} (${q.fullPath})`)
          break
        }
      }

      if (file.bareCalls.size > 0) {
        for (const [local, entries] of file.importedByLocal.entries()) {
          if (!file.bareCalls.has(local)) continue
          const matchedSym = entries.find(
            (e) =>
              e.orig === candidate.name &&
              pathMatchesCandidate(index, candidate, e.segments, true)
          )
          if (matchedSym) {
            hits.push(`${file.relPath} (${matchedSym.segments.join("::")})`)
            break
          }
        }
        if (
          file.bareCalls.has(candidate.name) &&
          file.wildcardPaths.some((segs) =>
            pathMatchesCandidate(index, candidate, segs, false)
          )
        ) {
          hits.push(`${file.relPath} (${candidate.name})`)
        }
      }
    } else if (candidate.kind === "assoc_fn") {
      for (const q of file.qualifiedCalls) {
        if (q.name !== candidate.name) continue
        const matchesOwner =
          q.qual === candidate.ownerType ||
          file.importedByLocal
            .get(q.qual)
            ?.some((e) => e.orig === candidate.ownerType)
        if (matchesOwner) {
          hits.push(`${file.relPath} (${q.fullPath})`)
          break
        }
      }
    } else if (candidate.kind === "method") {
      if (!file.methodCalls.has(candidate.name)) continue
      const refsType = file.referencedIdents.has(candidate.ownerType)
      let refsField = false
      if (!refsType) {
        for (const fName of file.accessedAppStateFields) {
          if (index.appStateFields.get(fName) === candidate.ownerType) {
            refsField = true
            break
          }
        }
      }
      if (refsType || refsField) {
        hits.push(`${file.relPath} (.${candidate.name})`)
      }
    }
  }

  return Array.from(new Set(hits))
}

function isMiddleCrateRs(relPath) {
  const norm = relPath.replace(/\\/g, "/")
  if (!norm.endsWith(".rs")) return false
  return MIDDLE_CRATES.some((c) =>
    norm.startsWith(`src-tauri/crates/${c}/src/`)
  )
}

function parseGitNameStatus(output) {
  const entries = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.split("\t")
    const status = cols[0]
    if (status.startsWith("R") || status.startsWith("C")) {
      entries.push({ status: status[0], oldPath: cols[1], newPath: cols[2] })
    } else {
      entries.push({ status: status[0], oldPath: cols[1], newPath: cols[1] })
    }
  }
  return entries
}

function defaultGit(rootDir, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function memoizeReader(readFile) {
  const cache = new Map()
  return (rel) => {
    const key = rel.replace(/\\/g, "/")
    if (cache.has(key)) return cache.get(key)
    const value = readFile(key)
    cache.set(key, value)
    return value
  }
}

function readGitBlob(rootDir, ref, relPath, gitExec) {
  try {
    return gitExec(rootDir, ["show", `${ref}:${relPath}`])
  } catch {
    return null
  }
}

function readDiskFile(rootDir, relPath) {
  const full = path.join(rootDir, relPath)
  if (!fs.existsSync(full)) return null
  return fs.readFileSync(full, "utf8")
}

function readRefOrDisk(rootDir, ref, relPath, gitExec) {
  return ref
    ? readGitBlob(rootDir, ref, relPath, gitExec)
    : readDiskFile(rootDir, relPath)
}

function listRefRsFiles(rootDir, ref, prefix, gitExec) {
  if (!ref) return walkRsFiles(rootDir, prefix)
  try {
    const out = gitExec(rootDir, [
      "ls-tree",
      "-r",
      "--name-only",
      ref,
      "--",
      prefix,
    ])
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.endsWith(".rs"))
  } catch {
    return []
  }
}

function collectGlobalPlacementErrors(rootDir, headRef, gitExec, readFn) {
  const errors = []
  for (const crate of MIDDLE_CRATES) {
    const prefix = `src-tauri/crates/${crate}/src`
    const files = listRefRsFiles(rootDir, headRef, prefix, gitExec)
    const excluded = collectTestOnlyModuleFiles(files, readFn)
    for (const rel of files) {
      if (excluded.has(rel)) continue
      const raw = readFn(rel)
      if (!raw || !raw.includes("boxed_async")) continue
      const parsed = parseMiddleLayerFile(raw, rel)
      errors.push(...parsed.placementErrors)
    }
  }
  return errors
}

/**
 * Run the full `boxed_async` check for a repository.
 */
export function runBoxedAsyncCheck({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  headRef = null,
  noDiff = false,
  gitExec = defaultGit,
} = {}) {
  const readHeadFn = memoizeReader((rel) =>
    readRefOrDisk(rootDir, headRef, rel, gitExec)
  )
  const placementErrors = collectGlobalPlacementErrors(
    rootDir,
    headRef,
    gitExec,
    readHeadFn
  )
  const missingBoxed = []

  if (noDiff || !baseRef) {
    return {
      ok: placementErrors.length === 0,
      placementErrors,
      missingBoxed,
      checkedFiles: 0,
      candidatesEvaluated: 0,
      skippedDiff: true,
    }
  }

  const mergeBase = gitExec(rootDir, [
    "merge-base",
    baseRef,
    headRef ?? "HEAD",
  ]).trim()

  const diffArgs = headRef
    ? [
        "diff",
        "--name-status",
        "-M",
        mergeBase,
        headRef,
        "--",
        "src-tauri/crates/",
      ]
    : ["diff", "--name-status", "-M", mergeBase, "--", "src-tauri/crates/"]
  const changed = parseGitNameStatus(gitExec(rootDir, diffArgs)).filter(
    (e) => e.status !== "D" && isMiddleCrateRs(e.newPath)
  )

  if (!headRef) {
    const untracked = gitExec(rootDir, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      "src-tauri/crates/",
    ])
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => isMiddleCrateRs(l))
    const seen = new Set(changed.map((e) => e.newPath))
    for (const rel of untracked) {
      if (!seen.has(rel)) {
        changed.push({ status: "A", oldPath: rel, newPath: rel })
      }
    }
  }

  const headTestExcludedByCrate = new Map()
  for (const crate of MIDDLE_CRATES) {
    const prefix = `src-tauri/crates/${crate}/src`
    if (changed.some((e) => e.newPath.startsWith(`${prefix}/`))) {
      const files = listRefRsFiles(rootDir, headRef, prefix, gitExec)
      headTestExcludedByCrate.set(
        crate,
        collectTestOnlyModuleFiles(files, readHeadFn)
      )
    }
  }

  const candidates = []
  for (const entry of changed) {
    const crateMatch = entry.newPath.match(/^src-tauri\/crates\/([^/]+)\/src\//)
    const crate = crateMatch?.[1] ?? ""
    if (headTestExcludedByCrate.get(crate)?.has(entry.newPath)) {
      continue
    }
    const afterRaw = readHeadFn(entry.newPath)
    if (afterRaw === null) continue
    const afterParsed = parseMiddleLayerFile(afterRaw, entry.newPath)
    if (afterParsed.isTestOnly) continue

    const beforeRaw =
      entry.status === "A"
        ? null
        : readGitBlob(rootDir, mergeBase, entry.oldPath, gitExec)
    const beforeMap = new Map()
    if (beforeRaw !== null) {
      const beforeParsed = parseMiddleLayerFile(beforeRaw, entry.oldPath)
      for (const fn of beforeParsed.functions) {
        beforeMap.set(fn.key, fn)
      }
    }

    for (const fn of afterParsed.functions) {
      if (fn.hasBoxedAsync || fn.hasIgnoreComment || fn.isThinTauriWrapper) {
        continue
      }
      const prev = beforeMap.get(fn.key)
      // Flag newly added unboxed eligible fns OR existing fns that lost #[boxed_async]
      if (!prev || prev.hasBoxedAsync) {
        candidates.push(fn)
      }
    }
  }

  if (candidates.length > 0) {
    const rootFiles = listRefRsFiles(rootDir, headRef, "src-tauri/src", gitExec)
    const index = buildRootCallIndex(rootDir, readHeadFn, rootFiles)
    for (const candidate of candidates) {
      const callSites = findRootCallSites(candidate, index)
      if (callSites.length > 0) {
        missingBoxed.push({
          file: candidate.relPath,
          line: candidate.line,
          name: candidate.name,
          kind: candidate.kind,
          ownerType: candidate.ownerType,
          callSites,
        })
      }
    }
  }

  return {
    ok: placementErrors.length === 0 && missingBoxed.length === 0,
    placementErrors,
    missingBoxed,
    checkedFiles: changed.length,
    candidatesEvaluated: candidates.length,
    skippedDiff: false,
  }
}

function parseCliArgs(argv) {
  const opts = {
    rootDir: DEFAULT_ROOT,
    baseRef: null,
    headRef: null,
    noDiff: false,
    warnOnly: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--base" && argv[i + 1]) {
      opts.baseRef = argv[++i]
    } else if (arg === "--head" && argv[i + 1]) {
      opts.headRef = argv[++i]
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.rootDir = path.resolve(argv[++i])
    } else if (arg === "--no-diff") {
      opts.noDiff = true
    } else if (arg === "--warn-only") {
      opts.warnOnly = true
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/verify-boxed-async.mjs [--base <ref>] [--head <ref>] [--dir <path>] [--no-diff] [--warn-only]"
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return opts
}

function hasGitRef(rootDir, ref) {
  try {
    defaultGit(rootDir, ["rev-parse", "--verify", "--quiet", ref])
    return true
  } catch {
    return false
  }
}

function emitAnnotation(kind, file, line, message) {
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(`::${kind} file=${file},line=${line}::${message}`)
  } else {
    console.error(`${kind.toUpperCase()}: ${file}:${line}: ${message}`)
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2))
  let baseRef = opts.baseRef
  if (!opts.noDiff && !baseRef) {
    if (hasGitRef(opts.rootDir, "origin/fork/personal")) {
      baseRef = "origin/fork/personal"
    } else {
      console.log(
        "INFO: origin/fork/personal not found; running global #[boxed_async] placement check only."
      )
    }
  }

  const result = runBoxedAsyncCheck({
    rootDir: opts.rootDir,
    baseRef,
    headRef: opts.headRef,
    noDiff: opts.noDiff || !baseRef,
  })

  for (const err of result.placementErrors) {
    emitAnnotation("error", err.file, err.line, err.message)
  }

  const kind = opts.warnOnly ? "warning" : "error"
  for (const item of result.missingBoxed) {
    const label = item.ownerType ? `${item.ownerType}::${item.name}` : item.name
    const sites = item.callSites.slice(0, 3).join(", ")
    const message =
      `Middle-layer async ${item.kind} \`${label}\` is called/awaited from root crate (${sites}) without #[codeg_macros::boxed_async]. ` +
      "Add #[codeg_macros::boxed_async] immediately above `fn` (or #[codeg_macros::boxed_async(?Send)] for !Send futures, or `// boxed_async: ignore <reason>` for intentional hot-loop/tiny exceptions)."
    emitAnnotation(kind, item.file, item.line, message)
  }

  if (result.placementErrors.length > 0) {
    process.exit(1)
  }
  if (result.missingBoxed.length > 0 && !opts.warnOnly) {
    process.exit(1)
  }

  if (result.missingBoxed.length > 0 && opts.warnOnly) {
    console.log(
      `WARN: ${result.missingBoxed.length} missing #[boxed_async] finding(s) reported (--warn-only).`
    )
    process.exit(0)
  }

  const mode = result.skippedDiff
    ? "global placement only"
    : `${result.checkedFiles} changed file(s), ${result.candidatesEvaluated} candidate(s)`
  console.log(`OK: boxed_async boundaries verified (${mode})`)
}
