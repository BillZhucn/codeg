"use client"

/**
 * Inline-start overlay listing the native ACP sub-agents started in the LAST
 * agent reply (for transcripts with no Session Details side panel, e.g. a
 * canvas card or a read-only drawer). Delegated Codeg sessions are real
 * sessions and are not listed here.
 */

import { memo, useState } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, ChevronDownIcon } from "lucide-react"

import { CollapsedOverlayChip } from "@/components/chat/collapsed-overlay-chip"
import { SubAgentItemRow } from "@/components/message/conversation-message-nav"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  subAgentItemKey,
  type SessionSubAgentItem,
} from "@/lib/session-subagents"

interface SubAgentOverlayProps {
  /** Native ACP sub-agents extracted from the last assistant reply. */
  subAgents: readonly SessionSubAgentItem[]
  /** Stable key for the current "last assistant reply": collapse/expand state
   *  is remembered per key. */
  overlayKey?: string | null
  /** Collapsed by default, matching the plan overlay. */
  defaultExpanded?: boolean
}

export const SubAgentOverlay = memo(function SubAgentOverlay({
  subAgents,
  overlayKey,
  defaultExpanded = false,
}: SubAgentOverlayProps) {
  const t = useTranslations("Folder.chat.subAgentOverlay")
  const stateKey = overlayKey ?? "__subagents__default__"
  const [collapsedByKey, setCollapsedByKey] = useState<Record<string, boolean>>(
    {}
  )

  const count = subAgents.length
  if (count === 0) {
    return null
  }

  const userCollapsed = collapsedByKey[stateKey]
  const isExpanded =
    userCollapsed !== undefined ? !userCollapsed : defaultExpanded

  if (!isExpanded) {
    return (
      <CollapsedOverlayChip
        icon={<BotIcon className="size-3" />}
        summary={t("collapsedSummary", { count })}
        onClick={() =>
          setCollapsedByKey((prev) => ({ ...prev, [stateKey]: false }))
        }
      />
    )
  }

  return (
    <div className="pointer-events-none flex max-w-[min(22rem,calc(100%-2rem))]">
      <div className="pointer-events-auto w-72 max-w-full rounded-xl border bg-card/60 shadow-lg backdrop-blur transition-colors hover:bg-card/95 supports-[backdrop-filter]:bg-card/50 supports-[backdrop-filter]:hover:bg-card/85">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <BotIcon className="h-4 w-4 text-muted-foreground" />
            <span className="truncate text-sm font-medium">{t("title")}</span>
            <Badge variant="secondary" className="h-5">
              {count}
            </Badge>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("collapseAria")}
            onClick={() =>
              setCollapsedByKey((prev) => ({ ...prev, [stateKey]: true }))
            }
          >
            <ChevronDownIcon className="h-4 w-4" />
          </Button>
        </div>

        <div className="max-h-96 space-y-1 overflow-y-auto p-2">
          {subAgents.map((item) => (
            <SubAgentItemRow key={subAgentItemKey(item)} item={item} />
          ))}
        </div>
      </div>
    </div>
  )
})
