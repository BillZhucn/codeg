/**
 * Turn a transcript text selection (plus an optional bound inline comment) into
 * Markdown for the composer and sent user bubbles.
 *
 * The composer is a PLAIN-TEXT editor (no blockquote node — see
 * `buildComposerExtensions`), so quotes serialize to literal `> ` markers, and
 * an optional per-selection comment serializes immediately underneath its
 * blockquote as `↳ ` lines (`> quote\n↳ comment`). That keeps raw Markdown
 * clean and unambiguous for both human readers and agents, while round-tripping
 * losslessly back into paired Quote + Comment items on user bubbles, queue
 * edits, failed-send hand-backs, and prompt history recall.
 */

/**
 * Normalize a raw transcript text selection (or inline comment) for quoting:
 * - CR / CRLF newlines normalize to `\n`.
 * - Leading and trailing blank lines are dropped.
 * - Per-line trailing whitespace is dropped so a stray double space can't turn
 *   into a Markdown hard break.
 *
 * Returns `""` when the selection has no visible content.
 */
export function normalizeQuotedText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")

  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === "") start += 1
  while (end > start && lines[end - 1].trim() === "") end -= 1
  if (start === end) return ""

  return lines
    .slice(start, end)
    .map((line) => line.trimEnd())
    .join("\n")
}

export function buildQuotedMarkdown(text: string): string {
  const normalized = normalizeQuotedText(text)
  if (!normalized) return ""

  return normalized
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n")
}

export type QuoteEntryInput =
  | string
  | {
      text: string
      comment?: string | null
    }

/**
 * Format a single quoted passage and its optional bound inline comment.
 * When `comment` has visible text, it attaches immediately underneath the
 * blockquote with `↳ ` prefixes (and bare `↳` on interior blank lines so
 * multi-paragraph comments stay bound to their quote).
 */
export function buildQuotedCommentMarkdown(
  text: string,
  comment?: string | null
): string {
  const quoted = buildQuotedMarkdown(text)
  if (!quoted) return ""
  const normalizedComment = comment ? normalizeQuotedText(comment) : ""
  if (!normalizedComment) return quoted

  const commentLines = normalizedComment
    .split("\n")
    .map((line) => (line === "" ? "↳" : `↳ ${line}`))
    .join("\n")
  return `${quoted}\n${commentLines}`
}

/** Format multiple quoted passages (with optional per-quote comments) as consecutive Markdown blocks. */
export function formatQuotedBlocksMarkdown(
  quotes: readonly QuoteEntryInput[]
): string {
  return quotes
    .map((entry) =>
      typeof entry === "string"
        ? buildQuotedMarkdown(entry)
        : buildQuotedCommentMarkdown(entry.text, entry.comment)
    )
    .filter((block) => block.length > 0)
    .join("\n\n")
}

/** Prepend quoted passages (and their optional inline comments) ahead of a message body. */
export function prependQuotesToText(
  quotes: readonly QuoteEntryInput[],
  body: string
): string {
  const quoted = formatQuotedBlocksMarkdown(quotes)
  if (!quoted) return body
  if (!body.trim()) return quoted
  return `${quoted}\n\n${body}`
}

/**
 * One level of CommonMark blockquote marker at the start of a line: up to three
 * leading spaces, a `>`, and one optional space after it. A tab is deliberately
 * NOT accepted — {@link buildQuotedMarkdown} never emits one, and swallowing a
 * tab into the (invisible) composer marker would eat a wide, visible indent.
 */
const QUOTE_MARKER_RE = /^ {0,3}> ?/

/**
 * Inline comment marker attached directly beneath a blockquote (`↳ ` or bare
 * `↳` for an interior blank line inside a multi-paragraph comment).
 */
const COMMENT_MARKER_RE = /^ {0,3}↳ ?/

