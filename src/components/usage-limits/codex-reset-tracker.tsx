"use client"

import { CalendarClock, ExternalLink, RefreshCw } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import type {
  CodexResetRecord,
  CodexResetSnapshotData,
  CodexResetStatus,
  UsageWindow,
} from "@/lib/types"
import { resetClock, resetPhrase, timeAgo } from "@/lib/usage-limits/format"
import { cn } from "@/lib/utils"

const DAY_MS = 24 * 60 * 60_000

export function didCodexResetSiteUrl(locale: string): string {
  return locale.toLowerCase().startsWith("zh")
    ? "https://didcodexreset.com/zh.html"
    : "https://didcodexreset.com/"
}

export function codexResetDataOf(
  status: CodexResetStatus | null
): CodexResetSnapshotData | null {
  if (!status) return null
  if (status.state.kind === "available") {
    return {
      latest_global: status.state.latest_global,
      latest_banked: status.state.latest_banked,
      next_scheduled: status.state.next_scheduled,
    }
  }
  if (status.state.kind === "unavailable") {
    return status.state.last
  }
  return null
}

export function isPendingScheduledReset(
  record: CodexResetRecord | null | undefined,
  now: number
): record is CodexResetRecord {
  if (!record) return false
  if (record.schedule_state === "pending") return true
  if (!record.effective_at) return false
  const at = Date.parse(record.effective_at)
  return !Number.isNaN(at) && at > now
}

export function pendingScheduledResetOf(
  status: CodexResetStatus | null,
  now: number
): CodexResetRecord | null {
  const next = codexResetDataOf(status)?.next_scheduled ?? null
  return isPendingScheduledReset(next, now) ? next : null
}

export function isResetBeforeWeekly(
  record: CodexResetRecord | null | undefined,
  windows: readonly UsageWindow[]
): boolean {
  if (!record?.effective_at) return false
  const resetMs = Date.parse(record.effective_at)
  if (Number.isNaN(resetMs)) return false
  const weekly =
    windows.find((w) => w.kind === "weekly" && !w.scope_label && w.resets_at) ??
    windows.find((w) => w.kind === "weekly" && w.resets_at)
  if (!weekly?.resets_at) return false
  const weeklyMs = Date.parse(weekly.resets_at)
  return !Number.isNaN(weeklyMs) && resetMs < weeklyMs
}

export function codexResetWaitMs(
  status: CodexResetStatus | null,
  now: number
): number {
  if (!status) return 0
  const candidates = [status.next_read_at, status.retry_at]
    .map((iso) => (iso ? Date.parse(iso) : NaN))
    .filter((ms) => !Number.isNaN(ms))
  return Math.max(0, ...candidates.map((ms) => ms - now))
}

function formatRecordClock(iso: string | null, now: number, locale: string) {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  return resetClock(ms, now, locale)
}

export interface CodexResetStatusBarBadgeInfo {
  label: string
  title: string
}

export function useCodexResetStatusBarBadge() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  return (
    record: CodexResetRecord | null,
    windows: readonly UsageWindow[],
    now: number
  ): CodexResetStatusBarBadgeInfo | null => {
    if (!record) return null
    const phrase = record.effective_at
      ? resetPhrase(record.effective_at, now, locale)
      : null
    let label: string
    let countdown: string | null = null
    let clock: string | null = null
    if (!phrase) {
      label = t("codexReset.statusBarPending")
    } else if (phrase.kind === "at") {
      label = t("codexReset.statusBarScheduled", { time: phrase.text })
      countdown = t("resetAt", { time: phrase.text })
    } else if (phrase.hours === 0 && phrase.minutes === 0) {
      label = t("codexReset.statusBarSoon")
      countdown = t("resetSoon")
      clock = formatRecordClock(record.effective_at, now, locale)
    } else {
      const compactSpan =
        phrase.hours > 0
          ? phrase.minutes > 0
            ? `${phrase.hours}h${phrase.minutes}m`
            : `${phrase.hours}h`
          : `${phrase.minutes}m`
      label = t("codexReset.statusBarScheduled", { time: compactSpan })
      countdown =
        phrase.hours > 0
          ? t("resetInHours", {
              hours: phrase.hours,
              minutes: phrase.minutes,
            })
          : t("resetInMinutes", { minutes: phrase.minutes })
      clock = formatRecordClock(record.effective_at, now, locale)
    }

    const beforeWeekly = isResetBeforeWeekly(record, windows)
    const headerParts = [
      t("codexReset.cardTitle"),
      beforeWeekly ? t("codexReset.beforeWeeklyBadge") : null,
      countdown ? (clock ? `${countdown} · ${clock}` : countdown) : null,
    ].filter(Boolean)
    const quote = record.translated_text?.trim() || record.text.trim()
    const title = quote
      ? `${headerParts.join(" · ")}\n${quote}`
      : headerParts.join(" · ")
    return { label, title }
  }
}

