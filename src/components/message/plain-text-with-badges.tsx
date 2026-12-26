"use client"

import { memo, useContext, useMemo, useState } from "react"
import { ChevronDown } from "lucide-react"

import { SessionLinkButton } from "@/components/ai-elements/session-link-button"
import {
  parseSessionLinkId,
  SessionLinkOpenerContext,
} from "@/components/ai-elements/session-link-opener"
import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import {
  parseQuoteBlocks,
  quoteBlocksToPlainText,
  type QuoteBlock,
} from "@/lib/message-quote"
import { cn } from "@/lib/utils"

import { FileReferenceActions } from "./file-reference-actions"
import { useKnownInvocations } from "./known-invocations-context"
import { parseUserMessageSegments } from "./user-message-segments"

/**
 * One prose run: literal text with the five built-in reference kinds (file /
 * agent / session / commit / skill) resolved into inline colored badges. A bare
 * `/word`·`$word` is a skill badge only when the transcript's agent offers it
 * ({@link useKnownInvocations}); a path or any other slash word stays text.
 *
 * A fragment, not a wrapping element, so adjacent text and badges share one
 * inline flow and the caller's `whitespace-pre-wrap` collapses nothing.
 */
const TextRun = memo(function TextRun({ text }: { text: string }) {
  const knownInvocations = useKnownInvocations()
  const openSession = useContext(SessionLinkOpenerContext)
  const segments = useMemo(
    () => parseUserMessageSegments(text, { knownInvocations }),
    [text, knownInvocations]
  )
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind !== "reference") {
          return <span key={index}>{segment.text}</span>
        }
        if (segment.attrs.refType === "file" && segment.attrs.uri) {
          // Right-clicking a file badge opens its reveal / copy-path menu. A
          // non-file reference (agent, commit, skill, or non-numeric session)
          // stays a bare badge; numeric session badges open when a workspace
          // session opener is available.
          return (
            <FileReferenceActions key={index} target={segment.attrs.uri}>
              <ReferenceBadge data={segment.attrs} />
            </FileReferenceActions>
          )
        }
        const sessionId = parseSessionLinkId(segment.attrs)
        if (openSession && sessionId != null) {
          return (
            <SessionLinkButton
              key={index}
              reference={segment.attrs}
              sessionId={sessionId}
              openSession={openSession}
            />
          )
        }
        return <ReferenceBadge key={index} data={segment.attrs} openable />
      })}
    </>
  )
})

/**
 * Render one parsed block. A quote nests, so this recurses.
 *
 * The rule is `border-foreground/25`, not `border-border`: a user bubble sits on
 * `bg-secondary` (see `ai-elements/message.tsx`), where `--border` all but
 * disappears. Quoted text keeps the surrounding color rather than going muted —
 * muted on `bg-secondary` washes out, and the rule already marks it as quoted.
 */
export interface PlainTextQuoteLabels {
  showMore: string
  showLess: string
}

const DEFAULT_QUOTE_LABELS: PlainTextQuoteLabels = {
  showMore: "Show more",
  showLess: "Show less",
}

const QUOTE_COLLAPSE_MAX_LINES = 3
const QUOTE_COLLAPSE_MAX_CHARS = 180

function isLongQuoteBlock(
  block: Extract<QuoteBlock, { kind: "quote" }>
): boolean {
  const plain = quoteBlocksToPlainText(block.children)
  return (
    plain.split("\n").length > QUOTE_COLLAPSE_MAX_LINES ||
    plain.length > QUOTE_COLLAPSE_MAX_CHARS
  )
}