/**
 * Length of the blockquote marker starting `line`, or 0 when the line isn't
 * quoted. This is the READ side of the `> ` contract {@link buildQuotedMarkdown}
 * writes, and the ONLY place the marker shape is defined — the composer's
 * decoration ({@link "@/components/chat/composer/quote-decoration"}) and the
 * transcript's user-bubble renderer both call it, so what the input paints and
 * what the sent message renders can never drift apart.
 *
 * A bare `>` counts (length 1): that's how `buildQuotedMarkdown` keeps an
 * interior blank line inside one blockquote.
 */
export function quoteMarkerLength(line: string): number {
  return QUOTE_MARKER_RE.exec(line)?.[0].length ?? 0
}

export function commentMarkerLength(line: string): number {
  return COMMENT_MARKER_RE.exec(line)?.[0].length ?? 0
}

/**
 * A run of a user message's text: literal prose, or a blockquote holding further
 * blocks (plus an optional bound inline `comment` attached via `↳ `).
 */
export type QuoteBlock =
  | { kind: "text"; text: string }
  | { kind: "quote"; children: QuoteBlock[]; comment?: string }

/**
 * Split plain text into prose runs and blockquote runs (with optional bound
 * comments).
 *
 * Deliberately NOT a Markdown parser: only a line-leading `>` (and `↳`
 * immediately beneath a `>` run) means anything here. `#`, `**`, `- `, code
 * fences and everything else stay literal prose, matching the plain-text
 * composer.
 *
 * Strictness beyond CommonMark, on purpose: lazy continuation is not
 * implemented, so an unmarked line always ends the quote. Being conservative
 * keeps prose that merely happens to sit under a quote from being absorbed.
 *
 * ONE blank line is consumed at each quote boundary. It's the structural
 * separator between a quote and the prose around it (`> a\n\nmy question`), not
 * content — leaving it in would stack a blank line on top of the block gap.
 * Extra blank lines survive, so deliberate spacing still shows.
 *
 * Text with no quoted line at all yields exactly one `text` block holding it
 * verbatim, which callers use as a zero-risk fast path.
 */
export function parseQuoteBlocks(text: string): QuoteBlock[] {
  const lines = text.split("\n")
  const blocks: QuoteBlock[] = []
  let prose: string[] = []
  // Whether the prose being accumulated directly follows a quote block, i.e.
  // whether its leading blank line is a boundary separator to swallow.
  let afterQuote = false

  const flushProse = (beforeQuote: boolean) => {
    let start = 0
    let end = prose.length
    if (afterQuote && start < end && prose[start] === "") start += 1
    if (beforeQuote && end > start && prose[end - 1] === "") end -= 1
    if (end > start) {
      blocks.push({ kind: "text", text: prose.slice(start, end).join("\n") })
    }
    prose = []
  }

  let index = 0
  while (index < lines.length) {
    const marker = quoteMarkerLength(lines[index])
    if (marker === 0) {
      prose.push(lines[index])
      index += 1
      continue
    }
    flushProse(true)
    // Strip ONE level off every line of the run, then recurse: a second `>` on
    // those lines becomes a nested quote, anything else becomes prose.
    const inner: string[] = []
    let width = marker
    while (width > 0) {
      inner.push(lines[index].slice(width))
      index += 1
      width = index < lines.length ? quoteMarkerLength(lines[index]) : 0
    }

    // Consume an optional `↳ ` inline comment attached directly underneath the
    // blockquote (no blank line between `>` and `↳`).
    const commentLines: string[] = []
    let cWidth = index < lines.length ? commentMarkerLength(lines[index]) : 0
    while (cWidth > 0) {
      commentLines.push(lines[index].slice(cWidth))
      index += 1
      cWidth = index < lines.length ? commentMarkerLength(lines[index]) : 0
    }
    const comment =
      commentLines.length > 0
        ? normalizeQuotedText(commentLines.join("\n"))
        : ""

    blocks.push(
      comment
        ? {
            kind: "quote",
            children: parseQuoteBlocks(inner.join("\n")),
            comment,
          }
        : { kind: "quote", children: parseQuoteBlocks(inner.join("\n")) }
    )
    afterQuote = true
  }
  flushProse(false)
  return blocks
}

