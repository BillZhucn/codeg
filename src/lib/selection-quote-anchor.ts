export const QUOTE_TURN_ATTR = "data-quote-turn-id"
export const QUOTE_TURN_SELECTOR = `[${QUOTE_TURN_ATTR}]`

const CONTEXT_CHARS = 24

/**
 * Serializable DOM text anchor for a quoted selection inside a message turn.
 *
 * Stored by character offsets + surrounding context within the turn's rendered
 * text rather than holding a live DOM `Range`, so the highlight and numbered
 * comment pin survive virtualized list unmount/remount, tab switches, and v2
 * draft persistence across reloads.
 */
export interface QuoteSelectionAnchor {
  turnId: string
  startOffset: number
  endOffset: number
  exact: string
  prefix?: string
  suffix?: string
}

export function isValidQuoteSelectionAnchor(
  value: unknown
): value is QuoteSelectionAnchor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.turnId === "string" &&
    candidate.turnId.length > 0 &&
    typeof candidate.startOffset === "number" &&
    Number.isInteger(candidate.startOffset) &&
    candidate.startOffset >= 0 &&
    typeof candidate.endOffset === "number" &&
    Number.isInteger(candidate.endOffset) &&
    candidate.endOffset > candidate.startOffset &&
    typeof candidate.exact === "string" &&
    candidate.exact.trim().length > 0 &&
    (candidate.prefix === undefined || typeof candidate.prefix === "string") &&
    (candidate.suffix === undefined || typeof candidate.suffix === "string")
  )
}

function elementOf(node: Node | null | undefined): Element | null {
  if (!node) return null
  return node instanceof Element ? node : node.parentElement
}

interface TextSegment {
  node: Text
  start: number
  end: number
}

function collectTextSegments(root: Element): {
  segments: TextSegment[]
  fullText: string
} {
  const segments: TextSegment[] = []
  const parts: string[] = []
  let cursor = 0
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    const textNode = current as Text
    const value = textNode.nodeValue ?? ""
    if (value.length > 0) {
      const start = cursor
      const end = start + value.length
      segments.push({ node: textNode, start, end })
      parts.push(value)
      cursor = end
    }
    current = walker.nextNode()
  }
  return { segments, fullText: parts.join("") }
}

/**
 * Resolve a DOM boundary `(container, offset)` into a character index within
 * `root`'s concatenated text nodes. Supports both `Text` boundaries and
 * `Element` child-index boundaries.
 */
function boundaryToCharOffset(
  root: Element,
  boundaryNode: Node,
  boundaryOffset: number
): number | null {
  let total = 0
  let resolved: number | null = null

  const walk = (node: Node): boolean => {
    if (node === boundaryNode) {
      if (node.nodeType === Node.TEXT_NODE) {
        const len = (node.nodeValue ?? "").length
        resolved = total + Math.max(0, Math.min(boundaryOffset, len))
        return true
      }
      const children = node.childNodes
      const limit = Math.max(0, Math.min(boundaryOffset, children.length))
      for (let i = 0; i < limit; i += 1) {
        countAllText(children[i])
      }
      resolved = total
      return true
    }

    if (node.nodeType === Node.TEXT_NODE) {
      total += (node.nodeValue ?? "").length
      return false
    }

    const children = node.childNodes
    for (let i = 0; i < children.length; i += 1) {
      if (walk(children[i])) return true
    }
    return false
  }

  const countAllText = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      total += (node.nodeValue ?? "").length
      return
    }
    const children = node.childNodes
    for (let i = 0; i < children.length; i += 1) {
      countAllText(children[i])
    }
  }

  walk(root)
  return resolved
}

/**
 * Capture a serializable {@link QuoteSelectionAnchor} from a live selection
 * `Range` inside `container`, when both endpoints lie inside the same turn
 * element (`[data-quote-turn-id]`).
 */
export function captureQuoteSelectionAnchor(
  range: Range,
  container: HTMLElement
): QuoteSelectionAnchor | undefined {
  const startTurn = elementOf(range.startContainer)?.closest(
    QUOTE_TURN_SELECTOR
  )
  const endTurn = elementOf(range.endContainer)?.closest(QUOTE_TURN_SELECTOR)
  if (!startTurn || startTurn !== endTurn || !container.contains(startTurn)) {
    return undefined
  }
  const turnId = startTurn.getAttribute(QUOTE_TURN_ATTR)?.trim()
  if (!turnId) return undefined

  const startOffset = boundaryToCharOffset(
    startTurn,
    range.startContainer,
    range.startOffset
  )
  const endOffset = boundaryToCharOffset(
    startTurn,
    range.endContainer,
    range.endOffset
  )
  if (startOffset == null || endOffset == null || endOffset <= startOffset) {
    return undefined
  }

  const { fullText } = collectTextSegments(startTurn)
  const exact = fullText.slice(startOffset, endOffset)
  if (!exact.trim()) return undefined

  const prefix = fullText.slice(
    Math.max(0, startOffset - CONTEXT_CHARS),
    startOffset
  )
  const suffix = fullText.slice(
    endOffset,
    Math.min(fullText.length, endOffset + CONTEXT_CHARS)
  )

  return {
    turnId,
    startOffset,
    endOffset,
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  }
}

function findTurnElement(
  container: HTMLElement,
  turnId: string
): Element | null {
  const nodes = container.querySelectorAll(QUOTE_TURN_SELECTOR)
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i].getAttribute(QUOTE_TURN_ATTR) === turnId) {
      return nodes[i]
    }
  }
  return null
}

