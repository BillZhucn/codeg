"use client"

import { useState } from "react"
import { ChevronDown, CornerDownRight, X } from "lucide-react"
import { useTranslations } from "next-intl"

import { foldReferenceLinks } from "@/lib/reference-link"
import { cn } from "@/lib/utils"

export interface ComposerQuoteItem {
  id: string
  text: string
}

interface ComposerQuoteTilesProps {
  quotes: readonly ComposerQuoteItem[]
  onRemove: (id: string) => void
  disabled?: boolean
}

const MAX_COLLAPSED_LINES = 2
const MAX_COLLAPSED_CHARS = 140

function QuoteTile({
  quote,
  onRemove,
  disabled,
}: {
  quote: ComposerQuoteItem
  onRemove: (id: string) => void
  disabled: boolean
}) {
  const t = useTranslations("Folder.chat.messageInput")
  const [expanded, setExpanded] = useState(false)
  const preview = foldReferenceLinks(quote.text)
  const lineCount = quote.text.split("\n").length
  const isLong =
    lineCount > MAX_COLLAPSED_LINES || preview.length > MAX_COLLAPSED_CHARS

  return (
    <div
      data-testid="composer-quote-tile"
      className="flex min-w-0 items-start gap-1.5 rounded-md border-s-2 border-primary/45 bg-foreground/[0.045] py-1 ps-2 pe-1 text-xs leading-snug"
    >
      <CornerDownRight
        aria-hidden="true"
        className="mt-0.5 size-3 shrink-0 text-muted-foreground"
      />
      {isLong ? (
        <button
          type="button"
          data-testid="composer-quote-toggle"
          aria-expanded={expanded}
          aria-label={expanded ? t("collapseQuote") : t("expandQuote")}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-start gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className={cn(
              "min-w-0 flex-1 break-words",
              expanded
                ? "block max-h-28 overflow-y-auto whitespace-pre-wrap text-foreground/85"
                : "line-clamp-2 text-muted-foreground"
            )}
          >
            {preview}
          </span>
          <span className="flex shrink-0 items-center gap-0.5 pt-px text-2xs text-muted-foreground tabular-nums">
            {!expanded && lineCount > MAX_COLLAPSED_LINES && (
              <span>{t("quoteLines", { count: lineCount })}</span>
            )}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3 motion-safe:transition-transform",
                expanded && "rotate-180"
              )}
            />
          </span>
        </button>
      ) : (
        <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground">
          {preview}
        </span>
      )}
      <button
        type="button"
        data-testid="composer-quote-remove"
        disabled={disabled}
        onClick={() => onRemove(quote.id)}
        title={t("removeQuote")}
        aria-label={t("removeQuote")}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  )
}

/**
 * Codex-style compact quote tiles shown in the composer frame's `"quote"` row
 * above the editor. Quoted passages stay out of the text editor so long quotes
 * never crowd the user's input; they serialize back to `> ...` Markdown at send
 * time.
 */
export function ComposerQuoteTiles({
  quotes,
  onRemove,
  disabled = false,
}: ComposerQuoteTilesProps) {
  if (quotes.length === 0) return null
  return (
    <div
      data-testid="composer-quote-tiles"
      className="flex max-h-36 flex-col gap-1 overflow-y-auto overscroll-contain"
    >
      {quotes.map((quote) => (
        <QuoteTile
          key={quote.id}
          quote={quote}
          onRemove={onRemove}
          disabled={disabled}
        />
      ))}
    </div>
  )
}
