/**
 * Extract plain/Markdown text from a DOM Selection / Range when it intersects
 * KaTeX formulas (`.katex` / `.katex-display`).
 *
 * KaTeX renders both a visually-clipped `.katex-mathml` subtree (holding the
 * `<math>` tree plus `<annotation encoding="application/x-tex">`) and a visual
 * `.katex-html` subtree built with `inline-table` / `table-row` boxes for
 * superscripts and subscripts. Native `selection.toString()` duplicates glyphs
 * across both trees and inserts line breaks around every stacked symbol.
 *
 * When a selection touches any `.katex` element, we expand partial formula
 * boundaries to the owning `.katex-display` / `.katex` root, clone the
 * fragment, and replace each formula with `$...$` (inline) or `$$...$$`
 * (display) read from its TeX annotation. Selections with no KaTeX formulas
 * return `null` so callers keep the browser's exact `selection.toString()`.
 */

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"])

const PARAGRAPH_BREAK_TAGS = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BLOCKQUOTE",
  "PRE",
  "FIGURE",
  "TABLE",
])

const LINE_BREAK_TAGS = new Set([
  "LI",
  "TR",
  "DIV",
  "SECTION",
  "ARTICLE",
  "HEADER",
  "FOOTER",
  "ASIDE",
  "MAIN",
  "NAV",
  "DT",
  "DD",
  "FIGCAPTION",
  "DETAILS",
  "SUMMARY",
  "UL",
  "OL",
  "DL",
])

const STRUCTURAL_WHITESPACE_CONTAINERS = new Set([
  "UL",
  "OL",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "DL",
])

const WHITESPACE_PRE_CLASS_RE = /\bwhitespace-pre(?:-wrap|-line)?\b/

function elementOf(node: Node | null | undefined): Element | null {
  if (!node) return null
  return node instanceof Element ? node : node.parentElement
}

function closestKatexRoot(node: Node | null | undefined): Element | null {
  const el = elementOf(node)
  if (!el) return null
  return el.closest(".katex-display") ?? el.closest(".katex")
}

function extractKatexTex(el: Element): string | null {
  const annotation =
    el.querySelector('annotation[encoding="application/x-tex"]') ??
    el.querySelector("annotation")
  const tex = annotation?.textContent?.replace(/\u200B/g, "").trim() ?? ""
  return tex.length > 0 ? tex : null
}

function hasPreWhitespace(el: Element): boolean {
  if (el.tagName.toUpperCase() === "PRE") return true
  return (
    typeof el.className === "string" &&
    WHITESPACE_PRE_CLASS_RE.test(el.className)
  )
}

function isTableCell(tag: string): boolean {
  return tag === "TD" || tag === "TH"
}

function isBlockElement(node: Node | null): boolean {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false
  const el = node as Element
  const tag = el.tagName.toUpperCase()
  return (
    PARAGRAPH_BREAK_TAGS.has(tag) ||
    LINE_BREAK_TAGS.has(tag) ||
    tag === "HR" ||
    el.classList.contains("block") ||
    el.classList.contains("katex-display")
  )
}

