import type { AdaptedContentPart } from "./ai-elements-adapter"

const PROPOSED_PLAN_OPEN = "<proposed_plan>"
const PROPOSED_PLAN_CLOSE = "</proposed_plan>"
const MEMORY_CITATION_OPEN = "<oai-mem-citation>"
const MEMORY_CITATION_CLOSE = "</oai-mem-citation>"
const MEMORY_CITATION_STREAM_PREFIX = "<oai-"
const MEMORY_CITATION_CHILD_OPENERS = [
  "<citation_entries>",
  "<rollout_ids>",
] as const

/** A `[start, end)` slice of an assistant text block. */
type TextRange = readonly [number, number]

type MarkdownContainer =
  | { kind: "blockquote" }
  | { kind: "list"; indent: number }

interface LineCursor {
  line: string
  idx: number
  col: number
  tabRem: number
}

function peekChar(cursor: LineCursor): string | null {
  if (cursor.tabRem > 0) return " "
  return cursor.idx < cursor.line.length ? cursor.line[cursor.idx] : null
}

function peekIsSpace(cursor: LineCursor): boolean {
  const ch = peekChar(cursor)
  return ch === " " || ch === "\t"
}

function isCursorBlank(cursor: LineCursor): boolean {
  for (let i = cursor.idx; i < cursor.line.length; i += 1) {
    const ch = cursor.line[i]
    if (ch !== " " && ch !== "\t") return false
  }
  return true
}

function consumeSpaces(cursor: LineCursor, max: number): number {
  let consumed = 0
  while (consumed < max) {
    if (cursor.tabRem > 0) {
      const take = Math.min(cursor.tabRem, max - consumed)
      cursor.tabRem -= take
      cursor.col += take
      consumed += take
    } else if (cursor.idx < cursor.line.length) {
      const ch = cursor.line[cursor.idx]
      if (ch === " ") {
        cursor.idx += 1
        cursor.col += 1
        consumed += 1
      } else if (ch === "\t") {
        const width = 4 - (cursor.col % 4)
        const take = Math.min(width, max - consumed)
        cursor.idx += 1
        cursor.col += take
        cursor.tabRem = width - take
        consumed += take
      } else {
        break
      }
    } else {
      break
    }
  }
  return consumed
}

function cloneCursor(cursor: LineCursor): LineCursor {
  return { ...cursor }
}

function consumeBlockquote(cursor: LineCursor): boolean {
  const saved = cloneCursor(cursor)
  consumeSpaces(cursor, 3)
  if (peekChar(cursor) !== ">") {
    Object.assign(cursor, saved)
    return false
  }
  cursor.idx += 1
  cursor.col += 1
  consumeSpaces(cursor, 1)
  return true
}

function consumeListIndent(cursor: LineCursor, needed: number): boolean {
  if (isCursorBlank(cursor)) return true
  const saved = cloneCursor(cursor)
  if (consumeSpaces(cursor, needed) === needed) return true
  Object.assign(cursor, saved)
  return false
}