function UserMessageQuoteTile({
  block,
  quoteLabels,
}: {
  block: Extract<QuoteBlock, { kind: "quote" }>
  quoteLabels: PlainTextQuoteLabels
}) {
  const collapsible = useMemo(() => isLongQuoteBlock(block), [block])
  const [expanded, setExpanded] = useState(false)
  const children = block.children.map((child, idx) =>
    renderBlock(child, idx, 1, quoteLabels)
  )
  const attachedComment = block.comment?.trim() ? block.comment : null

  const quoteCard = (
    <div
      data-testid="user-message-quote"
      data-quote-collapsed={collapsible && !expanded ? "true" : undefined}
      className={cn(
        "rounded-lg border border-foreground/10 border-s-2 border-s-foreground/35 bg-foreground/[0.045] px-2.5 py-1.5",
        !attachedComment && "my-1.5 first:mt-0 last:mb-0"
      )}
    >
      {collapsible ? (
        <>
          <div className={cn(!expanded && "line-clamp-3 overflow-hidden")}>
            {children}
          </div>
          <button
            type="button"
            data-testid="user-message-quote-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="mt-1 inline-flex items-center gap-0.5 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>
              {expanded ? quoteLabels.showLess : quoteLabels.showMore}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3 motion-safe:transition-transform",
                expanded && "rotate-180"
              )}
            />
          </button>
        </>
      ) : (
        children
      )}
    </div>
  )

  if (!attachedComment) return quoteCard

  return (
    <div
      data-testid="user-message-quote-pair"
      className="my-2 space-y-1.5 first:mt-0 last:mb-0"
    >
      {quoteCard}
      <div
        data-testid="user-message-quote-comment"
        className="whitespace-pre-wrap ps-1 text-sm text-foreground"
      >
        <TextRun text={attachedComment} />
      </div>
    </div>
  )
}

function renderBlock(
  block: QuoteBlock,
  key: number,
  depth: number,
  quoteLabels: PlainTextQuoteLabels
) {
  if (block.kind === "quote") {
    if (depth === 0) {
      return (
        <UserMessageQuoteTile
          key={key}
          block={block}
          quoteLabels={quoteLabels}
        />
      )
    }
    return (
      <div
        key={key}
        data-testid="user-message-quote"
        className="my-1 border-s-2 border-foreground/25 ps-2.5 first:mt-0 last:mb-0"
      >
        {block.children.map((child, idx) =>
          renderBlock(child, idx, depth + 1, quoteLabels)
        )}
      </div>
    )
  }
  return (
    <div key={key} className="whitespace-pre-wrap">
      <TextRun text={block.text} />
    </div>
  )
}

/**
 * Read-only renderer for a USER message's text: plain text with literal line
 * breaks, and the five built-in reference kinds (file / agent / session / commit
 * / skill) shown as inline colored badges. Everything else — including Markdown
 * syntax like `# heading`, `**bold**`, `- item`, code fences — renders VERBATIM.
 *
 * This is the transcript counterpart of the plain-text composer: what the user
 * typed is what they see. Assistant/agent output keeps full Markdown via
 * {@link "@/components/ai-elements/message".MessageResponse} and must NOT use this.
 *
 * The ONE exception is a line-leading `>`, which renders as a quote rule instead
 * of a literal marker ({@link parseQuoteBlocks}) — the transcript's half of the
 * quote action, and the same treatment the composer's `.codeg-quote-marker`
 * decoration gives the draft, so a quote looks the same before and after
 * sending. Markdown rendering is NOT otherwise widened: only `>` is structural.
 *
 * `whitespace-pre-wrap` preserves the sender's newlines (replacing the old
 * `remark-breaks` path); `break-words` keeps long unbroken tokens from
 * overflowing the bubble. `dir="auto"` reads the message in the direction of
 * its own text, like everything else a person typed: an English message in the
 * Arabic interface keeps its full stop at the end.
 */
export const PlainTextWithBadges = memo(function PlainTextWithBadges({
  text,
  className,
  quoteLabels = DEFAULT_QUOTE_LABELS,
}: {
  text: string
  className?: string
  quoteLabels?: PlainTextQuoteLabels
}) {
  const blocks = useMemo(() => parseQuoteBlocks(text), [text])

  // Fast path for the overwhelming majority of messages, which quote nothing:
  // one prose run, rendered by exactly the markup this component always emitted.
  if (blocks.length === 1 && blocks[0].kind === "text") {
    return (
      <div
        className={cn("whitespace-pre-wrap break-words", className)}
        dir="auto"
      >
        <TextRun text={blocks[0].text} />
      </div>
    )
  }

  return (
    <div className={cn("break-words", className)} dir="auto">
      {blocks.map((block, index) => renderBlock(block, index, 0, quoteLabels))}
    </div>
  )
})