function locateBestRangeOffsets(
  fullText: string,
  anchor: QuoteSelectionAnchor
): { start: number; end: number } | null {
  if (
    anchor.startOffset >= 0 &&
    anchor.endOffset <= fullText.length &&
    fullText.slice(anchor.startOffset, anchor.endOffset) === anchor.exact
  ) {
    return { start: anchor.startOffset, end: anchor.endOffset }
  }

  if (!anchor.exact) return null
  let bestStart = -1
  let bestScore = -Infinity
  let searchFrom = 0

  while (searchFrom <= fullText.length - anchor.exact.length) {
    const idx = fullText.indexOf(anchor.exact, searchFrom)
    if (idx < 0) break
    const end = idx + anchor.exact.length
    let score = -Math.abs(idx - anchor.startOffset) * 0.01
    if (anchor.prefix) {
      const before = fullText.slice(
        Math.max(0, idx - anchor.prefix.length),
        idx
      )
      if (before === anchor.prefix) score += 100
      else if (anchor.prefix.endsWith(before) && before.length > 0) score += 40
    }
    if (anchor.suffix) {
      const after = fullText.slice(end, end + anchor.suffix.length)
      if (after === anchor.suffix) score += 100
      else if (anchor.suffix.startsWith(after) && after.length > 0) score += 40
    }
    if (score > bestScore) {
      bestScore = score
      bestStart = idx
    }
    searchFrom = idx + 1
  }

  if (bestStart < 0) return null
  return { start: bestStart, end: bestStart + anchor.exact.length }
}

function charRangeToDomRange(
  segments: readonly TextSegment[],
  start: number,
  end: number
): Range | null {
  if (segments.length === 0 || end <= start) return null

  let startNode: Text | null = null
  let startNodeOffset = 0
  let endNode: Text | null = null
  let endNodeOffset = 0

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (!startNode && start >= seg.start && start < seg.end) {
      startNode = seg.node
      startNodeOffset = start - seg.start
    }
    if (end > seg.start && end <= seg.end) {
      endNode = seg.node
      endNodeOffset = end - seg.start
      break
    }
  }

  if (!startNode || !endNode) return null
  const range = document.createRange()
  range.setStart(startNode, startNodeOffset)
  range.setEnd(endNode, endNodeOffset)
  return range
}

function isTransientQuoteTurnId(turnId: string): boolean {
  return turnId.startsWith("live-") || turnId.startsWith("optimistic-")
}

function findStrictContextMatches(
  fullText: string,
  anchor: QuoteSelectionAnchor
): { start: number; end: number }[] {
  if (!anchor.exact) return []
  if (!anchor.prefix && !anchor.suffix) {
    return fullText === anchor.exact
      ? [{ start: 0, end: anchor.exact.length }]
      : []
  }
  const matches: { start: number; end: number }[] = []
  let searchFrom = 0
  while (searchFrom <= fullText.length - anchor.exact.length) {
    const idx = fullText.indexOf(anchor.exact, searchFrom)
    if (idx < 0) break
    const end = idx + anchor.exact.length
    const prefixOk = anchor.prefix
      ? idx >= anchor.prefix.length &&
        fullText.slice(idx - anchor.prefix.length, idx) === anchor.prefix
      : true
    const suffixOk = anchor.suffix
      ? fullText.slice(end, end + anchor.suffix.length) === anchor.suffix
      : true
    if (prefixOk && suffixOk) {
      matches.push({ start: idx, end })
    }
    searchFrom = idx + 1
  }
  return matches
}

/**
 * Reconstruct a live DOM `Range` inside `container` for a persisted or active
 * {@link QuoteSelectionAnchor}. Returns `null` when the target turn is
 * currently virtualized offscreen or its text can no longer be matched.
 */
export function resolveQuoteSelectionAnchor(
  anchor: QuoteSelectionAnchor,
  container: HTMLElement
): Range | null {
  const exactTurn = findTurnElement(container, anchor.turnId)
  if (exactTurn) {
    const { segments, fullText } = collectTextSegments(exactTurn)
    if (fullText) {
      const located = locateBestRangeOffsets(fullText, anchor)
      if (located) {
        return charRangeToDomRange(segments, located.start, located.end)
      }
    }
    return null
  }

  // Only transient client-side streaming/optimistic turn ids ever transition to
  // a new persisted turn id; an already-persisted turn id missing from the DOM
  // is merely virtualized offscreen and must never steal another turn's text.
  // Rebinding a settled transient turn also requires a single unambiguous
  // context-verified match across all mounted turns.
  if (!isTransientQuoteTurnId(anchor.turnId)) {
    return null
  }

  const turns = container.querySelectorAll(QUOTE_TURN_SELECTOR)
  let uniqueCandidate: {
    segments: readonly TextSegment[]
    start: number
    end: number
  } | null = null

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turnEl = turns[i]
    const { segments, fullText } = collectTextSegments(turnEl)
    if (!fullText || !fullText.includes(anchor.exact)) continue
    const matches = findStrictContextMatches(fullText, anchor)
    if (matches.length > 1) return null
    if (matches.length === 1) {
      if (uniqueCandidate) return null
      uniqueCandidate = {
        segments,
        start: matches[0].start,
        end: matches[0].end,
      }
    }
  }

  if (!uniqueCandidate) return null
  return charRangeToDomRange(
    uniqueCandidate.segments,
    uniqueCandidate.start,
    uniqueCandidate.end
  )
}