function serializeKatexFragment(
  fragment: DocumentFragment,
  initialInPre = false,
  initialInListItem = false,
  initialParentTag = ""
): string {
  let output = ""
  let pendingBreak: 0 | 1 | 2 = 0
  let hasEmitted = false

  const requestBreak = (level: 1 | 2) => {
    if (!hasEmitted) return
    if (level > pendingBreak) pendingBreak = level
  }

  const flushBreak = () => {
    if (!hasEmitted || pendingBreak === 0) {
      pendingBreak = 0
      return
    }
    output += pendingBreak === 2 ? "\n\n" : "\n"
    pendingBreak = 0
  }

  const emitText = (text: string) => {
    if (!text) return
    flushBreak()
    output += text
    hasEmitted = true
  }

  const emitKatex = (el: Element, forceDisplay: boolean) => {
    const tex = extractKatexTex(el)
    if (tex !== null) {
      const isDisplay =
        forceDisplay || el.querySelector('math[display="block"]') != null
      if (isDisplay) {
        requestBreak(2)
        emitText(`$$${tex}$$`)
        requestBreak(2)
      } else {
        emitText(`$${tex}$`)
      }
      return
    }
    const fallback = (
      el.querySelector(".katex-html")?.textContent ??
      el.textContent ??
      ""
    ).trim()
    if (fallback) emitText(fallback)
  }

  const visit = (
    node: Node,
    inPre: boolean,
    inListItem: boolean,
    parentTag: string
  ) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? ""
      if (!raw) return
      if (inPre) {
        emitText(raw)
        return
      }
      if (raw.trim() === "") {
        if (STRUCTURAL_WHITESPACE_CONTAINERS.has(parentTag)) {
          return
        }
        if (isBlockElement(node.nextSibling)) {
          return
        }
        if (
          node.nextSibling == null &&
          (PARAGRAPH_BREAK_TAGS.has(parentTag) ||
            LINE_BREAK_TAGS.has(parentTag))
        ) {
          return
        }
        if (hasEmitted && pendingBreak === 0 && !/[ \t\n]$/.test(output)) {
          emitText(" ")
        }
        return
      }
      emitText(raw.replace(/[ \t]*\r?\n[ \t]*/g, " "))
      return
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    const tag = el.tagName.toUpperCase()
    if (SKIP_TAGS.has(tag)) return

    if (el.classList.contains("katex-display")) {
      emitKatex(el, true)
      return
    }
    if (el.classList.contains("katex")) {
      emitKatex(el, false)
      return
    }
    if (el.classList.contains("katex-mathml")) {
      const tex = extractKatexTex(el)
      if (tex !== null) {
        const isDisplay = el.querySelector('math[display="block"]') != null
        if (isDisplay) {
          requestBreak(2)
          emitText(`$$${tex}$$`)
          requestBreak(2)
        } else {
          emitText(`$${tex}$`)
        }
      }
      return
    }

    if (
      el.hasAttribute("hidden") ||
      el.getAttribute("aria-hidden") === "true"
    ) {
      return
    }

    if (tag === "BR") {
      flushBreak()
      output += "\n"
      hasEmitted = true
      return
    }
    if (tag === "HR") {
      requestBreak(2)
      return
    }

    if (
      isTableCell(tag) &&
      (el.parentElement == null ||
        el.parentElement.tagName.toUpperCase() === "TR") &&
      el.previousElementSibling &&
      isTableCell(el.previousElementSibling.tagName.toUpperCase()) &&
      hasEmitted &&
      pendingBreak === 0
    ) {
      emitText("\t")
    }

    const isBlockSpan = el.classList.contains("block")
    const breakLevel: 0 | 1 | 2 = PARAGRAPH_BREAK_TAGS.has(tag)
      ? inListItem
        ? 1
        : 2
      : LINE_BREAK_TAGS.has(tag) || isBlockSpan
        ? 1
        : 0

    if (breakLevel !== 0) requestBreak(breakLevel)

    if (
      isBlockSpan &&
      inPre &&
      el.childNodes.length === 1 &&
      el.firstChild?.nodeType === Node.TEXT_NODE &&
      el.firstChild.textContent === "\n"
    ) {
      flushBreak()
      hasEmitted = true
      requestBreak(1)
      return
    }

    const nextInPre = inPre || hasPreWhitespace(el)
    const nextInListItem = inListItem || tag === "LI"
    for (const child of el.childNodes) {
      visit(child, nextInPre, nextInListItem, tag)
    }

    if (breakLevel !== 0) requestBreak(breakLevel)
  }

  for (const child of fragment.childNodes) {
    visit(child, initialInPre, initialInListItem, initialParentTag)
  }

  return output
}

/**
 * Extract KaTeX-aware text from `range`, returning `null` when the selection
 * does not intersect any `.katex` formula (or when `range` is a lightweight
 * mock without `cloneRange`/`cloneContents`).
 */
export function extractKatexSelectionText(range: Range): string | null {
  if (
    typeof range.cloneRange !== "function" ||
    typeof range.cloneContents !== "function"
  ) {
    return null
  }
  const startKatex = closestKatexRoot(range.startContainer)
  const endKatex = closestKatexRoot(range.endContainer)
  const ancestor = elementOf(range.commonAncestorContainer)
  if (!startKatex && !endKatex && !ancestor?.querySelector(".katex")) {
    return null
  }

  const expanded = range.cloneRange()
  if (startKatex && typeof expanded.setStartBefore === "function") {
    expanded.setStartBefore(startKatex)
  }
  if (endKatex && typeof expanded.setEndAfter === "function") {
    expanded.setEndAfter(endKatex)
  }

  const fragment = expanded.cloneContents()
  if (!fragment.querySelector(".katex")) {
    return null
  }
  const expandedAncestor = elementOf(expanded.commonAncestorContainer)
  const initialInPre = Boolean(
    expandedAncestor?.closest(
      "pre, .whitespace-pre, .whitespace-pre-wrap, .whitespace-pre-line"
    )
  )
  const initialInListItem = Boolean(expandedAncestor?.closest("li"))
  const initialParentTag = expandedAncestor?.tagName.toUpperCase() ?? ""
  return serializeKatexFragment(
    fragment,
    initialInPre,
    initialInListItem,
    initialParentTag
  )
}

/**
 * Extract user-facing selection text, converting KaTeX formulas to `$...$` /
 * `$$...$$` while keeping plain non-KaTeX selections identical to
 * `selection.toString()`.
 */
export function extractSelectionText(
  selection: Selection,
  range: Range
): string {
  return extractKatexSelectionText(range) ?? selection.toString()
}
