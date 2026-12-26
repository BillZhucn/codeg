"use client"

import { memo, useCallback, useContext, useEffect, useState } from "react"
import { ArrowRight, ArrowRightLeft } from "lucide-react"
import { useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import {
  getConversationHandoffs,
  type ConversationHandoffLinkInfo,
  type ConversationHandoffTrail,
} from "@/lib/portable-handoff-api"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import { cn } from "@/lib/utils"

export const CONVERSATION_HANDOFF_CHANGED_EVENT =
  "conversation-handoff://changed"

interface ConversationHandoffChangedPayload {
  sourceConversationId: number
  targetConversationId: number
}

export function useConversationHandoffTrail(
  conversationId: number | null | undefined,
  enabled = true
): ConversationHandoffTrail | null {
  const [record, setRecord] = useState<{
    id: number
    trail: ConversationHandoffTrail
  } | null>(null)

  useEffect(() => {
    if (!enabled || conversationId == null || conversationId <= 0) {
      return
    }
    let cancelled = false
    let unlisten: (() => void) | undefined

    const load = () => {
      getConversationHandoffs(conversationId)
        .then((trail) => {
          if (!cancelled && trail) {
            setRecord({ id: conversationId, trail })
          }
        })
        .catch(() => {
          /* ignore transient read error */
        })
    }

    load()

    void (async () => {
      try {
        const dispose = await subscribe<ConversationHandoffChangedPayload>(
          CONVERSATION_HANDOFF_CHANGED_EVENT,
          (evt) => {
            if (
              evt.sourceConversationId === conversationId ||
              evt.targetConversationId === conversationId
            ) {
              load()
            }
          }
        )
        if (cancelled) {
          dispose()
          return
        }
        unlisten = dispose
      } catch {
        /* ignore when transport has no live event channel */
      }
    })()

    let offReconnect: (() => void) | null | undefined
    try {
      offReconnect = onTransportReconnect(() => {
        if (!cancelled) load()
      })
    } catch {
      /* ignore when transport is uninitialized in standalone unit tests */
    }

    return () => {
      cancelled = true
      unlisten?.()
      offReconnect?.()
    }
  }, [conversationId, enabled])

  if (conversationId == null || record?.id !== conversationId) return null
  return record.trail
}

function HandoffJumpChip({
  link,
  untitledLabel,
  onActivated,
}: {
  link: ConversationHandoffLinkInfo
  untitledLabel: string
  onActivated?: () => void
}) {
  const openSession = useContext(SessionLinkOpenerContext)
  const displayTitle =
    formatConversationTitle(link.title ?? "") || untitledLabel
  const agentLabel = getAgentLabel(link.agentType)

  const handleClick = useCallback(() => {
    if (!link.available) return
    if (openSession) {
      openSession(link.conversationId)
      onActivated?.()
      return
    }
    if (link.folderId != null) {
      const folderId = link.folderId
      void import("@/stores/tab-store")
        .then((m) => {
          m.useTabStore
            .getState()
            .openTab(
              folderId,
              link.conversationId,
              link.agentType,
              false,
              link.title ?? undefined
            )
        })
        .catch(() => {
          /* ignore */
        })
      onActivated?.()
    }
  }, [link, onActivated, openSession])

  const canJump =
    link.available && (openSession != null || link.folderId != null)

  return (
    <button
      type="button"
      disabled={!canJump}
      onClick={handleClick}
      title={`#${link.conversationId} · ${agentLabel} · ${displayTitle}`}
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border/70 bg-background/80 px-2 py-0.5 text-xs transition-colors",
        canJump
          ? "cursor-pointer text-foreground hover:border-primary/40 hover:bg-accent/50 hover:text-primary"
          : "cursor-default opacity-60"
      )}
    >
      <AgentIcon agentType={link.agentType} className="size-3.5 shrink-0" />
      <span className="shrink-0 font-medium">{agentLabel}</span>
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
        #{link.conversationId}
      </span>
      <span className="min-w-0 truncate text-muted-foreground">
        {displayTitle}
      </span>
      {canJump ? (
        <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
    </button>
  )
}

/**
 * Top banner rendered inside a source conversation after it has been handed off
 * to one or more continuation sessions, offering one-click forward jump chips.
 */
export const ConversationHandoffBanner = memo(
  function ConversationHandoffBanner({
    conversationId,
  }: {
    conversationId: number | null | undefined
  }) {
    const t = useTranslations("Folder.portableHandoff")
    const trail = useConversationHandoffTrail(conversationId)

    if (!trail || trail.outgoing.length === 0) return null

    return (
      <div
        data-testid="conversation-handoff-banner"
        className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-muted/30 px-3 py-1.5 text-xs"
      >
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground">
          <ArrowRightLeft className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t("handedOffTo")}</span>
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {trail.outgoing.map((link) => (
            <HandoffJumpChip
              key={link.conversationId}
              link={link}
              untitledLabel={t("untitled")}
            />
          ))}
        </div>
      </div>
    )
  }
)

/**
 * Bidirectional handoff lineage section rendered inside Session Details.
 */
export function SessionDetailsHandoffSection({
  conversationId,
  active = true,
  onNavigated,
}: {
  conversationId: number
  active?: boolean
  onNavigated?: () => void
}) {
  const t = useTranslations("Folder.portableHandoff")
  const trail = useConversationHandoffTrail(conversationId, active)

  if (!trail || (!trail.incoming && trail.outgoing.length === 0)) {
    return null
  }

  return (
    <section
      data-testid="session-details-handoff-section"
      className="min-w-0 space-y-3 border-t pt-4"
    >
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t("lineageHeading")}
      </h3>
      <div className="space-y-2.5">
        {trail.incoming ? (
          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">
              {t("handedOffFrom")}
            </div>
            <HandoffJumpChip
              link={trail.incoming}
              untitledLabel={t("untitled")}
              onActivated={onNavigated}
            />
          </div>
        ) : null}
        {trail.outgoing.length > 0 ? (
          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">
              {t("handedOffTo")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {trail.outgoing.map((link) => (
                <HandoffJumpChip
                  key={link.conversationId}
                  link={link}
                  untitledLabel={t("untitled")}
                  onActivated={onNavigated}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )
}
