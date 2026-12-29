"use client"

import { CalendarClock, ExternalLink, RefreshCw } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { useEffect } from "react"

import { AgentIcon } from "@/components/agent-icon"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import type {
  AgentUsageRow,
  UsageLimitsSnapshot,
  UsageSource,
  PublicResetRecord,
  ResetSite,
  PublicResetSnapshotData,
  PublicResetStatus,
  UsageWindow,
} from "@/lib/types"
import { resetClock, resetPhrase, timeAgo } from "@/lib/usage-limits/format"
import { cn } from "@/lib/utils"
import {
  useAgyResetStore,
  useCodexResetStore,
} from "@/stores/public-reset-store"
import { formatResetText } from "./reset-text"

function useResetTracker(
  site: ResetSite,
  state: ReturnType<typeof useCodexResetStore.getState>,
  enabled: boolean
) {
  const locale = useLocale()
  const { status, loading, watch, fetch } = state
  useEffect(
    () => (enabled ? watch(locale) : undefined),
    [enabled, locale, watch]
  )
  return enabled
    ? { site, status, loading, refresh: () => fetch(locale, true) }
    : null
}

export function usePublicResetTrackers(
  snapshot: UsageLimitsSnapshot | null,
  now: number,
  rows: readonly AgentUsageRow[] = []
) {
  const enabled = (site: ResetSite) =>
    Boolean(
      snapshot?.settings.enabled &&
      !snapshot.settings.disabled_agents.includes(site) &&
      (site === "codex"
        ? snapshot.settings.codex_reset_tracker
        : snapshot.settings.agy_reset_tracker) &&
      (snapshot.reports.some((report) => report.source === site) ||
        rows.some(
          (row) => row.agent_type === site && row.status.kind !== "off"
        ))
    )
  const codex = useResetTracker("codex", useCodexResetStore(), enabled("codex"))
  const agy = useResetTracker(
    "antigravity",
    useAgyResetStore(),
    enabled("antigravity")
  )
  const trackers = [codex, agy].filter((tracker) => tracker !== null)
  return {
    trackers,
    noticeFor(source: UsageSource) {
      const tracker = trackers.find((entry) => entry.site === source)
      return tracker ? resetNoticeOf(tracker.site, tracker.status, now) : null
    },
    refreshAll() {
      for (const tracker of trackers) void tracker.refresh()
    },
  }
}

const DAY_MS = 24 * 60 * 60_000

function resetSiteUrl(site: ResetSite, locale: string): string {
  const zh = locale.toLowerCase().startsWith("zh")
  if (site === "antigravity") {
    if (locale === "zh-TW" || locale === "zh-HK")
      return "https://agyreset.com/zh-hk"
    return zh ? "https://agyreset.com/zh" : "https://agyreset.com/"
  }
  return zh ? "https://didcodexreset.com/zh.html" : "https://didcodexreset.com/"
}

function modelLabel(
  record: PublicResetRecord,
  t: ReturnType<typeof useTranslations<"UsageLimits">>
) {
  switch (record.model_scope) {
    case "gemini":
      return "Gemini"
    case "all_models":
      return t("agyReset.allModels")
    default:
      return null
  }
}

export type ResetNotice = {
  site: ResetSite
  record: PublicResetRecord
  mode: "scheduled" | "completed"
}

function scheduledTime(record: PublicResetRecord, now: number) {
  const iso = record.effective_at
  return iso && Date.parse(iso) > now ? iso : null
}

function completedTime(record: PublicResetRecord) {
  return record.completed_at ?? record.effective_at ?? record.announced_at
}

function isRecentReset(
  record: PublicResetRecord | null | undefined,
  now: number
): record is PublicResetRecord {
  if (record?.kind !== "reset_completed") return false
  const iso = completedTime(record)
  if (!iso) return false
  const age = now - Date.parse(iso)
  return age >= 0 && age < DAY_MS
}

