const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
])

/**
 * Whether `el` opens or holds a text/form input session (on-screen keyboard or
 * `WKWebView`'s native form accessory toolbar on iOS).
 */
export function isEditableElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  if (tag === "TEXTAREA" || tag === "SELECT") return true
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type?.toLowerCase() || "text"
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return el.isContentEditable || el.contentEditable === "true"
}

/**
 * Blurs `doc.activeElement` when it sits inside `container`.
 *
 * Must run BEFORE `container` is hidden (`display: none`, `visibility: hidden`,
 * `hidden`) or disabled/unmounted: on iOS 18 / iOS 26 `WKWebView`, hiding an
 * assisted input without blurring it first desynchronizes `WKContentView`'s
 * responder state and leaves the system `^ v ✓` accessory bar stuck on screen
 * with an unresponsive Done (`✓`) button.
 */
export function blurFocusedDescendant(
  container: Element | null | undefined
): boolean {
  if (!container) return false
  const doc = container.ownerDocument
  const active = doc?.activeElement
  if (
    !(active instanceof HTMLElement) ||
    active === doc.body ||
    active === doc.documentElement ||
    !container.contains(active)
  ) {
    return false
  }
  active.blur()
  return true
}

/**
 * Blurs whatever element currently holds focus in `doc` (ignoring `body` /
 * `documentElement`), so a screen transition tears down `WKWebView`'s keyboard
 * and form accessory session cleanly while the element is still rendered.
 */
export function blurActiveElement(
  doc: Document | undefined = typeof document !== "undefined"
    ? document
    : undefined
): boolean {
  const active = doc?.activeElement
  if (
    !doc ||
    !(active instanceof HTMLElement) ||
    active === doc.body ||
    active === doc.documentElement
  ) {
    return false
  }
  active.blur()
  return true
}
