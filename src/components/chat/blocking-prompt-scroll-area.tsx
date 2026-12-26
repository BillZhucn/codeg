"use client"

import { useEffect, useRef, type ReactNode } from "react"

import { isEditableElement } from "@/lib/blur-focused-element"
import { cn } from "@/lib/utils"

const SCROLLER_ATTR = "data-blocking-prompt-scroll"

/**
 * Scrolls `scroller` directly (`scrollTop`, never `element.scrollIntoView()`)
 * so `target` stays comfortably inside `scroller`'s visible band.
 *
 * Avoiding `scrollIntoView()` matters on iOS `WKWebView`: WebKit pans the root
 * `visualViewport.offsetTop` as well as inner CSS scrollers, which fights
 * `--kb-inset` and can strand fixed bottom toolbars after keyboard dismissal.
 */
export function revealRectInScroller(
  scroller: HTMLElement,
  target: HTMLElement,
  {
    topPad = 12,
    bottomPad = 12,
  }: {
    topPad?: number
    bottomPad?: number
  } = {}
): boolean {
  const scrollerRect = scroller.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  if (scrollerRect.height <= 0 || targetRect.height <= 0) return false

  const safeTop = scrollerRect.top + topPad
  if (targetRect.top < safeTop) {
    const delta = safeTop - targetRect.top
    if (delta > 0.5) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - delta)
      return true
    }
    return false
  }

  const clampedBottomPad = Math.min(bottomPad, scrollerRect.height * 0.3)
  const safeBottom = scrollerRect.bottom - clampedBottomPad
  if (targetRect.bottom > safeBottom) {
    // Never push the target's own top edge past `safeTop`.
    const maxDelta = Math.max(0, targetRect.top - safeTop)
    const delta = Math.min(targetRect.bottom - safeBottom, maxDelta)
    if (delta > 0.5) {
      scroller.scrollTop += delta
      return true
    }
  }
  return false
}

/**
 * Ensures an editable field currently focused inside `scroller` remains visible
 * (along with room underneath for its immediate action buttons, such as "Save &
 * Allow") after focus or when the on-screen keyboard shrinks `scroller`.
 */
export function keepFocusedFieldVisibleInScroller(
  scroller: HTMLElement | null
): boolean {
  if (!scroller) return false
  const active = scroller.ownerDocument.activeElement
  if (
    !(active instanceof HTMLElement) ||
    !scroller.contains(active) ||
    !isEditableElement(active)
  ) {
    return false
  }
  return revealRectInScroller(scroller, active, {
    topPad: 12,
    bottomPad: 56,
  })
}

/**
 * Scrolls `element` into view within its enclosing `BlockingPromptScrollArea`
 * (when present), without panning the document or `visualViewport`.
 */
export function revealElementInNearestScroller(
  element: HTMLElement | null
): boolean {
  if (!element) return false
  const scroller = element.closest<HTMLElement>(`[${SCROLLER_ATTR}]`)
  if (!scroller) return false
  return revealRectInScroller(scroller, element, {
    topPad: 12,
    bottomPad: 12,
  })
}

/**
 * Bounded, touch-scrollable host for blocking prompt cards (`PermissionDialog`,
 * `QuestionDialog`, `AskQuestionCard`, `PlanApprovalCard`) docked above the
 * composer or transcript. When the mobile keyboard lifts `--kb-inset`, this
 * region shrinks and scrolls instead of clipping focused inputs under the
 * `overflow-hidden` conversation pane.
 */
export function BlockingPromptScrollArea({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const scroller = ref.current
    if (!scroller) return
    let frame = 0
    const schedule = () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = 0
        keepFocusedFieldVisibleInScroller(scroller)
      })
    }

    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Element && isEditableElement(event.target)) {
        schedule()
      }
    }

    scroller.addEventListener("focusin", onFocusIn)

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        const active = scroller.ownerDocument.activeElement
        if (
          active instanceof Element &&
          scroller.contains(active) &&
          isEditableElement(active)
        ) {
          keepFocusedFieldVisibleInScroller(scroller)
        }
      })
      observer.observe(scroller)
    }

    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      scroller.removeEventListener("focusin", onFocusIn)
      observer?.disconnect()
    }
  }, [])

  return (
    <div
      ref={ref}
      data-blocking-prompt-scroll=""
      className={cn("min-h-0 overflow-y-auto overscroll-contain", className)}
    >
      {children}
    </div>
  )
}