/** Reconstruct plain text from parsed {@link QuoteBlock} nodes. */
export function quoteBlocksToPlainText(blocks: readonly QuoteBlock[]): string {
  return blocks
    .map((block) =>
      block.kind === "quote"
        ? buildQuotedCommentMarkdown(
            quoteBlocksToPlainText(block.children),
            block.comment
          )
        : block.text
    )
    .join("\n\n")
}

export interface ParsedLeadingQuoteItem {
  text: string
  comment?: string
}

/**
 * Split consecutive leading Markdown quote (+ optional `↳ ` comment) blocks off
 * a message so a composer (queue-edit / hand-back / history recall) can restore
 * them as quote chips with their bound comments intact, while leaving the
 * user's supplementary reply in the editor. Quotes that appear after prose
 * remain in `body` verbatim.
 */
export function splitLeadingQuoteItems(text: string): {
  items: ParsedLeadingQuoteItem[]
  body: string
} {
  const lines = text.split("\n")
  const items: ParsedLeadingQuoteItem[] = []
  let index = 0

  while (index < lines.length && quoteMarkerLength(lines[index]) > 0) {
    const inner: string[] = []
    while (index < lines.length) {
      const marker = quoteMarkerLength(lines[index])
      if (marker === 0) break
      inner.push(lines[index].slice(marker))
      index += 1
    }

    const commentLines: string[] = []
    while (index < lines.length) {
      const cMarker = commentMarkerLength(lines[index])
      if (cMarker === 0) break
      commentLines.push(lines[index].slice(cMarker))
      index += 1
    }

    const normalized = normalizeQuotedText(inner.join("\n"))
    const normalizedComment =
      commentLines.length > 0
        ? normalizeQuotedText(commentLines.join("\n"))
        : ""
    if (normalized) {
      items.push(
        normalizedComment
          ? { text: normalized, comment: normalizedComment }
          : { text: normalized }
      )
    }

    // Mirror `parseQuoteBlocks`: consume at most ONE structural blank line
    // after each leading quote block, keeping everything after it verbatim.
    if (index < lines.length && lines[index] === "") {
      index += 1
    }
  }

  if (items.length === 0) return { items: [], body: text }
  return { items, body: lines.slice(index).join("\n") }
}

/**
 * Backwards-compatible wrapper returning plain quoted texts + trailing body.
 */
export function splitLeadingQuoteBlocks(text: string): {
  quotes: string[]
  body: string
} {
  const { items, body } = splitLeadingQuoteItems(text)
  return { quotes: items.map((item) => item.text), body }
}

/**
 * Extract the user's primary reply prose when a message carries blockquote
 * lines: prefers supplementary body prose first, then inline selection comments
 * (`↳ ...`), falling back to flattened quote text on pure quote-only messages.
 * Unquoted messages return verbatim with `hasQuote: false`.
 */
export function extractPrimaryUserText(text: string): {
  text: string
  hasQuote: boolean
} {
  const blocks = parseQuoteBlocks(text)
  const hasQuote = blocks[0]?.kind === "quote"
  if (!hasQuote) return { text, hasQuote: false }

  const prose = blocks
    .filter(
      (block): block is Extract<QuoteBlock, { kind: "text" }> =>
        block.kind === "text"
    )
    .map((block) => block.text.trim())
    .filter((part) => part.length > 0)
    .join(" ")
  if (prose) return { text: prose, hasQuote: true }

  const comments = blocks
    .filter(
      (block): block is Extract<QuoteBlock, { kind: "quote" }> =>
        block.kind === "quote" && Boolean(block.comment?.trim())
    )
    .map((block) => block.comment!.trim())
    .join(" · ")
  if (comments) return { text: comments, hasQuote: true }

  const fallback = blocks
    .map((block) =>
      block.kind === "quote"
        ? quoteBlocksToPlainText(block.children)
        : block.text
    )
    .join(" ")
    .trim()
  return { text: fallback, hasQuote: true }
}
