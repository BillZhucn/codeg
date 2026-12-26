"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  MessageSquare,
  MessageSquareText,
  MoreHorizontal,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"

import {
  SelectionCommentCard,
  type SelectionCommentCardLabels,
} from "@/components/message/selection-comment-popover"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { foldReferenceLinks } from "@/lib/reference-link"
import type { QuoteSelectionAnchor } from "@/lib/selection-quote-anchor"
import { cn } from "@/lib/utils"

export interface ComposerQuoteItem {
  id: string
  text: string
  comment?: string
  anchor?: QuoteSelectionAnchor
}

export interface ComposerQuoteActions {
  addQuote: (
    item: ComposerQuoteItem,
    opts?: { focusComposer?: boolean }
  ) => void
  saveComment: (
    id: string,
    comment: string,
    opts?: { focusComposer?: boolean }
  ) => void
  removeQuote: (id: string) => void
}

export interface ComposerQuoteCommentsBinding {
  activeQuoteId: string | null
  hoveredQuoteId: string | null
  transcriptAnchorVisible: boolean
  onQuotesChange: (quotes: ComposerQuoteItem[]) => void
  onActiveQuoteChange: (id: string | null) => void
  onHoverQuoteChange: (id: string | null) => void
  onRegisterActions?: (actions: ComposerQuoteActions | null) => void
}

interface ComposerQuoteTilesProps {
  quotes: readonly ComposerQuoteItem[]
  onRemove: (id: string) => void
  onSaveComment?: (
    id: string,
    comment: string,
    opts?: { focusComposer?: boolean }
  ) => void
  activeQuoteId?: string | null
  hoveredQuoteId?: string | null
  onActiveQuoteChange?: (id: string | null) => void
  onHoverQuoteChange?: (id: string | null) => void
  /**
   * True when a connected transcript overlay is currently showing the floating
   * comment popover on the highlighted message text itself. When false (no
   * transcript connected, or the quote has no mounted transcript anchor such as
   * after queue-edit / history recall), clicking the chip opens the comment
   * popover right above the chip.
   */
  transcriptPopoverOpen?: boolean
  disabled?: boolean
}

const MAX_COLLAPSED_CHIPS = 2

function singleLinePreview(text: string): string {
  return foldReferenceLinks(text).replace(/\s+/g, " ").trim()
}

