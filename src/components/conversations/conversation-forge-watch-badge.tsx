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

import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { cancelSessionForgeWatch, listSessionForgeWatches } from "@/lib/api"
import { subscribe } from "@/lib/platform"
import {
  FORGE_WATCH_CHANGED_EVENT,
  type ForgeWatchChangedPayload,
  type ForgeWatchSummary,
} from "@/lib/types"
import { toErrorMessage } from "@/lib/app-error"

interface ConversationForgeWatchBadgeProps {
  conversationId: number | null
}

function activeOnly(list: ForgeWatchSummary[] | undefined): ForgeWatchSummary[] {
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
        // eslint-disable-next-line react-hooks/set-state-in-effect -- clears state when detached from a conversation
        setWatches([])
        return
      }
      let cancelled = false
      if (typeof listSessionForgeWatches !== "function") {
        Promise.resolve().then(() => {
          if (!cancelled) {
            setWatches([])
          }
        })
        return () => {
          cancelled = true
        }
      }
      Promise.resolve()
        .then(() => listSessionForgeWatches(conversationId))
        .then((rows) => {
          if (!cancelled) {
            setWatches(activeOnly(rows))
          }
        })
        .catch(() => {
          if (!cancelled) {
            setWatches([])
          }
        })
      return () => {
        cancelled = true
      }
    }, [conversationId])

    useEffect(() => {
      if (conversationId == null || typeof subscribe !== "function") return
      let disposed = false
      let unsubscribe: (() => void) | undefined
      Promise.resolve(
        subscribe<ForgeWatchChangedPayload>(
          FORGE_WATCH_CHANGED_EVENT,
          (payload) => {
            if (payload?.conversation_id === conversationId) {
              setWatches(activeOnly(payload.watches))
            }
          }
        )
      )
        .then((fn) => {
          if (typeof fn !== "function") return
          if (disposed) fn()
          else unsubscribe = fn
        })
        .catch(() => {})
      return () => {
        disposed = true
        unsubscribe?.()
      }
    }, [conversationId])

    const handleStop = useCallback(
      async (watchId: string) => {
        const snapshot = watches
        setStoppingIds((prev) => ({ ...prev, [watchId]: true }))
        setWatches((prev) => prev.filter((w) => w.watch_id !== watchId))
        try {
          await cancelSessionForgeWatch(watchId)
        } catch (err) {
          setWatches(snapshot)
          toast.error(t("stopFailed", { detail: toErrorMessage(err) }))
        } finally {
          setStoppingIds((prev) => {
            const next = { ...prev }
            delete next[watchId]
            return next
          })
        }
      },
      [watches, t]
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
        <PopoverContent align="end" className="w-80 p-2">
          <div className="mb-1.5 px-1.5 text-xs font-medium text-muted-foreground">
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
                          <a
                            href={watch.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-w-0 items-center gap-1 truncate hover:underline"
                            title={t("openExternal")}
                          >
                            <span className="truncate">{target}</span>
                            <ExternalLink
                              className="h-3 w-3 shrink-0 opacity-70"
                              aria-hidden
                            />
                          </a>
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
                      <AlertTriangle
                        className="h-3 w-3 shrink-0"
                        aria-hidden
                      />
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