function parseListMarker(
  cursor: LineCursor,
  inParagraph: boolean
): number | null {
  const saved = cloneCursor(cursor)
  const indent = consumeSpaces(cursor, 3)
  if (peekIsSpace(cursor)) {
    Object.assign(cursor, saved)
    return null
  }
  const ch = peekChar(cursor)
  let markerWidth = 0
  if (ch === "-" || ch === "*" || ch === "+") {
    cursor.idx += 1
    cursor.col += 1
    markerWidth = 1
  } else if (ch !== null && ch >= "0" && ch <= "9") {
    let pos = cursor.idx
    while (
      pos < cursor.line.length &&
      cursor.line[pos] >= "0" &&
      cursor.line[pos] <= "9"
    ) {
      pos += 1
    }
    const digits = pos - cursor.idx
    const delim = pos < cursor.line.length ? cursor.line[pos] : null
    if (digits > 9 || (delim !== "." && delim !== ")")) {
      Object.assign(cursor, saved)
      return null
    }
    if (
      inParagraph &&
      cursor.line.slice(cursor.idx, pos).replace(/^0+/, "") !== "1"
    ) {
      Object.assign(cursor, saved)
      return null
    }
    markerWidth = digits + 1
    cursor.idx += markerWidth
    cursor.col += markerWidth
  } else {
    Object.assign(cursor, saved)
    return null
  }

  const afterMarker = cloneCursor(cursor)
  if (isCursorBlank(cursor)) {
    if (inParagraph) {
      Object.assign(cursor, saved)
      return null
    }
    return indent + markerWidth + 1
  }
  const afterSpaces = consumeSpaces(cursor, Number.POSITIVE_INFINITY)
  if (afterSpaces === 0) {
    Object.assign(cursor, saved)
    return null
  }
  if (afterSpaces <= 4) {
    return indent + markerWidth + afterSpaces
  }
  Object.assign(cursor, afterMarker)
  consumeSpaces(cursor, 1)
  return indent + markerWidth + 1
}

function hasFourSpaceIndent(cursor: LineCursor): boolean {
  const probe = cloneCursor(cursor)
  return consumeSpaces(probe, 4) === 4
}

function isAtxHeading(cursor: LineCursor): boolean {
  const probe = cloneCursor(cursor)
  consumeSpaces(probe, 3)
  const start = probe.idx
  let pos = start
  while (pos < probe.line.length && probe.line[pos] === "#") {
    pos += 1
  }
  const hashes = pos - start
  return (
    hashes >= 1 &&
    hashes <= 6 &&
    (pos === probe.line.length ||
      probe.line[pos] === " " ||
      probe.line[pos] === "\t")
  )
}

function isThematicBreak(cursor: LineCursor): boolean {
  const probe = cloneCursor(cursor)
  consumeSpaces(probe, 3)
  if (peekIsSpace(probe)) return false
  const marker = peekChar(probe)
  if (marker !== "-" && marker !== "_" && marker !== "*") return false
  let count = 0
  for (let i = probe.idx; i < probe.line.length; i += 1) {
    const ch = probe.line[i]
    if (ch === marker) {
      count += 1
    } else if (ch !== " " && ch !== "\t") {
      return false
    }
  }
  return count >= 3
}

function isSetextUnderline(cursor: LineCursor): boolean {
  const probe = cloneCursor(cursor)
  consumeSpaces(probe, 3)
  if (peekIsSpace(probe)) return false
  const marker = peekChar(probe)
  if (marker !== "=" && marker !== "-") return false
  let pos = probe.idx
  while (pos < probe.line.length && probe.line[pos] === marker) {
    pos += 1
  }
  for (let i = pos; i < probe.line.length; i += 1) {
    const ch = probe.line[i]
    if (ch !== " " && ch !== "\t") return false
  }
  return true
}

function isLazyContinuation(cursor: LineCursor): boolean {
  if (
    isCursorBlank(cursor) ||
    isThematicBreak(cursor) ||
    isAtxHeading(cursor) ||
    isSetextUnderline(cursor)
  ) {
    return false
  }
  let probe = cloneCursor(cursor)
  if (consumeBlockquote(probe)) return false
  probe = cloneCursor(cursor)
  if (parseListMarker(probe, true) !== null) return false
  probe = cloneCursor(cursor)
  const marker = parseFenceMarker(probe)
  return marker === null || (marker.char === "`" && marker.rest.includes("`"))
}

function parseFenceMarker(
  cursor: LineCursor
): { char: string; length: number; rest: string } | null {
  const saved = cloneCursor(cursor)
  consumeSpaces(cursor, 3)
  if (peekIsSpace(cursor)) {
    Object.assign(cursor, saved)
    return null
  }
  const ch = peekChar(cursor)
  if (ch !== "`" && ch !== "~") {
    Object.assign(cursor, saved)
    return null
  }
  const runStart = cursor.idx
  while (cursor.idx < cursor.line.length && cursor.line[cursor.idx] === ch) {
    cursor.idx += 1
    cursor.col += 1
  }
  const length = cursor.idx - runStart
  if (length < 3) {
    Object.assign(cursor, saved)
    return null
  }
  return { char: ch, length, rest: cursor.line.slice(cursor.idx) }
}

