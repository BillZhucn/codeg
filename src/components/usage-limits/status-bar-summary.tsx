"use client"

import { ChevronRight, Gauge, RefreshCw } from "lucide-react"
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
} from "@/lib/types"
import {
  figuresOf,
  maskAccount,
  orderWindows,
  refreshWait,
  reportsInAgentOrder,
  shownPercent,
  timeAgo,
  usageTone,
} from "@/lib/usage-limits/format"
import { useNow } from "@/lib/usage-limits/use-now"
import { useUsageViewPrefs } from "@/lib/usage-limits/view-prefs"
import { cn } from "@/lib/utils"
import { useUsageLimitsStore } from "@/stores/usage-limits-store"
import {
  TONE_BAR,
  TONE_TEXT,
  UsageReportIcon,
  WindowBar,
  reportIconAgent,
  useHeadlineBalance,
  useProblemText,
  useReportTitle,
} from "./usage-limit-card"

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

interface PillItem {
  report: UsageReport
  label: string
  text: string
  barPct: number | null
  tone: "ok" | "warn" | "danger"
  stale: boolean
}

/**
 * A status-bar entry's look: a capsule on hover, or while its bubble is open,
 * as the SRN entry at the bar's leading end is.
 */
export const STATUS_BAR_CAPSULE =
  "flex h-6 items-center gap-1.5 rounded-full px-2 transition-colors outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-expanded:bg-foreground/10 aria-expanded:text-foreground"

/**
 * The status bar's limits entry (plan §9.2), beside "N conversations". With
 * figures to show it is each account's most strained window, in the agents'
 * order and as many as fit, one capsule; a click opens a bubble listing every
 * account in the same order; without (no account yet,
 * or none read) it is "Limits", and a click opens the limits page. While it
 * shows it counts as someone looking, so the figures refresh as they do on
 * the page. Nothing when the reads or the summary are switched off.
 */
export function UsageLimitsStatusSummary() {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const snapshot = useUsageLimitsStore((s) => s.snapshot)
  const ensure = useUsageLimitsStore((s) => s.ensure)
  const watch = useUsageLimitsStore((s) => s.watch)
  const offer = useUsageLimitsStore((s) => s.offer)
  const readout = useUsageViewPrefs((s) => s.readout)
  const setReadout = useUsageViewPrefs((s) => s.setReadout)
  const { setRoute } = useWorkbenchRoute()
  const [open, setOpen] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const problemText = useProblemText()
  const headlineBalance = useHeadlineBalance()
  const reportTitle = useReportTitle()
  const now = useNow(30_000)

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

  if (!on) return null

  // Each account with figures (including cached stale figures on transient errors)
  // renders a compact Orca-style capsule: status dot, agent icon, short name,
  // mini progress bar, and percentage (or credits when remaining hits 0%).
  const tight = reports.flatMap<PillItem>((report) => {
    const figures = figuresOf(report.state)
    if (!figures) return []
    const stale = report.state.kind === "unavailable"
    const label = shortPillLabel(report, reportTitle(report))
    const window =
      figures.windows.length > 0
        ? [...figures.windows].sort(
            (a, b) => b.used_percent - a.used_percent
          )[0]
        : null
    if (window) {
      const pct = shownPercent(window.used_percent, readout)
      const tone = usageTone(window.used_percent)
      const credits = compactCreditsText(figures)
      const text =
        readout === "left" && pct === 0 && credits ? credits : `${pct}%`
      return [{ report, label, text, barPct: pct, tone, stale }]
    }
    const balance = headlineBalance(figures)
    return balance
      ? [
          {
            report,
            label,
            text: balance,
            barPct: null,
            tone: "ok",
            stale,
          },
        ]
      : []
  })

  const refreshAll = () => {
    setManualRefreshing(true)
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
        data-testid="usage-limits-status-summary"
        className={STATUS_BAR_CAPSULE}
      >
        <Gauge className="h-3 w-3" aria-hidden="true" />
        <span>{t("tabLimits")}</span>
      </button>
    )
  }
  const updates = reports
    .map((r) => r.live_at ?? r.succeeded_at)
    .filter((at): at is string => at !== null)
    .sort()
  const lastUpdate = updates[updates.length - 1]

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
              <span>{t("tabLimits")}</span>
            </>
          ) : (
            // As many accounts as the bar has room for: one that does not
            // fit wraps onto a second line, which the fixed height hides.
            <span className="flex h-4 min-w-0 flex-wrap items-center gap-x-2 overflow-hidden">
              {tight.map(
                ({ report, label, text, barPct, tone, stale }, index) => {
                  const indicatorTone =
                    tone === "ok" ? "bg-emerald-500" : TONE_BAR[tone]
                  return (
                    <span
                      key={report.id}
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
                        {barPct != null ? (
                          <span
                            className="h-1 w-6 shrink-0 overflow-hidden rounded-full bg-muted"
                            aria-hidden="true"
                          >
                            <span
                              className={cn(
                                "block h-full rounded-full transition-[width]",
                                indicatorTone
                              )}
                              style={{ width: `${barPct}%` }}
                            />
                          </span>
                        ) : null}
                        <span
                          className={cn(
                            "truncate font-medium tabular-nums",
                            tone !== "ok" &&
                              cn("font-semibold", TONE_TEXT[tone])
                          )}
                        >
                          {text}
                        </span>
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
              ? orderWindows(figures.windows).slice(0, WINDOWS_PER_ACCOUNT)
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
            const lastAt = report.succeeded_at ?? report.live_at
            const note =
              report.state.kind === "unavailable"
                ? figures && lastAt
                  ? `${problemText(report.state.problem, now)} ${t("staleSince", { ago: timeAgo(lastAt, now, locale) })}`
                  : problemText(report.state.problem, now)
                : report.state.kind === "not_fetched"
                  ? t(report.fetching ? "fetching" : "notFetched")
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
                  {balance ? (
                    <span className="ms-auto shrink-0 font-medium tabular-nums">
                      {balance}
                    </span>
                  ) : null}
                </div>
                {windows.length > 0 ? (
                  <div
                    className={cn(
                      "mt-2 space-y-1.5",
                      report.state.kind === "unavailable" && "opacity-65"
                    )}
                  >
                    {windows.map((window) => (
                      <WindowBar
                        key={window.id}
                        window={window}
                        readout={readout}
                        now={now}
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