function ResetTime({
  primary,
  clock,
  scheduled,
}: {
  primary: string
  clock: string | null
  scheduled: boolean
}) {
  const accent = scheduled ? "text-sky-700 dark:text-sky-300" : undefined
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[0.6875rem] tabular-nums">
      <span className={cn("text-[0.8125rem] font-semibold", accent)}>
        {primary}
      </span>
      {clock ? (
        <span className={accent ?? "text-muted-foreground"}>{clock}</span>
      ) : null}
    </div>
  )
}

export function CodexScheduledResetCallout({
  record,
  windows,
  now,
  compact = false,
  testId = "codex-card-scheduled-reset",
  className,
}: {
  record: CodexResetRecord
  windows: readonly UsageWindow[]
  now: number
  compact?: boolean
  testId?: string
  className?: string
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const beforeWeekly = isResetBeforeWeekly(record, windows)
  const phrase = record.effective_at
    ? resetPhrase(record.effective_at, now, locale)
    : null
  const countdown = (() => {
    if (!phrase) return null
    if (phrase.kind === "at") return t("resetAt", { time: phrase.text })
    if (phrase.hours === 0 && phrase.minutes === 0) return t("resetSoon")
    return phrase.hours > 0
      ? t("resetInHours", { hours: phrase.hours, minutes: phrase.minutes })
      : t("resetInMinutes", { minutes: phrase.minutes })
  })()
  const clock =
    phrase?.kind === "in"
      ? formatRecordClock(record.effective_at, now, locale)
      : null
  const quote = record.translated_text?.trim() || record.text.trim()

  return (
    <div
      data-testid={testId}
      className={cn(
        "flex flex-col gap-1 border-t border-border/70 text-xs",
        compact ? "pt-2" : "pt-2.5",
        className
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <CalendarClock
              className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
              aria-hidden="true"
            />
            {t("codexReset.cardTitle")}
          </span>
          {beforeWeekly ? (
            <span className="text-[0.6875rem] text-muted-foreground">
              {t("codexReset.beforeWeeklyBadge")}
            </span>
          ) : null}
        </div>
        <BrowserLink
          href={record.detail_url ?? didCodexResetSiteUrl(locale)}
          className="inline-flex shrink-0 items-center gap-1 rounded-sm text-[0.6875rem] text-muted-foreground hover:text-foreground hover:underline"
        >
          <span>{t("codexReset.details")}</span>
          <ExternalLink className="size-2.5" aria-hidden="true" />
        </BrowserLink>
      </div>
      {countdown ? (
        <ResetTime primary={countdown} clock={clock} scheduled />
      ) : null}
      {quote ? (
        <p className="line-clamp-2 text-[0.6875rem] leading-relaxed text-muted-foreground">
          {quote}
        </p>
      ) : null}
    </div>
  )
}

export function CodexResetTrackerSection({
  status,
  loading,
  now,
  onRefresh,
}: {
  status: CodexResetStatus | null
  loading: boolean
  now: number
  onRefresh: () => void
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const data = codexResetDataOf(status)
  const stale = status?.state.kind === "unavailable" && data !== null
  const siteUrl = didCodexResetSiteUrl(locale)

  const pending = isPendingScheduledReset(data?.next_scheduled, now)
  const recentGlobal = (() => {
    const iso =
      data?.latest_global?.completed_at ?? data?.latest_global?.announced_at
    if (!iso) return false
    const ms = Date.parse(iso)
    return !Number.isNaN(ms) && now - ms >= 0 && now - ms < DAY_MS
  })()

  const statusBadge = pending
    ? {
        text: t("codexReset.statusPending"),
        className: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
      }
    : recentGlobal
      ? {
          text: t("codexReset.statusRecentGlobal"),
          className: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
        }
      : data
        ? {
            text: t("codexReset.statusNonePending"),
            className: "bg-muted text-muted-foreground",
          }
        : null

  return (
    <section
      className="mt-4 overflow-hidden rounded-xl border border-border bg-card"
      data-testid="codex-reset-tracker"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/35 px-4 py-2.5">
        <AgentIcon agentType="codex" className="size-4 shrink-0" />
        <h2 className="text-[0.8125rem] font-semibold">
          {t("codexReset.title")}
        </h2>
        <span className="inline-flex h-4.5 items-center rounded-full bg-muted px-1.5 text-[0.6875rem] font-medium text-muted-foreground">
          {t("codexReset.unofficialBadge")}
        </span>
        {statusBadge ? (
          <span
            className={cn(
              "inline-flex h-4.5 items-center gap-1 rounded-full px-1.5 text-[0.6875rem] font-medium",
              statusBadge.className
            )}
          >
            {statusBadge.text}
          </span>
        ) : null}
        <div className="ms-auto flex flex-wrap items-center gap-2">
          {status?.fetched_at ? (
            <span className="text-[0.6875rem] text-muted-foreground">
              {t("updatedAgo", {
                ago: timeAgo(status.fetched_at, now, locale),
              })}
            </span>
          ) : null}
          <BrowserLink
            href={siteUrl}
            className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-background/70 px-2 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <span>didcodexreset.com</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </BrowserLink>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 text-muted-foreground"
            disabled={loading}
            onClick={onRefresh}
            title={t("codexReset.refresh")}
            aria-label={t("codexReset.refresh")}
          >
            <span
              aria-hidden="true"
              className={cn("inline-flex", loading && "animate-spin")}
            >
              <RefreshCw className="size-3.5" />
            </span>
          </Button>
        </div>
      </header>

      {status?.state.kind === "unavailable" ? (
        <p
          role="status"
          className="mx-3.5 mt-3 rounded-md bg-muted px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground"
        >
          {stale && status.fetched_at
            ? `${t("codexReset.unavailable", { message: status.state.message })} ${t("staleSince", { ago: timeAgo(status.fetched_at, now, locale) })}`
            : t("codexReset.unavailable", { message: status.state.message })}
        </p>
      ) : null}

      {!data ? (
        <div className="px-4 py-4 text-xs text-muted-foreground">
          {loading ? t("fetching") : t("notFetched")}
        </div>
      ) : (
        <div
          className={cn(
            "grid gap-3 p-3.5 md:grid-cols-3",
            stale && "opacity-60"
          )}
        >
          <ResetRecordTile
            label={t("codexReset.nextScheduled")}
            record={data.next_scheduled}
            mode="scheduled"
            now={now}
            emptyText={t("codexReset.noScheduled")}
          />
          <ResetRecordTile
            label={t("codexReset.latestGlobal")}
            record={data.latest_global}
            mode="completed"
            now={now}
            emptyText={t("codexReset.noRecord")}
          />
          <ResetRecordTile
            label={t("codexReset.latestBanked")}
            record={data.latest_banked}
            mode="completed"
            now={now}
            emptyText={t("codexReset.noRecord")}
          />
        </div>
      )}

      <p className="border-t border-border/70 bg-muted/25 px-4 py-2 text-[0.6875rem] leading-relaxed text-muted-foreground">
        {t("codexReset.disclaimer")}
      </p>
    </section>
  )
}

function ResetRecordTile({
  label,
  record,
  mode,
  now,
  emptyText,
}: {
  label: string
  record: CodexResetRecord | null
  mode: "scheduled" | "completed"
  now: number
  emptyText: string
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()

  if (!record) {
    return (
      <div className="flex flex-col gap-1.5 rounded-lg border border-dashed border-border/80 bg-muted/20 p-3">
        <div className="text-[0.6875rem] font-medium text-muted-foreground">
          {label}
        </div>
        <p className="text-xs text-muted-foreground">{emptyText}</p>
      </div>
    )
  }

  const timeIso =
    mode === "scheduled"
      ? (record.effective_at ?? record.announced_at)
      : (record.completed_at ?? record.announced_at)

  let primaryTime: string | null = null
  let secondaryTime: string | null = null
  if (timeIso) {
    if (mode === "scheduled") {
      const phrase = resetPhrase(timeIso, now, locale)
      if (phrase?.kind === "in") {
        primaryTime =
          phrase.hours === 0 && phrase.minutes === 0
            ? t("resetSoon")
            : phrase.hours > 0
              ? t("resetInHours", {
                  hours: phrase.hours,
                  minutes: phrase.minutes,
                })
              : t("resetInMinutes", { minutes: phrase.minutes })
        secondaryTime = formatRecordClock(timeIso, now, locale)
      } else if (phrase?.kind === "at") {
        primaryTime = t("resetAt", { time: phrase.text })
      }
    } else {
      primaryTime = timeAgo(timeIso, now, locale)
      secondaryTime = formatRecordClock(timeIso, now, locale)
    }
  }

  const quote = record.translated_text?.trim() || record.text.trim()
  const author = record.author_handle
    ? `@${record.author_handle}`
    : record.author_name

  const typeLabel =
    record.reset_type === "banked"
      ? t("codexReset.typeBanked")
      : record.reset_type === "global"
        ? t("codexReset.typeGlobal")
        : null

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-3">
      <div className="flex items-center gap-1.5">
        {mode === "scheduled" ? (
          <CalendarClock
            className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
            aria-hidden="true"
          />
        ) : null}
        <span className="text-[0.6875rem] font-medium text-muted-foreground">
          {label}
        </span>
        {typeLabel ? (
          <span className="ms-auto rounded bg-muted px-1.5 py-px text-[0.625rem] font-medium text-muted-foreground">
            {typeLabel}
          </span>
        ) : null}
      </div>
      {primaryTime ? (
        <ResetTime
          primary={primaryTime}
          clock={secondaryTime}
          scheduled={mode === "scheduled"}
        />
      ) : null}
      {quote ? (
        <p className="line-clamp-3 text-xs leading-relaxed text-foreground/90">
          {quote}
        </p>
      ) : null}
      <div className="mt-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-1 text-[0.6875rem] text-muted-foreground">
        {author ? <span className="truncate">{author}</span> : null}
        {record.detail_url ? (
          <BrowserLink
            href={record.detail_url}
            className="inline-flex items-center gap-0.5 text-primary hover:underline"
          >
            <span>{t("codexReset.details")}</span>
            <ExternalLink className="size-2.5" aria-hidden="true" />
          </BrowserLink>
        ) : null}
        {record.source_url ? (
          <BrowserLink
            href={record.source_url}
            className="inline-flex items-center gap-0.5 hover:text-foreground hover:underline"
          >
            <span>{t("codexReset.source")}</span>
            <ExternalLink className="size-2.5" aria-hidden="true" />
          </BrowserLink>
        ) : null}
      </div>
    </div>
  )
}