/**
 * The spans of `text` that markdown renders as literal code: fenced blocks
 * (including fences nested inside blockquotes and list items), indented code
 * blocks, and inline code spans matched across lines within the same block.
 *
 * `<proposed_plan>` is matched as a bare substring, so an assistant that merely
 * *writes about* the tag hits the same detector codex's real plans do — and any
 * agent can do that, not just codex. It happens for real: an unclosed mention
 * inside a code span (``…助手的 `<proposed_plan>` 记录…``) used to swallow the
 * whole rest of the message into a plan card. Anything the reader will see as
 * literal code is quoting the tag, never emitting it, so it is skipped here.
 *
 * Inline spans are matched within a single Markdown block only. A stray
 * unbalanced backtick then stops at the block boundary instead of marking the
 * rest of the document as quoted.
 */
function markdownCodeSpans(text: string): TextRange[] {
  const spans: TextRange[] = []
  const inlineBlock: TextRange[] = []
  const containers: MarkdownContainer[] = []
  let fence: {
    char: string
    length: number
    start: number
    depth: number
  } | null = null
  let inParagraph = false
  let lineStart = 0
  let prevLineEnd = 0

  for (;;) {
    const newline = text.indexOf("\n", lineStart)
    const lineEnd = newline === -1 ? text.length : newline
    // A CRLF line keeps its `\r` in the slice, and `.` matches every character
    // EXCEPT a line terminator — leaving it in makes every fence unrecognisable
    // on Windows-style text, which would quietly disable the guard below.
    const contentEnd =
      lineEnd > lineStart && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd
    const cursor: LineCursor = {
      line: text.slice(lineStart, contentEnd),
      idx: 0,
      col: 0,
      tabRem: 0,
    }

    let matched = 0
    while (matched < containers.length) {
      const container = containers[matched]
      const ok =
        container.kind === "blockquote"
          ? consumeBlockquote(cursor)
          : consumeListIndent(cursor, container.indent)
      if (!ok) break
      matched += 1
    }

    let handledLazy = false
    if (fence && matched < fence.depth) {
      spans.push([fence.start, prevLineEnd])
      fence = null
    }
    if (!fence && matched < containers.length) {
      if (inParagraph && isLazyContinuation(cursor)) {
        inlineBlock.push([lineStart + cursor.idx, contentEnd])
        handledLazy = true
      } else {
        flushInlineBlock(text, inlineBlock, spans)
        containers.length = matched
        inParagraph = false
      }
    }

    if (handledLazy) {
      // Continues the active paragraph without closing its containers.
    } else if (fence) {
      // A closing fence repeats the opener's character at least as many times,
      // with nothing but whitespace after it.
      const marker = parseFenceMarker(cursor)
      if (
        marker &&
        marker.char === fence.char &&
        marker.length >= fence.length &&
        marker.rest.trim().length === 0
      ) {
        spans.push([fence.start, lineEnd])
        fence = null
        inParagraph = false
      }
    } else if (isCursorBlank(cursor)) {
      flushInlineBlock(text, inlineBlock, spans)
      inParagraph = false
    } else {
      for (;;) {
        if (!inParagraph && hasFourSpaceIndent(cursor)) break
        if (
          isThematicBreak(cursor) ||
          (inParagraph && isSetextUnderline(cursor))
        ) {
          break
        }
        if (consumeBlockquote(cursor)) {
          flushInlineBlock(text, inlineBlock, spans)
          containers.push({ kind: "blockquote" })
          inParagraph = false
        } else {
          const needed = parseListMarker(cursor, inParagraph)
          if (needed === null) break
          flushInlineBlock(text, inlineBlock, spans)
          containers.push({ kind: "list", indent: needed })
          inParagraph = false
        }
      }
      const beforeFence = cloneCursor(cursor)
      if (isCursorBlank(cursor)) {
        flushInlineBlock(text, inlineBlock, spans)
        inParagraph = false
      } else if (!inParagraph && hasFourSpaceIndent(cursor)) {
        flushInlineBlock(text, inlineBlock, spans)
        spans.push([lineStart, lineEnd])
        inParagraph = false
      } else {
        const marker = parseFenceMarker(cursor)
        if (marker && (marker.char === "~" || !marker.rest.includes("`"))) {
          flushInlineBlock(text, inlineBlock, spans)
          fence = {
            char: marker.char,
            length: marker.length,
            start: lineStart,
            depth: containers.length,
          }
          inParagraph = false
        } else {
          Object.assign(cursor, beforeFence)
          const slice: TextRange = [lineStart + cursor.idx, contentEnd]
          if (isAtxHeading(cursor)) {
            flushInlineBlock(text, inlineBlock, spans)
            inlineBlock.push(slice)
            flushInlineBlock(text, inlineBlock, spans)
            inParagraph = false
          } else if (
            isThematicBreak(cursor) ||
            (inParagraph && isSetextUnderline(cursor))
          ) {
            flushInlineBlock(text, inlineBlock, spans)
            inParagraph = false
          } else {
            inlineBlock.push(slice)
            inParagraph = true
          }
        }
      }
    }

    if (newline === -1) break
    prevLineEnd = lineEnd
    lineStart = newline + 1
  }

  flushInlineBlock(text, inlineBlock, spans)
  // An unclosed fence runs to the end of the block, which is also how the
  // renderer shows it.
  if (fence) spans.push([fence.start, text.length])
  return spans
}

