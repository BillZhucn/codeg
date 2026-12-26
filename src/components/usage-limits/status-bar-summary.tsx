"use client"

import { CalendarClock, ChevronRight, Gauge, RefreshCw } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { usageLimitsRefresh } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import {
  AGENT_DISPLAY_ORDER,
  type UsageFigures,
  type UsageReport,
  type UsageSource,
  type UsageWindow,
} from "@/lib/types"
import {
  figuresOf,
  latestTimestamp,
  maskAccount,
  orderWindows,
  refreshWait,
  reportsInAgentOrder,
  shownPercent,
  timeAgo,
  usageTone,
} from "@/lib/usage-limits/format"
import {
  computeWindowPacing,
  paceMarkerPercent,
} from "@/lib/usage-limits/pacing"
import { useNow } from "@/lib/usage-limits/use-now"
import { useUsageViewPrefs } from "@/lib/usage-limits/view-prefs"
import { STATUS_BAR_LABEL } from "@/components/layout/status-bar-layout"
import { cn } from "@/lib/utils"
import { useCodexResetStore } from "@/stores/codex-reset-store"
import { useUsageLimitsStore } from "@/stores/usage-limits-store"
import {
  CodexScheduledResetCallout,
  pendingScheduledResetOf,
  useCodexResetStatusBarBadge,
  type CodexResetStatusBarBadgeInfo,
} from "./codex-reset-tracker"
import {
  TONE_BAR,
  TONE_TEXT,
  UsageReportIcon,
  WindowBar,
  reportIconAgent,
  useHeadlineBalance,
  usePaceMarkerTitle,
  useProblemText,
  useReportTitle,
} from "./usage-limit-card"
import {
  UsageReportRefreshButton,
  useUsageLimitsRefresh,
} from "./usage-refresh"

/** Windows an account shows in the bubble; the page has the rest. */
const WINDOWS_PER_ACCOUNT = 4

const PILL_LABELS: Partial<Record<UsageSource, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "AGY",
  deep_seek: "DeepSeek",
  open_router: "OpenRouter",
  kimi: "Kimi",
  grok: "Grok",
  cursor: "Cursor",
  gemini: "Gemini",
  zhipu: "Zhipu",
  mini_max: "MiniMax",
  opencode: "OpenCode",
  pi: "Pi",
}

function shortPillLabel(report: UsageReport, fullTitle: string): string {
  if (report.source === "extension" || report.provider_name) {
    return fullTitle
  }
  return PILL_LABELS[report.source] ?? fullTitle
}

function compactCreditsText(figures: UsageFigures): string | null {
  const credit = figures.balances.find(
    (b) => b.unit.kind === "credits" && (b.remaining ?? b.used) != null
  )
  const amount = credit ? (credit.remaining ?? credit.used) : null
  if (amount == null) return null
  if (amount >= 1000) {
    return `${(amount / 1000).toFixed(1).replace(/\.0$/, "")}k cr`
  }
  return `${Math.round(amount)} cr`
}

interface PillWindowMetric {
  key: string
  tag: string | null
  tagKind: "session" | "weekly" | "monthly" | "other"
  text: string
  barPct: number
  tone: "ok" | "warn" | "danger"
  paceMarkerPct: number | null
  paceMarkerTitle: string | null
}

interface PillItem {
  id: string
  report: UsageReport
  label: string
  metrics: PillWindowMetric[]
  balanceText: string | null
  extraCredits: string | null
  codexResetBadge: CodexResetStatusBarBadgeInfo | null
  tone: "ok" | "warn" | "danger"
  stale: boolean
}

const TAG_TONES: Record<PillWindowMetric["tagKind"], string> = {
  session: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  weekly: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  monthly: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  other: "bg-muted text-muted-foreground",
}

function worstTone(
  tones: readonly ("ok" | "warn" | "danger")[]
): "ok" | "warn" | "danger" {
  if (tones.includes("danger")) return "danger"
  if (tones.includes("warn")) return "warn"
  return "ok"
}

function pickSummaryWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  if (windows.length === 0) return []
  const byUsedDesc = (a: UsageWindow, b: UsageWindow) =>
    b.used_percent - a.used_percent
  const session = windows
    .filter((w) => w.kind === "session")
    .sort(byUsedDesc)[0]
  const weeklyPool = windows.filter((w) => w.kind === "weekly")
  const unscopedWeekly = weeklyPool.filter((w) => w.scope_label == null)
  const weekly = (unscopedWeekly.length > 0 ? unscopedWeekly : weeklyPool).sort(
    byUsedDesc
  )[0]
  if (session || weekly) {
    return [session, weekly].filter((w): w is UsageWindow => w != null)
  }
  return [[...windows].sort(byUsedDesc)[0]]
}

function antigravityPoolOrder(scopeLabel: string): number {
  if (/gemini/i.test(scopeLabel)) return 0
  if (/claude/i.test(scopeLabel) || /gpt/i.test(scopeLabel)) return 1
  return 2
}

interface AntigravityPoolGroup {
  scopeLabel: string
  windows: UsageWindow[]
}

function groupAntigravityPools(
  windows: readonly UsageWindow[]
): AntigravityPoolGroup[] | null {
  const byScope = new Map<string, UsageWindow[]>()
  for (const w of windows) {
    const scope = w.scope_label?.trim()
    if (!scope) continue
    const list = byScope.get(scope)
    if (list) list.push(w)
    else byScope.set(scope, [w])
  }
  if (byScope.size < 2) return null
  const entries = [...byScope.entries()].map(([scopeLabel, list], index) => ({
    scopeLabel,
    windows: list,
    index,
  }))
  entries.sort(
    (a, b) =>
      antigravityPoolOrder(a.scopeLabel) - antigravityPoolOrder(b.scopeLabel) ||
      a.index - b.index
  )
  return entries.map(({ scopeLabel, windows: poolWindows }) => ({
    scopeLabel,
    windows: poolWindows,
  }))
}

function orderReportPopoverWindows(
  report: UsageReport,
  windows: readonly UsageWindow[]
): UsageWindow[] {
  if (report.source === "antigravity") {
    const pools = groupAntigravityPools(windows)
    if (pools) {
      const grouped = pools.flatMap((pool) => orderWindows(pool.windows))
      const unscoped = orderWindows(
        windows.filter((w) => !w.scope_label?.trim())
      )
      return [...grouped, ...unscoped].slice(0, 6)
    }
    return orderWindows(windows).slice(0, 6)
  }
  return orderWindows(windows).slice(0, WINDOWS_PER_ACCOUNT)
}

/**
 * A status-bar entry's look: a capsule on hover, or while its bubble is open,
 * as the SRN entry at the bar's leading end is.
 */
export const STATUS_BAR_CAPSULE =
  "flex h-6 items-center gap-1.5 rounded-4xl px-2 transition-colors outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-expanded:bg-foreground/10 aria-expanded:text-foreground"

/**
 * The status bar's limits entry (plan §9.2), beside "N conversations". With
 * figures to show it is each account's most strained window, in the agents'
 * order and as many as fit, one capsule; when `reports.length > 0` (even if
 * `tight.length === 0`, e.g. a sole unfetched manual account) it shows
 * "Limits" and a click opens the bubble listing every account in the same
 * order; only when `reports.length === 0` (no account yet) does a click
 * navigate directly to the limits page. While it shows it counts as someone
 * looking, so the figures refresh as they do on the page. Nothing when the
 * reads or the summary are switched off.
 */
