"use client"

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AppWindow,
  Clock3,
  Eye,
  Loader2,
  MousePointer2,
  Monitor,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  BlockingCardCollapseButton,
  useBlockingCardCollapse,
} from "@/components/chat/blocking-card-collapse"
import { resolveComputerAccess } from "@/lib/computer/access-requests"
import { getAgentLabel } from "@/lib/custom-agents"
import type {
  ComputerAccessRequest,
  GrantAudience,
  GrantLevel,
} from "@/lib/computer/types"
import { cn } from "@/lib/utils"

/** This card is keyed by the host's request id. The agent provides a reason,
 * never a scope, a pre-approved answer, or executable Markdown. */
export function ComputerAccessCard({
  request,
}: {
  request: ComputerAccessRequest
}) {
  const t = useTranslations("ComputerUse.access")
  const tc = useTranslations("ComputerUse")
  const [audience, setAudience] = useState<GrantAudience["kind"]>("session")
  const [expiresMinutes, setExpiresMinutes] = useState<number | null>(null)
  const [sending, setSending] = useState<GrantLevel | null>(null)
  const [error, setError] = useState(false)
  const inFlight = useRef(false)
  const locked = sending !== null
  const collapse = useBlockingCardCollapse(request.id, { locked })
  const Icon = request.wholeApp ? AppWindow : Monitor
  const title = t(request.level, {
    agent: getAgentLabel(request.agent),
    app: request.appName || tc("picker.unnamedApp"),
  })
  const decide = async (level: GrantLevel) => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(level)
    setError(false)
    try {
      await resolveComputerAccess({
        id: request.id,
        level,
        audience,
        expiresMinutes,
      })
      // A successful answer stays locked until the pending list removes it.
    } catch {
      setError(true)
      inFlight.current = false
      setSending(null)
    }
  }

  return (
    <div
      role="group"
      aria-label={title}
      className="w-full rounded-xl border border-border bg-card px-3.5 py-3 text-sm text-card-foreground"
    >
      <div className="flex items-center gap-2 font-medium">
        <Icon className="size-4 shrink-0 text-violet-600 dark:text-violet-400" />
        <span
          className={cn(
            "min-w-0 [overflow-wrap:anywhere]",
            collapse.collapsed && "truncate"
          )}
        >
          {title}
        </span>
        <BlockingCardCollapseButton collapse={collapse} className="ms-auto" />
      </div>
      <div
        id={collapse.bodyId}
        hidden={collapse.collapsed}
        className="space-y-3"
      >
        <div className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          <bdi>
            {request.title || tc("picker.untitled")} · {request.targetId}
          </bdi>
          {request.folderId != null && (
            <bdi className="block">
              {request.folderName && `${request.folderName} · `}
              {t("oneProject", { id: String(request.folderId) })}
            </bdi>
          )}
          {request.wholeApp && (
            <span className="mt-1 block font-medium text-foreground">
              {t("wholeApp")}
            </span>
          )}
        </div>
        <p
          dir="auto"
          className="max-h-28 overflow-auto rounded-lg bg-muted/60 px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {request.reason}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label={t("audience")}
            className="flex flex-wrap gap-0.5 rounded-xl bg-muted/70 p-0.5"
          >
            {(["session", "project", "global"] as const).map((scope) =>
              scope === "project" && request.folderId == null ? null : (
                <button
                  key={scope}
                  type="button"
                  aria-pressed={audience === scope}
                  disabled={locked}
                  className="rounded-[0.625rem] px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                  onClick={() => setAudience(scope)}
                >
                  {t(scope)}
                </button>
              )
            )}
          </div>
          <label className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Clock3 className="size-3.5 shrink-0" />
            <select
              className="h-8 min-w-0 rounded-md border border-input bg-background px-1.5 text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              aria-label={t("duration")}
              disabled={locked}
              value={expiresMinutes ?? ""}
              onChange={(e) =>
                setExpiresMinutes(
                  e.target.value ? Number(e.target.value) : null
                )
              }
            >
              <option value="">
                {t(audience === "session" ? "disconnect" : "default")}
              </option>
              {[15, 60].map((minutes) => (
                <option key={minutes} value={minutes}>
                  {t("minutes", { minutes })}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          {audience !== "session" && (
            <strong className="font-medium text-amber-700 dark:text-amber-400">
              {t(audience === "global" ? "globalHint" : "projectHint")}{" "}
            </strong>
          )}
          {t("limits")}
        </p>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {t("error")}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="me-auto"
            disabled={locked}
            onClick={() => void decide("none")}
          >
            {sending === "none" && <Loader2 className="animate-spin" />}
            {t("deny")}
          </Button>
          <Button
            type="button"
            variant={request.level === "read" ? "default" : "outline"}
            size="sm"
            disabled={locked}
            onClick={() => void decide("read")}
          >
            {sending === "read" ? (
              <Loader2 className="animate-spin" />
            ) : (
              <Eye />
            )}
            {tc("level.readLong")}
          </Button>
          {request.level === "control" && (
            <Button
              type="button"
              size="sm"
              disabled={locked}
              onClick={() => void decide("control")}
            >
              {sending === "control" ? (
                <Loader2 className="animate-spin" />
              ) : (
                <MousePointer2 />
              )}
              {tc("level.controlLong")}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