function QuoteChip({
  quote,
  isActive,
  isHovered,
  showChipPopover,
  disabled,
  labels,
  removeLabel,
  onActivate,
  onHoverChange,
  onSaveComment,
  onRemove,
  onClosePopover,
}: {
  quote: ComposerQuoteItem
  isActive: boolean
  isHovered: boolean
  showChipPopover: boolean
  disabled: boolean
  labels: SelectionCommentCardLabels
  removeLabel: string
  onActivate: () => void
  onHoverChange?: (hovered: boolean) => void
  onSaveComment?: (comment: string, opts?: { focusComposer?: boolean }) => void
  onRemove: () => void
  onClosePopover: () => void
}) {
  const preview = singleLinePreview(quote.text)
  const hasComment = Boolean(quote.comment?.trim())
  const emphasized = isActive || isHovered
  const quoteCommentRef = useRef(quote.comment)
  const onSaveCommentRef = useRef(onSaveComment)
  useLayoutEffect(() => {
    quoteCommentRef.current = quote.comment
    onSaveCommentRef.current = onSaveComment
  }, [quote.comment, onSaveComment])

  const pendingDraftRef = useRef<string | null>(null)
  const commitPendingIfDirty = useCallback(() => {
    const pending = pendingDraftRef.current
    if (pending == null) return
    pendingDraftRef.current = null
    if (pending.trim() !== (quoteCommentRef.current ?? "").trim()) {
      onSaveCommentRef.current?.(pending, { focusComposer: false })
    }
  }, [])

  useEffect(() => {
    if (!showChipPopover) {
      pendingDraftRef.current = null
      return
    }
    pendingDraftRef.current = quoteCommentRef.current ?? ""
    return () => {
      commitPendingIfDirty()
    }
  }, [showChipPopover, commitPendingIfDirty])

  const chipNode = (
    <div
      data-testid="composer-quote-tile"
      data-composer-quote-chip={quote.id}
      data-has-comment={hasComment ? "true" : undefined}
      onPointerEnter={() => onHoverChange?.(true)}
      onPointerLeave={() => onHoverChange?.(false)}
      className={cn(
        "group/quote-chip inline-flex h-7 max-w-[15.5rem] min-w-0 items-center gap-1 rounded-lg border px-2 text-xs transition-colors duration-150",
        emphasized
          ? "border-[#0285ff]/55 bg-[#0285ff]/10 text-foreground"
          : "border-border/65 bg-foreground/[0.045] text-foreground/85 hover:bg-foreground/[0.08]"
      )}
    >
      <button
        type="button"
        data-testid="composer-quote-chip-button"
        aria-expanded={isActive}
        title={hasComment ? `${preview}\n↳ ${quote.comment!.trim()}` : preview}
        onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {hasComment ? (
          <MessageSquareText
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[#0285ff] dark:text-sky-400"
          />
        ) : (
          <MessageSquare
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">{preview}</span>
      </button>
      <button
        type="button"
        data-testid="composer-quote-remove"
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation()
          onRemove()
        }}
        title={removeLabel}
        aria-label={removeLabel}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/80 outline-none transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        <X aria-hidden="true" className="size-3" />
      </button>
    </div>
  )

  if (!onSaveComment) return chipNode

  return (
    <Popover
      open={showChipPopover}
      onOpenChange={(open) => {
        if (!open) onClosePopover()
      }}
    >
      <PopoverAnchor asChild>{chipNode}</PopoverAnchor>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-auto border-0 bg-transparent p-0 shadow-none"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <SelectionCommentCard
          key={quote.id}
          initialComment={quote.comment ?? ""}
          labels={labels}
          disabled={disabled}
          onDraftChange={(text) => {
            pendingDraftRef.current = text
          }}
          onCancel={() => {
            pendingDraftRef.current = null
            onClosePopover()
          }}
          onSave={(comment) => {
            pendingDraftRef.current = null
            onSaveComment(comment)
            onClosePopover()
          }}
          onDelete={() => {
            pendingDraftRef.current = null
            onRemove()
            onClosePopover()
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Codex-style compact horizontal quote/comment chips shown in the composer
 * frame's `"quote"` row above the editor (P2). Clicking a chip opens or focuses
 * its "添加可选评论..." editor (on the transcript selection when visible, or
 * directly above the chip otherwise); `...` expands overflow chips when more
 * than two selections are attached.
 */
export function ComposerQuoteTiles({
  quotes,
  onRemove,
  onSaveComment,
  activeQuoteId: controlledActiveId,
  hoveredQuoteId = null,
  onActiveQuoteChange,
  onHoverQuoteChange,
  transcriptPopoverOpen = false,
  disabled = false,
}: ComposerQuoteTilesProps) {
  const t = useTranslations("Folder.chat.messageInput")
  const [showAll, setShowAll] = useState(false)
  const [uncontrolledActiveId, setUncontrolledActiveId] = useState<
    string | null
  >(null)

  if (quotes.length === 0) return null

  const activeQuoteId =
    controlledActiveId !== undefined ? controlledActiveId : uncontrolledActiveId
  const setActiveId = (next: string | null) => {
    if (controlledActiveId === undefined) {
      setUncontrolledActiveId(next)
    }
    onActiveQuoteChange?.(next)
  }

  const hasOverflow = quotes.length > MAX_COLLAPSED_CHIPS
  const activeIndex = activeQuoteId
    ? quotes.findIndex((q) => q.id === activeQuoteId)
    : -1
  const effectiveExpanded =
    showAll || (hasOverflow && activeIndex >= MAX_COLLAPSED_CHIPS)
  const visibleQuotes =
    hasOverflow && !effectiveExpanded
      ? quotes.slice(0, MAX_COLLAPSED_CHIPS)
      : quotes
  const hiddenCount = Math.max(0, quotes.length - visibleQuotes.length)

  const labels: SelectionCommentCardLabels = {
    placeholder: t("commentPlaceholder"),
    cancel: t("cancel"),
    save: t("saveQuoteComment"),
    remove: t("removeQuote"),
  }

  return (
    <div
      data-testid="composer-quote-tiles"
      className={cn(
        "flex min-w-0 items-center gap-1.5 ps-2.25 pt-1",
        effectiveExpanded
          ? "max-h-28 flex-wrap overflow-y-auto"
          : "overflow-hidden"
      )}
    >
      {visibleQuotes.map((quote) => {
        const isActive = quote.id === activeQuoteId
        const showChipPopover = isActive && !transcriptPopoverOpen
        return (
          <QuoteChip
            key={quote.id}
            quote={quote}
            isActive={isActive}
            isHovered={quote.id === hoveredQuoteId}
            showChipPopover={showChipPopover}
            disabled={disabled}
            labels={labels}
            removeLabel={t("removeQuote")}
            onActivate={() => setActiveId(isActive ? null : quote.id)}
            onHoverChange={(hovered) =>
              onHoverQuoteChange?.(hovered ? quote.id : null)
            }
            onSaveComment={
              onSaveComment
                ? (comment, opts) =>
                    opts
                      ? onSaveComment(quote.id, comment, opts)
                      : onSaveComment(quote.id, comment)
                : undefined
            }
            onRemove={() => onRemove(quote.id)}
            onClosePopover={() => {
              if (activeQuoteId === quote.id) setActiveId(null)
            }}
          />
        )
      })}
      {hasOverflow ? (
        <button
          type="button"
          data-testid="composer-quote-overflow"
          aria-expanded={effectiveExpanded}
          aria-label={
            effectiveExpanded
              ? t("collapseQuote")
              : t("moreQuotes", { count: hiddenCount })
          }
          title={
            effectiveExpanded
              ? t("collapseQuote")
              : t("moreQuotes", { count: hiddenCount })
          }
          onClick={() => {
            if (
              effectiveExpanded &&
              !showAll &&
              activeIndex >= MAX_COLLAPSED_CHIPS
            ) {
              setActiveId(null)
            }
            setShowAll((prev) => !prev)
          }}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border/65 bg-foreground/[0.045] px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontal aria-hidden="true" className="size-3.5" />
          {!effectiveExpanded && hiddenCount > 0 ? (
            <span className="text-2xs font-medium tabular-nums">
              +{hiddenCount}
            </span>
          ) : null}
        </button>
      ) : null}
    </div>
  )
}