export function UsageLimitsStatusSummary() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const snapshot = useUsageLimitsStore((s) => s.snapshot)
  const ensure = useUsageLimitsStore((s) => s.ensure)
  const watch = useUsageLimitsStore((s) => s.watch)
  const offer = useUsageLimitsStore((s) => s.offer)
  const codexResetStatus = useCodexResetStore((s) => s.status)
  const watchCodexReset = useCodexResetStore((s) => s.watch)
  const fetchCodexReset = useCodexResetStore((s) => s.fetch)
  const readout = useUsageViewPrefs((s) => s.readout)
  const setReadout = useUsageViewPrefs((s) => s.setReadout)
  const { setRoute } = useWorkbenchRoute()
  const [open, setOpen] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const problemText = useProblemText()
  const paceMarkerTitle = usePaceMarkerTitle()
  const headlineBalance = useHeadlineBalance()
  const reportTitle = useReportTitle()
  const codexResetBadgeOf = useCodexResetStatusBarBadge()
  const now = useNow(30_000)
  const { refresh, isPending } = useUsageLimitsRefresh()

  // Watched whenever the summary is switched on, accounts or not: the
  // backend's look for logins rides on the same ask, so one signed in later
  // still turns up.
  const on =
    snapshot !== null &&
    snapshot.settings.enabled &&
    snapshot.settings.status_bar

  // Until a first snapshot arrives (the backend may not answer at once), ask
  // again now and then; reading a snapshot reads no limits.
  const loaded = snapshot !== null
  useEffect(() => {
    ensure()
    if (loaded) return
    const id = window.setInterval(ensure, 60_000)
    return () => window.clearInterval(id)
  }, [ensure, loaded])
  useEffect(() => (on ? watch() : undefined), [on, watch])

  // The agents' own order, as the new-conversation page lists them; the
  // built-in order until that list arrives.
  const { agents } = useAcpAgents()
  const reports = useMemo(() => {
    if (!snapshot) return []
    const order =
      agents.length > 0 ? agents.map((a) => a.agent_type) : AGENT_DISPLAY_ORDER
    return reportsInAgentOrder(snapshot.reports, order, reportIconAgent)
  }, [snapshot, agents])
  const hasCodexReport = useMemo(
    () => reports.some((r) => r.source === "codex"),
    [reports]
  )
  const codexResetEnabled = Boolean(
    on && (snapshot?.settings.codex_reset_tracker ?? true) && hasCodexReport
  )
  useEffect(
    () => (codexResetEnabled ? watchCodexReset(locale) : undefined),
    [codexResetEnabled, locale, watchCodexReset]
  )

  if (!on) return null

  const pendingCodexReset = codexResetEnabled
    ? pendingScheduledResetOf(codexResetStatus, now)
    : null

  // Each account with figures (including cached stale figures on transient errors)
  // renders a compact Orca-style capsule distinguishing 5h session vs weekly
  // limits clearly so neither window hides the other.
  const tight = reports.flatMap<PillItem>((report) => {
    const figures = figuresOf(report.state)
    const stale = report.state.kind === "unavailable"
    const label = shortPillLabel(report, reportTitle(report))
    const codexResetBadge =
      report.source === "codex"
        ? codexResetBadgeOf(pendingCodexReset, figures?.windows ?? [], now)
        : null
    if (!figures) {
      return codexResetBadge
        ? [
            {
              id: report.id,
              report,
              label,
              metrics: [],
              balanceText: null,
              extraCredits: null,
              codexResetBadge,
              tone: "ok",
              stale,
            },
          ]
        : []
    }
    const credits = compactCreditsText(figures)
    const buildPill = (
      pillId: string,
      pillLabel: string,
      poolWindows: readonly UsageWindow[],
      includeCredits: boolean
    ): PillItem | null => {
      const picked = pickSummaryWindows(poolWindows)
      if (picked.length === 0) return null
      const metrics: PillWindowMetric[] = picked.map((w) => {
        const pct = shownPercent(w.used_percent, readout)
        const tone = usageTone(w.used_percent)
        const tag =
          w.kind === "session"
            ? t("window.badgeSession")
            : w.kind === "weekly"
              ? t("window.badgeWeeklyShort")
              : w.kind === "monthly"
                ? t("window.badgeMonthly")
                : null
        const tagKind: PillWindowMetric["tagKind"] =
          w.kind === "session" || w.kind === "weekly" || w.kind === "monthly"
            ? w.kind
            : "other"
        const text =
          includeCredits &&
          picked.length === 1 &&
          readout === "left" &&
          pct === 0 &&
          credits
            ? credits
            : `${pct}%`
        const pacing = computeWindowPacing(w, now)
        const paceMarkerPct = pacing
          ? paceMarkerPercent(pacing.elapsedPercent, readout)
          : null
        const markerTitle = pacing ? paceMarkerTitle(pacing) : null
        return {
          key: w.id,
          tag,
          tagKind,
          text,
          barPct: pct,
          tone,
          paceMarkerPct,
          paceMarkerTitle: markerTitle,
        }
      })
      const extraCredits =
        includeCredits &&
        picked.length > 1 &&
        readout === "left" &&
        credits &&
        metrics.some((m) => m.barPct === 0)
          ? credits
          : null
      return {
        id: pillId,
        report,
        label: pillLabel,
        metrics,
        balanceText: null,
        extraCredits,
        codexResetBadge,
        tone: worstTone(metrics.map((m) => m.tone)),
        stale,
      }
    }

    if (report.source === "antigravity") {
      const pools = groupAntigravityPools(figures.windows)
      if (pools) {
        const primaryPool =
          pools.find((pool) => /gemini/i.test(pool.scopeLabel)) ?? pools[0]
        const agyPill = buildPill(report.id, label, primaryPool.windows, true)
        if (agyPill) return [agyPill]
      }
    }

    const singlePill = buildPill(report.id, label, figures.windows, true)
    if (singlePill) return [singlePill]

    const balance = headlineBalance(figures)
    return balance || codexResetBadge
      ? [
          {
            id: report.id,
            report,
            label,
            metrics: [],
            balanceText: balance,
            extraCredits: null,
            codexResetBadge,
            tone: "ok",
            stale,
          },
        ]
      : []
  })

  const refreshAll = () => {
    setManualRefreshing(true)
    if (codexResetEnabled) {
      void fetchCodexReset(locale, true)
    }
    usageLimitsRefresh({ manual: true })
      .then((next) => {
        offer(next)
        const asked = next.reports
        if (asked.length === 0 || asked.some((r) => r.fetching)) return
        const at = Date.now()
        const wait = Math.min(...asked.map((r) => refreshWait(r, at)))
        if (wait <= 0) return
        const seconds = Math.ceil(wait / 1000)
        toast.info(
          seconds < 120
            ? t("refreshWaitSeconds", { seconds })
            : t("refreshWaitMinutes", { minutes: Math.ceil(seconds / 60) })
        )
      })
      .catch((error) => toast.error(toErrorMessage(error)))
      .finally(() => setManualRefreshing(false))
  }

  const openPage = () => {
    setOpen(false)
    setRoute("usageLimits")
  }

  if (reports.length === 0) {
    return (
      <button
        type="button"
        onClick={openPage}
        aria-label={t("summaryLabel")}
        title={t("summaryTitle")}
        data-testid="usage-limits-status-summary"
        className={STATUS_BAR_CAPSULE}
      >
        <Gauge className="h-3 w-3" aria-hidden="true" />
        <span className={cn("whitespace-nowrap", STATUS_BAR_LABEL)}>
          {t("tabLimits")}
        </span>
      </button>
    )
  }
  const lastUpdate = latestTimestamp(
    ...reports.flatMap((r) => [r.succeeded_at, r.live_at])
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("summaryTitle")}
          data-testid="usage-limits-status-summary"
          className={cn(STATUS_BAR_CAPSULE, "min-w-0")}
        >
          {tight.length === 0 ? (
            <>
              <Gauge className="h-3 w-3" aria-hidden="true" />
              <span className={cn("whitespace-nowrap", STATUS_BAR_LABEL)}>
                {t("tabLimits")}
              </span>
            </>
          ) : (
            // As many accounts as the bar has room for: one that does not
            // fit wraps onto a second line, which the fixed height hides.
            <span
              // Cut short before the labels go (`STATUS_BAR_ELASTIC`).
              data-status-bar-elastic=""
              className="flex h-4 min-w-0 flex-wrap items-center gap-x-2 overflow-hidden"
            >
              {tight.map(
                (
                  {
                    id,
                    report,
                    label,
                    metrics,
                    balanceText,
                    extraCredits,
                    codexResetBadge,
                    tone,
                    stale,
                  },
                  index
                ) => {
                  const indicatorTone =
                    metrics.length === 0 && !balanceText && codexResetBadge
                      ? "bg-sky-500"
                      : tone === "ok"
                        ? "bg-emerald-500"
                        : TONE_BAR[tone]
                  return (
                    <span
                      key={id}
                      data-testid="usage-limits-summary-item"
                      // Shrinks only when alone on its row and still too
                      // wide: the figure then ends in "…", not mid-number.
                      className={cn(
                        "flex h-4 min-w-0 items-center gap-1.5",
                        stale && "opacity-70"
                      )}
                    >
                      {index > 0 ? (
                        <span
                          className="shrink-0 opacity-40"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                      ) : null}
                      <span className="flex min-w-0 items-center gap-1">
                        <span
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            indicatorTone
                          )}
                          aria-hidden="true"
                        />
                        <UsageReportIcon report={report} className="size-3" />
                        <span className="hidden shrink-0 text-[0.6875rem] font-medium text-foreground/85 sm:inline">
                          {label}
                        </span>
                        {metrics.map((metric) => {
                          const metricTone =
                            metric.tone === "ok"
                              ? "bg-emerald-500"
                              : TONE_BAR[metric.tone]
                          return (
                            <span
                              key={metric.key}
                              className="flex shrink-0 items-center gap-1"
                            >
                              {metric.tag ? (
                                <span
                                  className={cn(
                                    "shrink-0 rounded px-1",
                                    "text-[0.625rem] leading-3.5",
                                    "font-semibold",
                                    TAG_TONES[metric.tagKind]
                                  )}
                                >
                                  {metric.tag}
                                </span>
                              ) : null}
                              <span
                                className="relative flex h-2.5 w-6 shrink-0 items-center"
                                aria-hidden="true"
                                title={metric.paceMarkerTitle ?? undefined}
                              >
                                <span className="h-1 w-full overflow-hidden rounded-full bg-foreground/15">
                                  <span
                                    className={cn(
                                      "block h-full rounded-full",
                                      "transition-[width]",
                                      metricTone
                                    )}
                                    style={{ width: `${metric.barPct}%` }}
                                  />
                                </span>
                                {metric.paceMarkerPct !== null ? (
                                  <span
                                    data-testid="status-bar-pace-marker"
                                    className="pointer-events-none absolute top-1/2 h-2.5 w-px -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/80 ring-1 ring-muted rtl:translate-x-1/2"
                                    style={{
                                      insetInlineStart: `${metric.paceMarkerPct}%`,
                                    }}
                                  />
                                ) : null}
                              </span>
                              <span
                                className={cn(
                                  "truncate font-medium tabular-nums",
                                  metric.tone !== "ok" &&
                                    cn("font-semibold", TONE_TEXT[metric.tone])
                                )}
                              >
                                {metric.text}
                              </span>
                            </span>
                          )
                        })}
                        {extraCredits ? (
                          <span className="shrink-0 font-medium text-sky-600 dark:text-sky-400 tabular-nums">
                            {extraCredits}
                          </span>
                        ) : null}
                        {metrics.length === 0 && balanceText ? (
                          <span className="truncate font-medium tabular-nums">
                            {balanceText}
                          </span>
                        ) : null}
                        {codexResetBadge ? (
                          <span
                            data-testid="status-bar-codex-scheduled-reset"
                            title={codexResetBadge.title}
                            className="inline-flex h-4 shrink-0 items-center gap-0.5 rounded border border-sky-500/30 bg-sky-500/12 px-1 text-[0.625rem] leading-none font-semibold text-sky-700 dark:text-sky-300 tabular-nums"
                          >
                            <CalendarClock
                              className="size-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>{codexResetBadge.label}</span>
                          </span>
                        ) : null}
                      </span>
                    </span>
                  )
                }
              )}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[24rem] gap-0 p-3">
        <div className="mb-2.5 flex items-center gap-2">
          <div className="min-w-0">
            <div className="text-[0.8125rem] font-semibold">
              {t("summaryTitle")}
            </div>
            {lastUpdate ? (
              <div className="text-[0.6875rem] text-muted-foreground">
                {t("updatedAgo", { ago: timeAgo(lastUpdate, now, locale) })}
              </div>
            ) : null}
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="usage-limits-summary-readout-toggle"
              aria-label={t("readoutLabel")}
              title={t("readoutLabel")}
              onClick={() => setReadout(readout === "used" ? "left" : "used")}
              className="rounded border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {readout === "used" ? t("readoutUsed") : t("readoutLeft")}
            </button>
            <button
              type="button"
              data-testid="usage-limits-summary-refresh"
              aria-label={t("refresh")}
              title={t("refresh")}
              disabled={manualRefreshing}
              onClick={refreshAll}
              className="inline-flex size-6 items-center justify-center rounded border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw
                className={cn(
                  "size-3",
                  (manualRefreshing || reports.some((r) => r.fetching)) &&
                    "animate-spin"
                )}
              />
            </button>
          </div>
        </div>
        <div className="flex max-h-[60vh] flex-col gap-2.5 overflow-y-auto pr-0.5">
          {reports.map((report) => {
            const figures = figuresOf(report.state)
            const windows = figures
              ? orderReportPopoverWindows(report, figures.windows)
              : []
            const balance =
              figures && windows.length === 0 ? headlineBalance(figures) : null
            const extraBalance =
              figures && windows.length > 0 ? headlineBalance(figures) : null
            const resetCredits = figures?.reset_credits ?? null
            const badgeText = [
              report.plan_label,
              report.account_label ? maskAccount(report.account_label) : null,
            ]
              .filter(Boolean)
              .join(" · ")
            const lastAt = latestTimestamp(report.succeeded_at, report.live_at)
            const busy = report.fetching || isPending(report.id)
            const note =
              report.state.kind === "unavailable"
                ? figures && lastAt
                  ? `${problemText(report.state.problem, now)} ${t("staleSince", { ago: timeAgo(lastAt, now, locale) })}`
                  : problemText(report.state.problem, now)
                : report.state.kind === "not_fetched"
                  ? t(
                      busy
                        ? "fetching"
                        : report.refresh === "manual"
                          ? "notFetchedManual"
                          : "notFetched"
                    )
                  : null
            return (
              <div
                key={report.id}
                data-testid="usage-limits-summary-account"
                className="rounded-lg border border-border/70 bg-muted/25 p-2.5"
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <UsageReportIcon report={report} className="size-3.5" />
                  <span className="truncate font-medium">
                    {reportTitle(report)}
                  </span>
                  {badgeText ? (
                    <span className="max-w-40 shrink-0 truncate rounded border border-border px-1 text-[0.625rem] text-muted-foreground">
                      {badgeText}
                    </span>
                  ) : null}
                  {balance || report.refresh === "manual" ? (
                    <span className="ms-auto flex shrink-0 items-center gap-1">
                      {balance ? (
                        <span className="font-medium tabular-nums">
                          {balance}
                        </span>
                      ) : null}
                      {report.refresh === "manual" ? (
                        <UsageReportRefreshButton
                          report={report}
                          onRefresh={(id) => refresh([id])}
                          pending={isPending(report.id)}
                          compact
                        />
                      ) : null}
                    </span>
                  ) : null}
                </div>
                {windows.length > 0 ? (
                  <div
                    className={cn(
                      "mt-2 space-y-2",
                      report.state.kind === "unavailable" && "opacity-65"
                    )}
                  >
                    {windows.map((window) => (
                      <WindowBar
                        key={window.id}
                        window={window}
                        readout={readout}
                        now={now}
                        showPaceMarker
                      />
                    ))}
                  </div>
                ) : null}
                {extraBalance || (resetCredits != null && resetCredits > 0) ? (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-[0.6875rem] text-muted-foreground">
                    {extraBalance ? (
                      <span className="font-medium text-foreground tabular-nums">
                        {extraBalance}
                      </span>
                    ) : null}
                    {resetCredits != null && resetCredits > 0 ? (
                      <span className="tabular-nums">
                        {t("resetCredits", { count: resetCredits })}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {note ? (
                  <p className="mt-1.5 line-clamp-2 text-[0.6875rem] text-muted-foreground">
                    {note}
                  </p>
                ) : null}
                {report.source === "codex" && pendingCodexReset ? (
                  <CodexScheduledResetCallout
                    record={pendingCodexReset}
                    windows={figures?.windows ?? []}
                    now={now}
                    compact
                    testId="status-bar-codex-scheduled-reset-callout"
                    className="mt-2"
                  />
                ) : null}
              </div>
            )
          })}
        </div>
        <button
          type="button"
          onClick={openPage}
          className="-mx-3 mt-3 -mb-3 flex w-[calc(100%+1.5rem)] items-center rounded-b-2xl border-t border-border px-3 py-2.5 text-xs text-muted-foreground outline-hidden transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
        >
          {t("openLimitsPage")}
          <ChevronRight className="ms-auto size-3.5 rtl:rotate-180" />
        </button>
      </PopoverContent>
    </Popover>
  )
}