export function publicResetDataOf(
  status: PublicResetStatus | null
): PublicResetSnapshotData | null {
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

function scheduleRange(record: PublicResetRecord) {
  const start = Date.parse(record.schedule_start_at ?? "")
  const end = Date.parse(record.schedule_end_at ?? "")
  if (!(end > start)) return null
  // A date-only window ends at the next midnight in the source time zone.
  // Show its last minute, but use the actual boundary for the countdown.
  const displayEnd = record.schedule_precision === "date" ? end - 60_000 : end
  return displayEnd > start ? { start, end, displayEnd } : null
}

export function isPendingScheduledReset(
  record: PublicResetRecord | null | undefined,
  now: number
): record is PublicResetRecord {
  if (record?.kind !== "reset_scheduled" || record.completed_at) return false
  if (record.schedule_state && record.schedule_state !== "pending") return false
  // Date-only announcements may still be pending after effective_at
  // (the start of the window). Don't keep a stale countdown after its end.
  const until = record.schedule_end_at ?? record.effective_at
  return until ? Date.parse(until) > now : record.schedule_state === "pending"
}

export function resetNoticeOf(
  site: ResetSite,
  status: PublicResetStatus | null,
  now: number
): ResetNotice | null {
  const data = publicResetDataOf(status)
  if (isPendingScheduledReset(data?.next_scheduled, now)) {
    return { site, record: data.next_scheduled, mode: "scheduled" }
  }
  // Most AGY resets are announced only once they have happened.
  if (site === "antigravity" && isRecentReset(data?.latest_global, now)) {
    return { site, record: data.latest_global, mode: "completed" }
  }
  return null
}

function isResetBeforeWeekly(
  site: ResetSite,
  record: PublicResetRecord | null | undefined,
  windows: readonly UsageWindow[]
): boolean {
  if (!record?.effective_at) return false
  const resetMs = Date.parse(record.schedule_end_at ?? record.effective_at)
  const range = scheduleRange(record)
  if (Number.isNaN(resetMs)) return false
  // AGY has separate weekly clocks. Never compare a Gemini announcement
  // against the Claude/GPT pool, or guess a clock for an unknown scope.
  if (site === "antigravity") {
    if (record.model_scope !== "gemini") return false
    windows = windows.filter((w) => /gemini/i.test(w.scope_label ?? ""))
  }
  const weekly =
    windows.find((w) => w.kind === "weekly" && !w.scope_label && w.resets_at) ??
    windows.find((w) => w.kind === "weekly" && w.resets_at)
  if (!weekly?.resets_at) return false
  const weeklyMs = Date.parse(weekly.resets_at)
  return range && record.schedule_precision === "date"
    ? resetMs <= weeklyMs
    : resetMs < weeklyMs
}

export function publicResetWaitMs(
  status: PublicResetStatus | null,
  now = Date.now()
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

type Translate = ReturnType<typeof useTranslations<"UsageLimits">>

function compactSpan(hours: number, minutes: number) {
  if (!hours) return `${minutes}m`
  return minutes ? `${hours}h${minutes}m` : `${hours}h`
}

function relativeEndpoint(at: number, now: number, t: Translate) {
  if (at <= now) {
    const text = t("codexReset.now")
    return { text, short: text }
  }
  const total = Math.ceil((at - now) / 60_000)
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  const text = hours
    ? t("relHours", { hours, minutes })
    : t("relMinutes", { minutes })
  return { text, short: compactSpan(hours, minutes) }
}

function formatSchedule(
  record: PublicResetRecord,
  now: number,
  locale: string,
  t: Translate
) {
  const range = scheduleRange(record)
  if (range) {
    const local = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
    const start = relativeEndpoint(range.start, now, t)
    const end = relativeEndpoint(range.end, now, t)
    return {
      primary: t("codexReset.expectedWindow", {
        range: `${local.format(range.start)} – ${local.format(range.displayEnd)}`,
      }),
      clock: `${start.text} – ${end.text}`,
      label: t("codexReset.statusBarScheduled", {
        time: `${start.short}–${end.short}`,
      }),
    }
  }

  const scheduled = scheduledTime(record, now)
  const phrase = scheduled ? resetPhrase(scheduled, now, locale) : null
  let label: string
  if (!phrase) {
    label = t("codexReset.statusBarPending")
  } else if (phrase.kind === "at") {
    label = t("codexReset.statusBarScheduled", { time: phrase.text })
  } else if (phrase.hours === 0 && phrase.minutes === 0) {
    label = t("codexReset.statusBarSoon")
  } else {
    label = t("codexReset.statusBarScheduled", {
      time: compactSpan(phrase.hours, phrase.minutes),
    })
  }
  return {
    primary: formatResetText(phrase, t),
    clock:
      phrase?.kind === "in"
        ? formatRecordClock(record.effective_at, now, locale)
        : null,
    label,
  }
}

function formatRecordTime(
  record: PublicResetRecord,
  mode: ResetNotice["mode"],
  now: number,
  locale: string,
  t: Translate
) {
  if (mode === "scheduled") return formatSchedule(record, now, locale, t)
  const completed = completedTime(record)
  return {
    primary: completed ? timeAgo(completed, now, locale) : null,
    clock: formatRecordClock(completed, now, locale),
  }
}

export interface PublicResetStatusBarBadgeInfo {
  label: string
  title: string
  mode: ResetNotice["mode"]
}

export function usePublicResetStatusBarBadge() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  return (
    notice: ResetNotice | null,
    windows: readonly UsageWindow[],
    now: number
  ): PublicResetStatusBarBadgeInfo | null => {
    if (!notice) return null
    const { site, record, mode } = notice
    const scope = site === "antigravity" ? modelLabel(record, t) : null
    const quote = record.translated_text?.trim() || record.text.trim()
    if (mode === "completed") {
      const iso = completedTime(record)
      const label = [scope, t("agyReset.completed")].filter(Boolean).join(" · ")
      const title = [label, iso && timeAgo(iso, now, locale), quote]
        .filter(Boolean)
        .join("\n")
      return { label, title, mode }
    }
    const { primary, clock, label } = formatSchedule(record, now, locale, t)

    const beforeWeekly = isResetBeforeWeekly(site, record, windows)
    const headerParts = [
      scope,
      t("codexReset.cardTitle"),
      beforeWeekly ? t("codexReset.beforeWeeklyBadge") : null,
      primary,
      clock,
    ].filter(Boolean)
    const title = quote
      ? `${headerParts.join(" · ")}\n${quote}`
      : headerParts.join(" · ")
    return { label: scope ? scope + " · " + label : label, title, mode }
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

export function PublicResetCallout({
  notice,
  windows,
  now,
  compact = false,
  testId,
  className,
}: {
  notice: ResetNotice
  windows: readonly UsageWindow[]
  now: number
  compact?: boolean
  testId?: string
  className?: string
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const { site, record, mode } = notice
  const scheduled = mode === "scheduled"
  const scope = site === "antigravity" ? modelLabel(record, t) : null
  const beforeWeekly = scheduled && isResetBeforeWeekly(site, record, windows)
  const { primary, clock } = formatRecordTime(record, mode, now, locale, t)
  const quote = record.translated_text?.trim() || record.text.trim()

  return (
    <div
      data-testid={testId ?? site + "-card-" + mode + "-reset"}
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
            {scheduled ? t("codexReset.cardTitle") : t("agyReset.latest")}
          </span>
          {scope ? (
            <span className="text-[0.6875rem] text-muted-foreground">
              {scope}
            </span>
          ) : null}
          {beforeWeekly ? (
            <span className="text-[0.6875rem] text-muted-foreground">
              {t("codexReset.beforeWeeklyBadge")}
            </span>
          ) : null}
        </div>
        <BrowserLink
          href={record.detail_url ?? resetSiteUrl(site, locale)}
          className="inline-flex shrink-0 items-center gap-1 rounded-sm text-[0.6875rem] text-muted-foreground hover:text-foreground hover:underline"
        >
          <span>{t("codexReset.details")}</span>
          <ExternalLink className="size-2.5" aria-hidden="true" />
        </BrowserLink>
      </div>
      {primary ? (
        <ResetTime primary={primary} clock={clock} scheduled={scheduled} />
      ) : null}
      {quote ? (
        <p className="line-clamp-2 text-[0.6875rem] leading-relaxed text-muted-foreground">
          {quote}
        </p>
      ) : null}
    </div>
  )
}

export function PublicResetTrackerSection({
  site,
  status,
  loading,
  now,
  onRefresh,
}: {
  site: ResetSite
  status: PublicResetStatus | null
  loading: boolean
  now: number
  onRefresh: () => void
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const data = publicResetDataOf(status)
  const stale = status?.state.kind === "unavailable" && data !== null
  const siteUrl = resetSiteUrl(site, locale)

  const pending = isPendingScheduledReset(data?.next_scheduled, now)
  const agy = site === "antigravity"
  const recentGlobal = isRecentReset(data?.latest_global, now)
  const showBanked = !agy || Boolean(data?.latest_banked)

  const statusBadge = pending
    ? {
        text: t("codexReset.statusPending"),
        className: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
      }
    : recentGlobal
      ? {
          text: agy ? t("agyReset.recent") : t("codexReset.statusRecentGlobal"),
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
      data-testid={site + "-reset-tracker"}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/35 px-4 py-2.5">
        <AgentIcon agentType={site} className="size-4 shrink-0" />
        <h2 className="text-[0.8125rem] font-semibold">
          {agy ? t("agyReset.title") : t("codexReset.title")}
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
            <span>{agy ? "agyreset.com" : "didcodexreset.com"}</span>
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
            aria-label={
              agy
                ? t("codexReset.refresh") + " · Antigravity"
                : t("codexReset.refresh")
            }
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
            "grid gap-3 p-3.5",
            showBanked ? "md:grid-cols-3" : "md:grid-cols-2",
            stale && "opacity-60"
          )}
        >
          <ResetRecordTile
            site={site}
            label={t("codexReset.nextScheduled")}
            record={pending ? data.next_scheduled : null}
            mode="scheduled"
            now={now}
            emptyText={t("codexReset.noScheduled")}
          />
          <ResetRecordTile
            site={site}
            label={agy ? t("agyReset.latest") : t("codexReset.latestGlobal")}
            record={data.latest_global}
            mode="completed"
            now={now}
            emptyText={t("codexReset.noRecord")}
          />
          {showBanked ? (
            <ResetRecordTile
              site={site}
              label={t("codexReset.latestBanked")}
              record={data.latest_banked}
              mode="completed"
              now={now}
              emptyText={t("codexReset.noRecord")}
            />
          ) : null}
        </div>
      )}

      <p className="border-t border-border/70 bg-muted/25 px-4 py-2 text-[0.6875rem] leading-relaxed text-muted-foreground">
        {agy ? t("agyReset.disclaimer") : t("codexReset.disclaimer")}
      </p>
    </section>
  )
}

function ResetRecordTile({
  site,
  label,
  record,
  mode,
  now,
  emptyText,
}: {
  site: ResetSite
  label: string
  record: PublicResetRecord | null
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

  const { primary, clock } = formatRecordTime(record, mode, now, locale, t)

  const quote = record.translated_text?.trim() || record.text.trim()
  const author = record.author_handle
    ? `@${record.author_handle}`
    : record.author_name

  const typeLabel =
    site === "antigravity" && record.reset_type !== "banked"
      ? modelLabel(record, t)
      : record.reset_type === "banked"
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
      {primary ? (
        <ResetTime
          primary={primary}
          clock={clock}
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