function isEscapedByBackslash(text: string, index: number): boolean {
  let backslashes = 0
  let i = index
  while (i > 0 && text[i - 1] === "\\") {
    backslashes += 1
    i -= 1
  }
  return backslashes % 2 === 1
}

/**
 * Match inline backtick code spans across the content slices of one Markdown
 * block. A run of N backticks opens a span that only a later run of *exactly*
 * N backticks in the same block closes (CommonMark); an unmatched run is
 * ordinary text.
 */
function flushInlineBlock(
  text: string,
  slices: TextRange[],
  spans: TextRange[]
): void {
  if (slices.length === 0) return

  const runs: Array<[number, number]> = []
  for (const [start, end] of slices) {
    let i = start
    while (i < end) {
      if (text[i] !== "`") {
        i += 1
        continue
      }
      let runEnd = i
      while (runEnd < end && text[runEnd] === "`") runEnd += 1
      runs.push([i, runEnd])
      i = runEnd
    }
  }

  const unmatchedWidths = new Set<number>()
  let r = 0
  while (r < runs.length) {
    const [openStart, openEnd] = runs[r]
    if (isEscapedByBackslash(text, openStart)) {
      if (openEnd - openStart > 1) {
        runs[r] = [openStart + 1, openEnd]
        continue
      }
      r += 1
      continue
    }
    const width = openEnd - openStart
    if (unmatchedWidths.has(width)) {
      r += 1
      continue
    }
    let close = -1
    for (let scan = r + 1; scan < runs.length; scan += 1) {
      if (runs[scan][1] - runs[scan][0] === width) {
        close = scan
        break
      }
    }
    if (close !== -1) {
      spans.push([openStart, runs[close][1]])
      r = close + 1
    } else {
      unmatchedWidths.add(width)
      r += 1
    }
  }
  slices.length = 0
}

function isWithin(index: number, ranges: readonly TextRange[]): boolean {
  return ranges.some(([start, end]) => index >= start && index < end)
}

