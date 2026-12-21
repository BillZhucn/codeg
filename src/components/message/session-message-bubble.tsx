"use client"

import { memo, useContext, useMemo } from "react"
import { Send } from "lucide-react"
import { useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { MessageResponse } from "@/components/ai-elements/message"
import { SessionLinkButton } from "@/components/ai-elements/session-link-button"
import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  linkifyBareCodegSessionUris,
  type ParsedSessionMessageEnvelope,
} from "@/lib/session-message-envelope"

interface SessionMessageBubbleProps {
  envelope: ParsedSessionMessageEnvelope
}

/**
 * Renders an incoming cross-session message (`send_session_message`) with a
 * clickable sender session header and a static Markdown body, hiding the
 * machine-only reply hint while preserving the underlying wire transcript.
 */
export const SessionMessageBubble = memo(function SessionMessageBubble({
  envelope,
}: SessionMessageBubbleProps) {
  const t = useTranslations("Folder.chat.messageList")
  const openSession = useContext(SessionLinkOpenerContext)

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

  const formattedBody = useMemo(
    () => linkifyBareCodegSessionUris(envelope.body),
    [envelope.body]
  )

  return (
    <div data-testid="session-message-bubble" className="min-w-0">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-foreground/10 pb-1.5 text-xs text-muted-foreground">
        <Send className="size-3 shrink-0" aria-hidden="true" />
        {envelope.sessionId != null && reference ? (
          <>
            <span>{t("fromSession")}</span>
            {openSession ? (
              <SessionLinkButton
                reference={reference}
                sessionId={envelope.sessionId}
                openSession={openSession}
              />
            ) : (
              <ReferenceBadge data={reference} openable />
            )}
          </>
        ) : (
          <span>{t("fromAnotherSession")}</span>
        )}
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
      </div>
      {formattedBody.length > 0 ? (
        <div className="min-w-0 break-words text-sm">
          <MessageResponse
            className="size-auto text-sm"
            mode="static"
            parseIncompleteMarkdown={false}
          >
            {formattedBody}
          </MessageResponse>
        </div>
      ) : null}
    </div>
  )
})
