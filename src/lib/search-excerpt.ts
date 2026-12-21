/**
 * Shared helpers for highlighted search excerpts produced by the backend
 * (`personal_agent::history` and `search_conversation_contents`).
 */

export const MARK_OPEN = "\u0002"
export const MARK_CLOSE = "\u0003"

/** Split an excerpt into plain and matched segments. */
export function excerptParts(
  excerpt: string
): { text: string; mark: boolean }[] {
  const out: { text: string; mark: boolean }[] = []
  let rest = excerpt
  while (rest.length > 0) {
    const open = rest.indexOf(MARK_OPEN)
    if (open < 0) {
      out.push({ text: rest, mark: false })
      break
    }
    if (open > 0) out.push({ text: rest.slice(0, open), mark: false })
    const close = rest.indexOf(MARK_CLOSE, open + 1)
    if (close < 0) {
      out.push({ text: rest.slice(open + 1), mark: true })
      break
    }
    out.push({ text: rest.slice(open + 1, close), mark: true })
    rest = rest.slice(close + 1)
  }
  return out.filter((p) => p.text.length > 0)
}

/** Remove highlight markers from an excerpt for plain-text titles/tooltips. */
export function stripExcerptMarkers(excerpt: string): string {
  return excerpt.split(MARK_OPEN).join("").split(MARK_CLOSE).join("")
}

/**
 * Gate on-demand transcript content search so empty queries and single ASCII
 * letters skip backend disk/cache lookups while 1 CJK (or non-ASCII) character
 * or 2+ ASCII characters trigger content matching.
 */
export function shouldSearchConversationContent(query: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) return false
  return trimmed.length >= 2 || /[^\x00-\x7F]/.test(trimmed)
}
