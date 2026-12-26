"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react"
import { Trash2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { isImeCompositionKey } from "@/lib/ime-composition"
import {
  resolveQuoteSelectionAnchor,
  type QuoteSelectionAnchor,
} from "@/lib/selection-quote-anchor"
import { cn } from "@/lib/utils"

export interface TranscriptQuoteAnnotationItem {
  id: string
  text: string
  comment?: string
  anchor?: QuoteSelectionAnchor
}

export interface SelectionCommentCardLabels {
  placeholder: string
  cancel: string
  save: string
  remove: string
}

interface SelectionCommentCardProps {
  initialComment?: string
  labels: SelectionCommentCardLabels
  autoFocus?: boolean
  disabled?: boolean
  onSave: (comment: string) => void
  onCancel: () => void
  onDelete: () => void
  onDraftChange?: (draft: string) => void
  className?: string
}

/**
 * Codex-style inline selection comment editor ("添加可选评论..."):
 * auto-growing textarea with Enter-to-save (Shift+Enter for newline), Escape
 * to cancel, Trash on the left to remove the selection quote altogether, and
 * Cancel / Save pill actions on the right.
 */
export function SelectionCommentCard({
  initialComment = "",
  labels,
  autoFocus = true,
  disabled = false,
  onSave,
  onCancel,
  onDelete,
  onDraftChange,
  className,
}: SelectionCommentCardProps) {
  const [draft, setDraft] = useState(initialComment)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const syncHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`
  }, [])

  useLayoutEffect(() => {
    syncHeight()
  }, [draft, syncHeight])

  useEffect(() => {
    if (!autoFocus) return
    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
    return () => cancelAnimationFrame(raf)
  }, [autoFocus])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation()
      if (isImeCompositionKey(event)) return
      event.preventDefault()
      onCancel()
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (isImeCompositionKey(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (!disabled) onSave(draft)
    }
  }

  return (
    <div
      data-testid="selection-comment-card"
      className={cn(
        "flex w-80 max-w-full flex-col gap-2.5 rounded-2xl border border-border/80 bg-popover p-3 text-popover-foreground shadow-xl",
        className
      )}
    >
      <textarea
        ref={textareaRef}
        rows={1}
        value={draft}
        disabled={disabled}
        placeholder={labels.placeholder}
        aria-label={labels.placeholder}
        data-testid="selection-comment-input"
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          onDraftChange?.(next)
        }}
        onKeyDown={handleKeyDown}
        className="max-h-32 min-h-[1.625rem] w-full resize-none bg-transparent px-0.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/75 outline-none disabled:opacity-50"
      />
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={onDelete}
          title={labels.remove}
          aria-label={labels.remove}
          data-testid="selection-comment-delete"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-[color,background-color,transform] duration-150 ease-out hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring active:scale-95 disabled:opacity-50"
        >
          <Trash2 aria-hidden="true" className="size-3.5" />
        </button>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onCancel}
            data-testid="selection-comment-cancel"
            className="inline-flex h-7 items-center justify-center rounded-full bg-muted px-3 text-xs font-medium text-foreground/90 outline-none transition-[background-color,transform] duration-150 ease-out hover:bg-muted/80 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]"
          >
            {labels.cancel}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSave(draft)}
            data-testid="selection-comment-save"
            className="inline-flex h-7 items-center justify-center rounded-full bg-foreground px-3 text-xs font-semibold text-background outline-none transition-[opacity,transform] duration-150 ease-out hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97] disabled:opacity-50"
          >
            {labels.save}
          </button>
        </div>
      </div>
    </div>
  )
}

const GAP = 10
const EDGE = 8
const OUT_OF_VIEW_SLACK = 4
const POPOVER_ESTIMATED_HEIGHT = 112
const IDLE_SETTLE_FRAMES = 2

interface RelativeRect {
  left: number
  top: number
  width: number
  height: number
}

interface MeasuredAnnotation {
  id: string
  index: number
  hasComment: boolean
  rects: RelativeRect[]
  pinX: number
  pinY: number
  containerWidth: number
  containerHeight: number
  bounds: {
    left: number
    right: number
    top: number
    bottom: number
  }
}

function sameMeasuredList(
  a: readonly MeasuredAnnotation[],
  b: readonly MeasuredAnnotation[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.index !== y.index ||
      x.hasComment !== y.hasComment ||
      x.pinX !== y.pinX ||
      x.pinY !== y.pinY ||
      x.containerWidth !== y.containerWidth ||
      x.containerHeight !== y.containerHeight ||
      x.rects.length !== y.rects.length ||
      x.bounds.left !== y.bounds.left ||
      x.bounds.right !== y.bounds.right ||
      x.bounds.top !== y.bounds.top ||
      x.bounds.bottom !== y.bounds.bottom
    ) {
      return false
    }
    for (let j = 0; j < x.rects.length; j += 1) {
      const rx = x.rects[j]
      const ry = y.rects[j]
      if (
        rx.left !== ry.left ||
        rx.top !== ry.top ||
        rx.width !== ry.width ||
        rx.height !== ry.height
      ) {
        return false
      }
    }
  }
  return true
}

interface TranscriptQuoteAnnotationsProps {
  containerRef: RefObject<HTMLElement | null>
  isVisible?: boolean
  quotes: readonly TranscriptQuoteAnnotationItem[]
  activeQuoteId: string | null
  hoveredQuoteId?: string | null
  onActiveQuoteChange: (id: string | null) => void
  onHoverQuoteChange?: (id: string | null) => void
  onSaveComment: (
    id: string,
    comment: string,
    opts?: { focusComposer?: boolean }
  ) => void
  onRemoveQuote: (id: string) => void
  onActiveAnchorVisibleChange?: (visible: boolean) => void
  disabled?: boolean
}

/**
 * Transcript-side overlay for Codex-style inline selection comments (P2):
 * - Paints non-destructive inline blue highlight rects over each quoted span.
 * - Anchors numbered blue speech-bubble badges (`1`, `2`, ...) at the top-right
 *   corner of each selection.
 * - Renders the floating "添加可选评论..." popover anchored above (or below)
 *   the active selection.
 */
export function TranscriptQuoteAnnotations({
  containerRef,
  isVisible = true,
  quotes,
  activeQuoteId,
  hoveredQuoteId = null,
  onActiveQuoteChange,
  onHoverQuoteChange,
  onSaveComment,
  onRemoveQuote,
  onActiveAnchorVisibleChange,
  disabled = false,
}: TranscriptQuoteAnnotationsProps) {
  const t = useTranslations("Folder.chat.messageInput")
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [measured, setMeasured] = useState<MeasuredAnnotation[]>([])
  const measuredRef = useRef<MeasuredAnnotation[]>([])
  const [popoverSize, setPopoverSize] = useState<{
    width: number
    height: number
  }>({ width: 320, height: POPOVER_ESTIMATED_HEIGHT })

  // Track uncommitted draft text in the active popover so clicking outside,
  // toggling a pin, or switching directly to another quote's pin or composer
  // chip preserves typed comment text rather than silently discarding it,
  // whereas explicit Cancel / Escape discards it.
  const activeQuote = quotes.find((item) => item.id === activeQuoteId) ?? null
  const quotesRef = useRef(quotes)
  const onSaveCommentRef = useRef(onSaveComment)
  useLayoutEffect(() => {
    quotesRef.current = quotes
    onSaveCommentRef.current = onSaveComment
  }, [quotes, onSaveComment])

  const pendingDraftRef = useRef<{ id: string; text: string } | null>(null)
  const commitPendingIfDirty = useCallback(() => {
    const pending = pendingDraftRef.current
    if (!pending) return
    pendingDraftRef.current = null
    const target = quotesRef.current.find((item) => item.id === pending.id)
    if (!target) return
    if (pending.text.trim() !== (target.comment ?? "").trim()) {
      onSaveCommentRef.current(target.id, pending.text, {
        focusComposer: false,
      })
    }
  }, [])

  useEffect(() => {
    if (!activeQuoteId) {
      pendingDraftRef.current = null
      return
    }
    const current = quotesRef.current.find((item) => item.id === activeQuoteId)
    pendingDraftRef.current = current
      ? { id: current.id, text: current.comment ?? "" }
      : null
    return () => {
      commitPendingIfDirty()
    }
  }, [activeQuoteId, commitPendingIfDirty])

  const measure = useCallback((): MeasuredAnnotation[] => {
    const container = containerRef.current
    if (!container || quotes.length === 0) return []
    const box = container.getBoundingClientRect()
    if (box.width === 0 && box.height === 0) return []

    const out: MeasuredAnnotation[] = []
    for (let idx = 0; idx < quotes.length; idx += 1) {
      const item = quotes[idx]
      if (!item.anchor) continue
      const range = resolveQuoteSelectionAnchor(item.anchor, container)
      if (!range) continue

      const rawRects =
        typeof range.getClientRects === "function"
          ? Array.from(range.getClientRects())
          : []
      const clientRects =
        rawRects.length > 0
          ? rawRects
          : typeof range.getBoundingClientRect === "function"
            ? [range.getBoundingClientRect()]
            : []

      const visibleRects: DOMRect[] = []
      for (const rect of clientRects) {
        if (rect.width <= 0 || rect.height <= 0) continue
        if (
          rect.bottom < box.top + OUT_OF_VIEW_SLACK ||
          rect.top > box.bottom - OUT_OF_VIEW_SLACK
        ) {
          continue
        }
        visibleRects.push(rect)
      }
      if (visibleRects.length === 0) continue

      const rects: RelativeRect[] = visibleRects.map((rect) => ({
        left: Math.round(rect.left - box.left),
        top: Math.round(rect.top - box.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }))

      let minLeft = Infinity
      let maxRight = -Infinity
      let minTop = Infinity
      let maxBottom = -Infinity
      for (const r of rects) {
        if (r.left < minLeft) minLeft = r.left
        if (r.left + r.width > maxRight) maxRight = r.left + r.width
        if (r.top < minTop) minTop = r.top
        if (r.top + r.height > maxBottom) maxBottom = r.top + r.height
      }

      // Anchor the numbered speech-bubble pin at the top-right end of the
      // selection's first visible line (matching Codex desktop P2).
      const firstRect = rects[0]
      const rawPinX = firstRect.left + firstRect.width
      const rawPinY = firstRect.top
      const pinX = Math.round(
        Math.min(
          Math.max(rawPinX, EDGE + 10),
          Math.max(EDGE + 10, box.width - EDGE - 10)
        )
      )
      const pinY = Math.round(
        Math.min(
          Math.max(rawPinY, EDGE + 12),
          Math.max(EDGE + 12, box.height - EDGE - 6)
        )
      )

      out.push({
        id: item.id,
        index: idx + 1,
        hasComment: Boolean(item.comment?.trim()),
        rects,
        pinX,
        pinY,
        containerWidth: Math.round(box.width),
        containerHeight: Math.round(box.height),
        bounds: {
          left: minLeft,
          right: maxRight,
          top: minTop,
          bottom: maxBottom,
        },
      })
    }
    return out
  }, [containerRef, quotes])

  const applyMeasured = useCallback((next: MeasuredAnnotation[]) => {
    if (sameMeasuredList(measuredRef.current, next)) return
    measuredRef.current = next
    setMeasured(next)
  }, [])

  useLayoutEffect(() => {
    if (!isVisible || quotes.length === 0) {
      applyMeasured([])
      return
    }
    applyMeasured(measure())
  }, [applyMeasured, isVisible, measure, quotes])

  useEffect(() => {
    if (!isVisible || quotes.length === 0) return
    const container = containerRef.current
    if (!container) return

    let frame = 0
    let settleRemaining = 0

    const tick = () => {
      frame = 0
      const prev = measuredRef.current
      const next = measure()
      if (!sameMeasuredList(prev, next)) {
        measuredRef.current = next
        setMeasured(next)
        settleRemaining = IDLE_SETTLE_FRAMES
      } else if (settleRemaining > 0) {
        settleRemaining -= 1
      }
      if (settleRemaining > 0) scheduleFrame()
    }

    const scheduleFrame = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(tick)
    }

    const wake = () => {
      settleRemaining = Math.max(settleRemaining, 1)
      scheduleFrame()
    }

    document.addEventListener("scroll", wake, { capture: true, passive: true })
    window.addEventListener("resize", wake, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(wake)
      resizeObserver.observe(container)
    }

    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver((records) => {
        for (const record of records) {
          if (overlayRef.current?.contains(record.target)) continue
          wake()
          return
        }
      })
      mutationObserver.observe(container, {
        childList: true,
        subtree: true,
        characterData: true,
      })
    }

    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      document.removeEventListener("scroll", wake, true)
      window.removeEventListener("resize", wake)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [containerRef, isVisible, measure, quotes.length])

  const activeMeasured = activeQuoteId
    ? (measured.find((item) => item.id === activeQuoteId) ?? null)
    : null
  const hasActiveMeasured = activeMeasured !== null

  useLayoutEffect(() => {
    onActiveAnchorVisibleChange?.(hasActiveMeasured)
    if (!hasActiveMeasured) return
    return () => {
      commitPendingIfDirty()
    }
  }, [commitPendingIfDirty, hasActiveMeasured, onActiveAnchorVisibleChange])

  useLayoutEffect(
    () => () => {
      onActiveAnchorVisibleChange?.(false)
    },
    [onActiveAnchorVisibleChange]
  )

  useLayoutEffect(() => {
    if (!activeMeasured || !popoverRef.current) return
    const el = popoverRef.current
    const width = el.offsetWidth || 320
    const height = el.offsetHeight || POPOVER_ESTIMATED_HEIGHT
    setPopoverSize((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height }
    )
  }, [activeMeasured, activeQuoteId])

  // Close (and preserve any typed comment draft) when clicking outside the
  // floating popover, pin badges, and composer quote chips.
  useEffect(() => {
    if (!activeMeasured || !activeQuote) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (popoverRef.current?.contains(target)) return
      if (
        target instanceof Element &&
        (target.closest("[data-quote-pin-id]") ||
          target.closest("[data-composer-quote-chip]"))
      ) {
        return
      }
      commitPendingIfDirty()
      onActiveQuoteChange(null)
    }
    document.addEventListener("pointerdown", handlePointerDown, true)
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true)
    }
  }, [activeMeasured, activeQuote, commitPendingIfDirty, onActiveQuoteChange])

  if (quotes.length === 0 || measured.length === 0) return null

  let popoverPos: { x: number; y: number; below: boolean } | null = null
  if (activeMeasured) {
    const containerWidth = activeMeasured.containerWidth || 640
    const containerHeight = activeMeasured.containerHeight || 480
    const centre =
      (activeMeasured.bounds.left + activeMeasured.bounds.right) / 2
    const half = popoverSize.width / 2
    const minX = EDGE + half
    const maxX = containerWidth - EDGE - half
    const x = Math.round(
      minX > maxX ? containerWidth / 2 : Math.min(Math.max(centre, minX), maxX)
    )
    const below = activeMeasured.bounds.top < popoverSize.height + GAP + EDGE
    const floor = Math.max(EDGE, containerHeight - popoverSize.height - EDGE)
    const y = Math.round(
      below
        ? Math.min(activeMeasured.bounds.bottom + GAP, floor)
        : activeMeasured.bounds.top - GAP
    )
    popoverPos = { x, y, below }
  }

  const labels: SelectionCommentCardLabels = {
    placeholder: t("commentPlaceholder"),
    cancel: t("cancel"),
    save: t("saveQuoteComment"),
    remove: t("removeQuote"),
  }

  return (
    <div
      ref={overlayRef}
      data-testid="transcript-quote-annotations"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {/* Non-destructive inline selection highlights */}
      {measured.map((item) => {
        const emphasized =
          item.id === activeQuoteId || item.id === hoveredQuoteId
        return item.rects.map((rect, rIdx) => (
          <div
            key={`${item.id}-hl-${rIdx}`}
            data-testid="transcript-quote-highlight"
            data-quote-active={emphasized ? "true" : undefined}
            className={cn(
              "pointer-events-none absolute rounded-[3px] transition-colors duration-150",
              emphasized
                ? "bg-[#0285ff]/30 dark:bg-[#1d9bf0]/36"
                : "bg-[#0285ff]/12 dark:bg-[#1d9bf0]/16"
            )}
            style={{
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            }}
          />
        ))
      })}

      {/* Numbered blue speech-bubble badges (1, 2, ...) */}
      {measured.map((item) => {
        const isOpen = item.id === activeQuoteId
        return (
          <button
            key={`${item.id}-pin`}
            type="button"
            data-testid="transcript-quote-pin"
            data-quote-pin-id={item.id}
            aria-label={t("quotePinLabel", { index: item.index })}
            aria-expanded={isOpen}
            onPointerEnter={() => onHoverQuoteChange?.(item.id)}
            onPointerLeave={() => onHoverQuoteChange?.(null)}
            onClick={(event) => {
              event.stopPropagation()
              onActiveQuoteChange(isOpen ? null : item.id)
            }}
            onPointerDown={(event) => event.stopPropagation()}
            style={{
              left: item.pinX,
              top: item.pinY,
              transform: "translate(-25%, -75%)",
            }}
            className={cn(
              "pointer-events-auto absolute z-20 inline-flex h-5 min-w-5 select-none items-center justify-center rounded-full rounded-bl-[4px] border border-white/50 bg-[#0285ff] px-1.5 text-[11px] font-bold leading-none text-white tabular-nums shadow-md outline-none transition-transform duration-150 ease-out hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring active:scale-95",
              isOpen && "ring-2 ring-white/85"
            )}
          >
            {item.index}
          </button>
        )
      })}

      {/* Floating "添加可选评论..." popover anchored to the active selection */}
      {activeMeasured && activeQuote && popoverPos ? (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={labels.placeholder}
          data-testid="transcript-comment-popover"
          onPointerDown={(event) => {
            if (event.pointerType !== "mouse") event.stopPropagation()
          }}
          onContextMenu={(event) => event.stopPropagation()}
          style={{
            left: popoverPos.x,
            top: popoverPos.y,
            transform: `translate(-50%, ${popoverPos.below ? "0" : "-100%"})`,
          }}
          className="pointer-events-auto absolute z-30 max-w-[calc(100%-1rem)]"
        >
          <SelectionCommentCard
            key={activeQuote.id}
            initialComment={activeQuote.comment ?? ""}
            labels={labels}
            disabled={disabled}
            onDraftChange={(text) => {
              pendingDraftRef.current = { id: activeQuote.id, text }
            }}
            onCancel={() => {
              pendingDraftRef.current = null
              onActiveQuoteChange(null)
            }}
            onSave={(comment) => {
              pendingDraftRef.current = null
              onSaveComment(activeQuote.id, comment)
              onActiveQuoteChange(null)
            }}
            onDelete={() => {
              pendingDraftRef.current = null
              onRemoveQuote(activeQuote.id)
              onActiveQuoteChange(null)
            }}
          />
        </div>
      ) : null}
    </div>
  )
}
