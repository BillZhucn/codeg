"use client"

import { memo, useContext, useMemo, useState } from "react"
import { ArrowRightLeft, ChevronDown, ChevronUp } from "lucide-react"
import { useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { MessageResponse } from "@/components/ai-elements/message"
import { SessionLinkButton } from "@/components/ai-elements/session-link-button"
import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import { getAgentLabel } from "@/lib/custom-agents"
import type { ParsedPortableHandoffEnvelope } from "@/lib/portable-handoff-envelope"
import { linkifyBareCodegSessionUris } from "@/lib/session-message-envelope"

interface PortableHandoffBubbleProps {
  envelope: ParsedPortableHandoffEnvelope
}

/**
 * Renders the initial user turn of a cross-agent portable handoff conversation:
 * shows a clickable source-session badge, a collapsible compacted context
 * packet (collapsed by default so ~16k tokens of context don't flood the
 * screen), and the user's continuation instruction clearly underneath.
 */
export const PortableHandoffBubble = memo(function PortableHandoffBubble({
  envelope,
}: PortableHandoffBubbleProps) {
  const t = useTranslations("Folder.chat.messageList")
  const openSession = useContext(SessionLinkOpenerContext)
  const [expanded, setExpanded] = useState(false)

  const reference = useMemo<ReferenceAttrs | null>(() => {
    if (envelope.sessionId == null) return null
    return {
      refType: "session",
      id: String(envelope.sessionId),
      label: envelope.title
        ? `#${envelope.sessionId} · ${envelope.title}`
        : `#${envelope.sessionId}`,
      uri: `codeg://session/${envelope.sessionId}`,
      meta: envelope.agentType ? { agentType: envelope.agentType } : null,
    }
  }, [envelope.sessionId, envelope.title, envelope.agentType])

  const formattedContext = useMemo(
    () => linkifyBareCodegSessionUris(envelope.contextMarkdown),
    [envelope.contextMarkdown]
  )

  const formattedContinuation = useMemo(
    () => linkifyBareCodegSessionUris(envelope.continuationPrompt),
    [envelope.continuationPrompt]
  )

  return (
    <div data-testid="portable-handoff-bubble" className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-foreground/10 pb-1.5 text-xs text-muted-foreground">
        <ArrowRightLeft className="size-3 shrink-0" aria-hidden="true" />
        <span>{t("handoffFromSession")}</span>
        {envelope.sessionId != null && reference ? (
          openSession ? (
            <SessionLinkButton
              reference={reference}
              sessionId={envelope.sessionId}
              openSession={openSession}
            />
          ) : (
            <ReferenceBadge data={reference} openable />
          )
        ) : null}
        {envelope.agentType != null ? (
          <span className="inline-flex items-center gap-1 rounded bg-background/50 px-1.5 py-0.5 text-[11px] font-medium text-foreground/80">
            <span aria-hidden="true" className="inline-flex shrink-0">
              <AgentIcon
                agentType={envelope.agentType}
                className="size-3 shrink-0"
              />
            </span>
            <span>{getAgentLabel(envelope.agentType)}</span>
          </span>
        ) : null}
        {formattedContext.length > 0 ? (
          <button
            type="button"
            data-testid="portable-handoff-context-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="ms-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground"
          >
            <span>
              {expanded ? t("hideHandoffContext") : t("showHandoffContext")}
            </span>
            {expanded ? (
              <ChevronUp className="size-3 shrink-0" />
            ) : (
              <ChevronDown className="size-3 shrink-0" />
            )}
          </button>
        ) : null}
      </div>

      {expanded && formattedContext.length > 0 ? (
        <div
          data-testid="portable-handoff-context-body"
          className="max-h-80 overflow-y-auto rounded-md border border-foreground/10 bg-background/40 p-2.5 text-xs"
        >
          <MessageResponse
            className="size-auto text-xs"
            mode="static"
            parseIncompleteMarkdown={false}
          >
            {formattedContext}
          </MessageResponse>
        </div>
      ) : null}

      {formattedContinuation.length > 0 ? (
        <div className="min-w-0 break-words text-sm">
          <MessageResponse
            className="size-auto text-sm"
            mode="static"
            parseIncompleteMarkdown={false}
          >
            {formattedContinuation}
          </MessageResponse>
        </div>
      ) : null}
    </div>
  )
})
