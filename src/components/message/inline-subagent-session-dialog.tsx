"use client"

/**
 * Side-panel viewer for an inline sub-agent tool call (such as Claude Code's
 * `Agent` / `Task`, Cursor's `task`, or OpenCode's `subagent`) whose activity
 * and final report live on the parent transcript's tool-call part rather than
 * in a standalone child session file on disk.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { Loader2 } from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { MessageResponse } from "@/components/ai-elements/message"
import { ContentPartsRenderer } from "@/components/message/content-parts-renderer"
import { useAgentCallModel } from "@/components/message/use-agent-call-model"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import type {
  AdaptedContentPart,
  AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"
import { unwrapWholeFence } from "@/lib/fenced-text"
import type { AgentType } from "@/lib/types"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  part: AdaptedToolCallPart
  agentType: AgentType
}

export function InlineSubagentSessionDialog({
  open,
  onOpenChange,
  part,
  agentType,
}: Props) {
  const t = useTranslations("Folder.chat.contentParts")
  const tBg = useTranslations("Folder.chat.backgroundTasks")
  useHistoryBackDismiss(open, () => onOpenChange(false))

  const m = useAgentCallModel(part)
  const live = m.isRunning || m.isLiveBackgroundLaunch || m.outcomeBackground

  const childParts = useMemo<AdaptedContentPart[]>(() => {
    const parts: AdaptedContentPart[] = []
    if (m.hasTimeline) {
      m.transcript.forEach((entry, at) => {
        if (entry.type === "tool_call") {
          const call = m.adaptedToolCalls[entry.childIndex]
          if (call) parts.push(call)
        } else if (entry.type === "thinking") {
          if (entry.text.trim()) {
            parts.push({
              type: "reasoning",
              content: entry.text,
              isStreaming: m.isRunning && at === m.transcript.length - 1,
            })
          }
        } else if (entry.text.trim()) {
          parts.push({ type: "text", text: entry.text })
        }
      })
    } else {
      parts.push(...m.adaptedToolCalls)
    }
    return parts
  }, [m.hasTimeline, m.transcript, m.adaptedToolCalls, m.isRunning])

  const output = m.backgroundLifecycle
    ? m.backgroundLifecycle.result
    : ((m.taskOutcome || m.isLiveBackgroundLaunch ? null : part.output) ?? null)

  const prompt = m.prompt?.trim() || null
  const subtitle = [m.subagentType, m.description, m.model, m.effort]
    .filter(Boolean)
    .join(" · ")
  const hasErrorText = Boolean(
    (m.isError && part.errorText) || (m.outcomeError && !m.isError)
  )
  const hasRecovered = Boolean(
    m.isError &&
    m.agentStats?.status === "completed" &&
    m.agentStats.recovered_result
  )
  const hasPendingNote = Boolean(
    m.backgroundLifecycle && !m.isError && !m.backgroundSettled
  )
  const hasSummary = Boolean(m.backgroundLifecycle?.summary && !m.isError)
  const hasBody =
    prompt !== null ||
    childParts.length > 0 ||
    Boolean(output && !m.isError) ||
    hasErrorText ||
    hasRecovered ||
    hasPendingNote ||
    hasSummary

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent
        closeButtonClassName="top-2.5 right-3"
        className={SIDE_PANEL_CONTENT_CLASS}
      >
        <DrawerTitle className="sr-only">{t("agentSessionTitle")}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("agentSessionTitle")}
        </DrawerDescription>

        <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 pr-12">
          <AgentIcon agentType={agentType} className="size-4 shrink-0" />
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium">
              {m.title || t("agentSessionTitle")}
            </span>
            {subtitle ? (
              <span className="truncate text-xs text-muted-foreground">
                {subtitle}
              </span>
            ) : null}
          </div>
          {live ? (
            <Loader2
              aria-hidden
              className="ml-auto size-3.5 shrink-0 animate-spin text-muted-foreground"
            />
          ) : null}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-anchor:none]">
          {hasBody ? (
            <div className="flex flex-col gap-4">
              {prompt ? (
                <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
                  <div className="prose prose-sm dark:prose-invert max-w-none text-sm [&_ol]:list-inside [&_ul]:list-inside">
                    <MessageResponse>{prompt}</MessageResponse>
                  </div>
                </div>
              ) : null}
              {childParts.length > 0 ? (
                <ContentPartsRenderer parts={childParts} role="assistant" />
              ) : null}
              {m.isError && part.errorText ? (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 font-mono text-xs text-destructive">
                  {unwrapWholeFence(part.errorText)}
                </pre>
              ) : null}
              {m.outcomeError && !m.isError ? (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 font-mono text-xs text-destructive">
                  {m.outcomeError}
                </pre>
              ) : null}
              {hasRecovered && m.agentStats?.recovered_result ? (
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">
                    {t("agentRecoveredNote")}
                  </p>
                  <div className="prose prose-sm dark:prose-invert max-w-none text-sm">
                    <MessageResponse>
                      {m.agentStats.recovered_result}
                    </MessageResponse>
                  </div>
                </div>
              ) : null}
              {hasPendingNote ? (
                <p className="text-xs text-muted-foreground">
                  {tBg("cardResultPending")}
                </p>
              ) : null}
              {hasSummary && m.backgroundLifecycle?.summary ? (
                <p dir="auto" className="text-xs text-muted-foreground">
                  {m.backgroundLifecycle.summary}
                </p>
              ) : null}
              {output && !m.isError ? (
                <div className="prose prose-sm dark:prose-invert max-w-none text-sm [&_ol]:list-inside [&_ul]:list-inside">
                  <MessageResponse>{output}</MessageResponse>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("agentSessionEmpty")}
            </p>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