/** The next `marker` at or after `from` that is not quoted as code, or -1. */
function indexOfOutsideCode(
  text: string,
  marker: string,
  from: number,
  codeSpans: readonly TextRange[]
): number {
  let at = text.indexOf(marker, from)
  while (at !== -1 && isWithin(at, codeSpans)) {
    at = text.indexOf(marker, at + marker.length)
  }
  return at
}

/**
 * Whether the opener at `index` begins its own line.
 *
 * codex writes the block as its own record, so across the local corpus every
 * real plan opener starts a line (most at offset 0) and the only mid-line one
 * is codex itself naming the tag in prose. Requiring it costs nothing and keeps
 * a mention that escaped the code-span check from eating the rest of the reply.
 * The indent cap is CommonMark's: past three spaces the line is an indented
 * code block, so markdown would render the tag literally anyway.
 */
function opensOwnLine(text: string, index: number): boolean {
  const lead = text.slice(text.lastIndexOf("\n", index - 1) + 1, index)
  if (lead.trim().length > 0) return false
  // CommonMark advances a tab to the next multiple-of-4 column, so a single
  // leading tab is already past the threshold on its own.
  return lead.replace(/\t/g, "    ").length <= 3
}

function isUnclosedStructuredMemoryCitation(afterOpen: string): boolean {
  const trimmed = afterOpen.trimStart()
  return (
    trimmed.length === 0 ||
    MEMORY_CITATION_CHILD_OPENERS.some(
      (tag) => trimmed.startsWith(tag) || tag.startsWith(trimmed)
    )
  )
}

function hasUnclosedInlineCodeBefore(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1
  let openWidth: number | null = null
  let i = lineStart
  while (i < index) {
    if (text[i] !== "`") {
      i += 1
      continue
    }
    let end = i
    while (end < index && text[end] === "`") end += 1
    const width = end - i
    if (openWidth === null) {
      openWidth = width
    } else if (width === openWidth) {
      openWidth = null
    }
    i = end
  }
  return openWidth !== null
}

function findTrailingPartialMemoryCitationOpen(
  text: string,
  minIndex: number,
  codeSpans: readonly TextRange[]
): number {
  for (
    let len = MEMORY_CITATION_OPEN.length - 1;
    len >= MEMORY_CITATION_STREAM_PREFIX.length;
    len -= 1
  ) {
    const start = text.length - len
    if (
      start >= minIndex &&
      text.slice(start) === MEMORY_CITATION_OPEN.slice(0, len) &&
      !isWithin(start, codeSpans) &&
      !hasUnclosedInlineCodeBefore(text, start)
    ) {
      return start
    }
  }
  return -1
}

/**
 * Strip Codex `<oai-mem-citation>…</oai-mem-citation>` internal memory
 * citation blocks from assistant prose outside literal Markdown code spans.
 * Mirrors `codex_memory_citations::strip_memory_citations` in Rust so live
 * streaming, replay, and reloaded transcripts stay aligned.
 */
