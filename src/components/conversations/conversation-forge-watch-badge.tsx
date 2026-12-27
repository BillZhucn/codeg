"use client"

import { memo, useCallback, useEffect, useState } from "react"
import {
  AlertTriangle,
  ExternalLink,
  GitPullRequest,
  PlayCircle,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { cancelSessionForgeWatch, listSessionForgeWatches } from "@/lib/api"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  FORGE_WATCH_CHANGED_EVENT,
  type ForgeWatchChangedPayload,
  type ForgeWatchSummary,
} from "@/lib/types"
import { toErrorMessage } from "@/lib/app-error"
import { useForgeWatchStore } from "@/stores/forge-watch-store"

interface ConversationForgeWatchBadgeProps {
  conversationId: number | null
}

function activeOnly(
  list: ForgeWatchSummary[] | undefined
): ForgeWatchSummary[] {
  if (!Array.isArray(list)) return []
  return list.filter((w) => w.state === "watching")
}

export const ConversationForgeWatchBadge = memo(
  function ConversationForgeWatchBadge({
    conversationId,
  }: ConversationForgeWatchBadgeProps) {
    const t = useTranslations("Folder.conversation.forgeWatch")
    const [watches, setWatches] = useState<ForgeWatchSummary[]>([])
    const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({})

    useEffect(() => {
      if (conversationId == null) {
        setWatches([])
        return
      }
      let cancelled = false
      let fetchGeneration = 0
      let unsubscribe: (() => void) | undefined
      let unlistenReconnect: (() => void) | null | undefined

      const fetchWatches = () => {
        const gen = ++fetchGeneration
        Promise.resolve()
          .then(() =>
            typeof listSessionForgeWatches === "function"
              ? listSessionForgeWatches(conversationId)
              : undefined
          )
          .then((rows) => {
            if (!cancelled && gen === fetchGeneration && Array.isArray(rows)) {
              const active = activeOnly(rows)
              setWatches(active)
              useForgeWatchStore
                .getState()
                .setConversationWatches(conversationId, active)
            } else if (!cancelled && gen === fetchGeneration && rows == null) {
              setWatches([])
            }
          })
          .catch(() => {
            if (!cancelled && gen === fetchGeneration) {
              setWatches([])
            }
          })
      }

      fetchWatches()

      if (typeof subscribe === "function") {
        Promise.resolve(
          subscribe<ForgeWatchChangedPayload>(
            FORGE_WATCH_CHANGED_EVENT,
            (payload) => {
              if (payload?.conversation_id === conversationId) {
                fetchGeneration += 1
                const active = activeOnly(payload.watches)
                setWatches(active)
                useForgeWatchStore
                  .getState()
                  .setConversationWatches(conversationId, active)
              }
            }
          )
        )
          .then((fn) => {
            if (typeof fn !== "function") return
            if (cancelled) fn()
            else unsubscribe = fn
          })
          .catch(() => {})
      }

      try {
        if (typeof onTransportReconnect === "function") {
          unlistenReconnect = onTransportReconnect(() => {
            if (!cancelled) {
              fetchWatches()
            }
          })
        }
      } catch {
        // Ignore partial platform mocks in isolated component tests.
      }

      return () => {
        cancelled = true
        unsubscribe?.()
        unlistenReconnect?.()
      }
    }, [conversationId])

    const handleStop = useCallback(
      async (watchId: string) => {
        const snapshot = watches
        const remaining = watches.filter((w) => w.watch_id !== watchId)
        setStoppingIds((prev) => ({ ...prev, [watchId]: true }))
        setWatches(remaining)
        if (conversationId != null) {
          useForgeWatchStore
            .getState()
            .setConversationWatches(conversationId, remaining)
        }
        try {
          await cancelSessionForgeWatch(watchId)
        } catch (err) {
          setWatches(snapshot)
          if (conversationId != null) {
            useForgeWatchStore
              .getState()
              .setConversationWatches(conversationId, snapshot)
          }
          toast.error(t("stopFailed", { detail: toErrorMessage(err) }))
        } finally {
          setStoppingIds((prev) => {
            const next = { ...prev }
            delete next[watchId]
            return next
          })
        }
      },
      [conversationId, watches, t]
    )

    if (conversationId == null || watches.length === 0) {
      return null
    }

    const first = watches[0]
    const isSingle = watches.length === 1
    const label = isSingle
      ? first.kind === "pull_request"
        ? t("watchingPr", { number: first.number_or_run_id })
        : t("watchingAction", { id: first.number_or_run_id })
      : t("watchingCount", { count: watches.length })

    const TriggerIcon =
      isSingle && first.kind === "workflow_run" ? PlayCircle : GitPullRequest

    return (
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="mr-1 inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 text-xs font-medium text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
            aria-label={label}
            title={label}
          >
            <span
              className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500"
              aria-hidden
            />
            <TriggerIcon className="h-3 w-3 shrink-0" aria-hidden />
            <span className="max-w-28 truncate">{label}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 gap-1.5 p-2">
          <div className="px-1.5 text-xs font-medium text-muted-foreground">
            {t("popoverTitle")}
          </div>
          <ul className="space-y-1.5">
            {watches.map((watch) => {
              const Icon =
                watch.kind === "workflow_run" ? PlayCircle : GitPullRequest
              const sigil = watch.provider === "gitlab" ? "!" : "#"
              const target =
                watch.kind === "workflow_run"
                  ? `${watch.owner_repo} #${watch.number_or_run_id}`
                  : `${watch.owner_repo}${sigil}${watch.number_or_run_id}`
              const kindLabel =
                watch.kind === "workflow_run"
                  ? t("workflowRun")
                  : t("pullRequest")
              const stopping = Boolean(stoppingIds[watch.watch_id])

              return (
                <li
                  key={watch.watch_id}
                  className="rounded-md border border-border/60 bg-muted/30 p-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium text-foreground">
                        <Icon
                          className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                          aria-hidden
                        />
                        {watch.url ? (
                          <BrowserLink
                            href={watch.url}
                            className="inline-flex min-w-0 items-center gap-1 truncate hover:underline"
                            title={t("openExternal")}
                          >
                            <span className="truncate">{target}</span>
                            <ExternalLink
                              className="h-3 w-3 shrink-0 opacity-70"
                              aria-hidden
                            />
                          </BrowserLink>
                        ) : (
                          <span className="truncate">{target}</span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        <span>{kindLabel}</span>
                        {watch.phase ? <span> · {watch.phase}</span> : null}
                        {watch.checks_summary ? (
                          <span> · {watch.checks_summary}</span>
                        ) : null}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={stopping}
                      onClick={() => void handleStop(watch.watch_id)}
                      aria-label={t("stopWatching", { target })}
                      title={t("stopWatching", { target })}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </div>
                  {watch.note ? (
                    <div className="mt-1 truncate text-[11px] text-muted-foreground">
                      {t("notePrefix", { note: watch.note })}
                    </div>
                  ) : null}
                  {watch.last_error ? (
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
                      <span className="truncate">
                        {t("errorPrefix", { error: watch.last_error })}
                      </span>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </PopoverContent>
      </Popover>
    )
  }
)