export function stripCodexMemoryCitations(
  text: string,
  isStreaming: boolean
): string {
  const gate = isStreaming
    ? MEMORY_CITATION_STREAM_PREFIX
    : MEMORY_CITATION_OPEN
  if (!text.includes(gate)) return text

  const codeSpans = markdownCodeSpans(text)
  let searchFrom = 0
  let copiedFrom = 0
  let out = ""
  let changed = false

  for (;;) {
    const open = indexOfOutsideCode(
      text,
      MEMORY_CITATION_OPEN,
      searchFrom,
      codeSpans
    )
    if (open === -1) break
    const bodyStart = open + MEMORY_CITATION_OPEN.length
    const close = indexOfOutsideCode(
      text,
      MEMORY_CITATION_CLOSE,
      bodyStart,
      codeSpans
    )
    if (close !== -1) {
      // Keep an earlier unclosed prose mention from swallowing text up to the
      // closing tag of a later real citation block.
      const nextOpen = indexOfOutsideCode(
        text,
        MEMORY_CITATION_OPEN,
        bodyStart,
        codeSpans
      )
      if (nextOpen !== -1 && nextOpen < close) {
        searchFrom = nextOpen
        continue
      }
      changed = true
      out += text.slice(copiedFrom, open)
      let after = close + MEMORY_CITATION_CLOSE.length
      if (open === 0 || text[open - 1] === "\n") {
        if (text.startsWith("\r\n", after)) {
          after += 2
        } else if (text[after] === "\n") {
          after += 1
        }
      }
      copiedFrom = after
      searchFrom = after
    } else {
      if (isUnclosedStructuredMemoryCitation(text.slice(bodyStart))) {
        changed = true
        out += text.slice(copiedFrom, open)
        copiedFrom = text.length
        break
      }
      searchFrom = bodyStart
    }
  }

  if (isStreaming) {
    const partialStart = findTrailingPartialMemoryCitationOpen(
      text,
      copiedFrom,
      codeSpans
    )
    if (partialStart !== -1) {
      changed = true
      out += text.slice(copiedFrom, partialStart)
      copiedFrom = text.length
    }
  }

  if (!changed) return text

  const remainder = text.slice(copiedFrom)
  if (remainder.trim().length === 0) {
    return out.trimEnd()
  }
  return out + remainder
}

/**
 * Lift codex Plan-mode `<proposed_plan>…</proposed_plan>` block(s) out of an
 * assistant text block into dedicated `proposed-plan` parts, leaving surrounding
 * prose as normal text. Returns `null` when the text has no such block (so it
 * falls through to the normal text path) — including when every tag it contains
 * is only being quoted, which leaves such a message rendering verbatim.
 * While the turn streams, an as-yet unclosed block renders as a streaming card
 * (its markdown grows in place); once `</proposed_plan>` arrives it settles. The
 * open/close markers are always consumed so the raw tags never render, even for
 * an empty or truncated block.
 */
export function expandProposedPlanText(
  text: string,
  isStreaming: boolean
): AdaptedContentPart[] | null {
  if (!text.includes(PROPOSED_PLAN_OPEN)) return null

  const codeSpans = markdownCodeSpans(text)
  const parts: AdaptedContentPart[] = []
  let cursor = 0
  let sawPlan = false

  for (;;) {
    let open = indexOfOutsideCode(text, PROPOSED_PLAN_OPEN, cursor, codeSpans)
    while (open !== -1 && !opensOwnLine(text, open)) {
      open = indexOfOutsideCode(
        text,
        PROPOSED_PLAN_OPEN,
        open + PROPOSED_PLAN_OPEN.length,
        codeSpans
      )
    }
    if (open === -1) break
    sawPlan = true

    const lead = text.slice(cursor, open)
    if (lead.trim().length > 0) parts.push({ type: "text", text: lead })

    const bodyStart = open + PROPOSED_PLAN_OPEN.length
    // The closer is not held to the line-start rule: a plan whose closing tag
    // went unrecognised would drag the trailing prose into the card, which is
    // worse than a card that ends early.
    const close = indexOfOutsideCode(
      text,
      PROPOSED_PLAN_CLOSE,
      bodyStart,
      codeSpans
    )
    const stillStreaming = close === -1
    const body = (
      stillStreaming ? text.slice(bodyStart) : text.slice(bodyStart, close)
    ).trim()
    const streamingCard = stillStreaming && isStreaming
    if (body.length > 0 || streamingCard) {
      parts.push({
        type: "proposed-plan",
        markdown: body,
        isStreaming: streamingCard,
      })
    }

    if (stillStreaming) {
      cursor = text.length
      break
    }
    cursor = close + PROPOSED_PLAN_CLOSE.length
  }

  const trail = text.slice(cursor)
  if (trail.trim().length > 0) parts.push({ type: "text", text: trail })

  return sawPlan ? parts : null
}
