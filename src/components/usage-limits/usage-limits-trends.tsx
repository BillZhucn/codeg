"use client"

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { Activity, Coins } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { SegmentedFilter } from "@/components/token-usage/token-usage-filters"
import { useElementWidth } from "@/hooks/use-element-width"
import { usageLimitsHistory } from "@/lib/api"
import type {
  UsageLimitsHistorySnapshot,
  UsageReport,
  UsageReportHistory,
  UsageWindow,
} from "@/lib/types"
import { figuresOf, formatMoney, maskAccount } from "@/lib/usage-limits/format"
import { formatPaceRate, formatPaceSpan } from "@/lib/usage-limits/pacing"
import {
  buildCreditsTrendModel,
  buildNonCollidingAxisTicks,
  buildQuotaBarModel,
  buildQuotaTrendModel,
  reportHasCredits,
  resolveQuotaYDomain,
  TARGET_PACE_COLOR,
  TREND_RANGE_HOURS,
  type CreditsSeries,
  type QuotaBarBucket,
  type QuotaSeries,
  type TrendRange,
} from "@/lib/usage-limits/trends"
import type { LimitsReadout } from "@/lib/usage-limits/view-prefs"
import { cn } from "@/lib/utils"
import { reportIconAgent, useReportTitle } from "./usage-limit-card"

const CHART_HEIGHT = 188
const PAD_LEFT = 36
const PAD_RIGHT = 12
const PAD_TOP = 14
const BAR_PAD_TOP = 20
const PAD_BOTTOM = 24
const FIVE_HOUR_CAP_COLOR = "#38bdf8"
const RECORD_SEP = "\u001e"
const FIELD_SEP = "\u001f"

function reportHasFigures(report: UsageReport): boolean {
  return (
    report.state.kind === "available" ||
    (report.state.kind === "unavailable" && report.state.last !== null)
  )
}

function reportRefreshToken(report: UsageReport): string {
  return [
    report.account_label ?? "",
    report.plan_label ?? "",
    report.provider_name ?? "",
    report.state.kind,
    report.state.kind === "unavailable" && report.state.last !== null
      ? "1"
      : "0",
    report.succeeded_at ?? "",
    report.live_at ?? "",
  ].join(FIELD_SEP)
}

function parseRefreshKey(key: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!key) return map
  for (const entry of key.split(RECORD_SEP)) {
    const idx = entry.indexOf(FIELD_SEP)
    if (idx === -1) continue
    map.set(entry.slice(0, idx), entry.slice(idx + 1))
  }
  return map
}

function formatClock(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms))
}

function formatAxisTime(ms: number, range: TrendRange, locale: string): string {
  if (range === "5h" || range === "24h") {
    return formatClock(ms, locale)
  }
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
  }).format(new Date(ms))
}

function formatTooltipTime(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms))
}

function formatBucketRange(
  bucket: QuotaBarBucket,
  range: "7d" | "30d",
  locale: string
): string {
  const day = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
  }).format(new Date(bucket.startMs))
  if (range === "30d") return day
  return `${day} ${formatClock(bucket.startMs, locale)}–${formatClock(bucket.endMs, locale)}`
}

function roundedTopBarPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): string {
  const rr = Math.max(0, Math.min(r, w / 2, h))
  const x2 = x + w
  const y2 = y + h
  return [
    `M${x.toFixed(1)},${y2.toFixed(1)}`,
    `L${x.toFixed(1)},${(y + rr).toFixed(1)}`,
    `Q${x.toFixed(1)},${y.toFixed(1)} ${(x + rr).toFixed(1)},${y.toFixed(1)}`,
    `L${(x2 - rr).toFixed(1)},${y.toFixed(1)}`,
    `Q${x2.toFixed(1)},${y.toFixed(1)} ${x2.toFixed(1)},${(y + rr).toFixed(1)}`,
    `L${x2.toFixed(1)},${y2.toFixed(1)}`,
    "Z",
  ].join(" ")
}

function formatCreditsValue(
  value: number,
  unitLabel: string,
  locale: string
): string {
  if (unitLabel === "credits") {
    return Number.isInteger(value) ? String(value) : value.toFixed(1)
  }
  return formatMoney(value, unitLabel, locale)
}

function xScale(
  ms: number,
  domainStart: number,
  domainEnd: number,
  plotWidth: number
): number {
  const span = Math.max(1, domainEnd - domainStart)
  const clamped = Math.max(domainStart, Math.min(domainEnd, ms))
  return PAD_LEFT + ((clamped - domainStart) / span) * plotWidth
}

function findNearestTimestamp(
  timestamps: number[],
  targetMs: number
): number | null {
  if (timestamps.length === 0) return null
  let best = timestamps[0]
  let bestDiff = Math.abs(best - targetMs)
  for (let i = 1; i < timestamps.length; i += 1) {
    const diff = Math.abs(timestamps[i] - targetMs)
    if (diff < bestDiff) {
      best = timestamps[i]
      bestDiff = diff
    }
  }
  return best
}

function toLinePath(
  points: ReadonlyArray<{ ms: number; value: number }>,
  xOf: (ms: number) => number,
  yOf: (value: number) => number
): string {
  return points
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${xOf(pt.ms)},${yOf(pt.value)}`)
    .join(" ")
}

function useWindowLabel() {
  const t = useTranslations("UsageLimits")
  return useCallback(
    (
      id: string,
      kind: QuotaSeries["kind"],
      scopeLabel?: string | null,
      hideScope = false
    ) => {
      let base: string
      if (id === "five_hour") base = t("trends.windowFiveHour")
      else if (id === "monthly_spend") base = t("window.monthlySpend")
      else if (kind === "session") base = t("window.session")
      else if (kind === "weekly") base = t("window.weekly")
      else if (kind === "monthly") base = t("window.monthly")
      else base = id
      return scopeLabel && !hideScope ? `${base} · ${scopeLabel}` : base
    },
    [t]
  )
}

export function UsageLimitsTrendsSection({
  reports,
  readout,
  now,
}: {
  reports: UsageReport[]
  readout: LimitsReadout
  now: number
}) {
  const t = useTranslations("UsageLimits")
  const reportTitle = useReportTitle()
  const [range, setRange] = useState<TrendRange>("24h")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [historyState, setHistoryState] = useState<{
    snapshot: UsageLimitsHistorySnapshot
    tokensById: Map<string, string>
  } | null>(null)
  const [loading, setLoading] = useState(true)

  const reportMap = useMemo(
    () => new Map(reports.map((r) => [r.id, r])),
    [reports]
  )

  const reportTokens = useMemo(
    () => new Map(reports.map((r) => [r.id, reportRefreshToken(r)])),
    [reports]
  )

  const refreshKey = useMemo(
    () =>
      Array.from(reportTokens.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, token]) => `${id}${FIELD_SEP}${token}`)
        .join(RECORD_SEP),
    [reportTokens]
  )

  useEffect(() => {
    let cancelled = false
    const hours = TREND_RANGE_HOURS[range]
    const fetchedTokens = parseRefreshKey(refreshKey)
    usageLimitsHistory(hours)
      .then((next) => {
        if (!cancelled) {
          setHistoryState({ snapshot: next, tokensById: fetchedTokens })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistoryState({
            snapshot: { reports: [] },
            tokensById: fetchedTokens,
          })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [range, refreshKey])

  const history: UsageLimitsHistorySnapshot | null = useMemo(() => {
    if (!historyState) return null
    const filtered = historyState.snapshot.reports.filter((item) => {
      const report = reportMap.get(item.report_id)
      if (!report) return false
      if (
        historyState.tokensById.get(item.report_id) ===
        reportTokens.get(item.report_id)
      ) {
        return true
      }
      if (
        !reportHasFigures(report) &&
        report.succeeded_at === null &&
        report.live_at === null
      ) {
        return false
      }
      return item.account_label === report.account_label
    })
    return { reports: filtered }
  }, [historyState, reportMap, reportTokens])

  const selectableReports = useMemo(
    () => (reports.length > 0 ? reports : []),
    [reports]
  )

  const activeId = useMemo(() => {
    if (selectedId && reportMap.has(selectedId)) return selectedId
    const withFiveHour = selectableReports.find((r) => {
      const h = history?.reports.find((item) => item.report_id === r.id)
      return h?.points.some((p) =>
        p.windows.some((w) => w.id === "five_hour" || w.duration_mins === 300)
      )
    })
    return withFiveHour?.id ?? selectableReports[0]?.id ?? null
  }, [selectedId, reportMap, selectableReports, history])

  const activeReport = activeId ? (reportMap.get(activeId) ?? null) : null
  const liveWindows: UsageWindow[] = useMemo(() => {
    if (!activeReport) return []
    return figuresOf(activeReport.state)?.windows ?? []
  }, [activeReport])

  const activeHistory: UsageReportHistory | null = useMemo(
    () => history?.reports.find((r) => r.report_id === activeId) ?? null,
    [history, activeId]
  )

  const baseQuotaModel = useMemo(
    () =>
      buildQuotaTrendModel(activeHistory, range, now, readout, {
        liveWindows,
      }),
    [activeHistory, range, now, readout, liveWindows]
  )

  const quotaModels = useMemo(() => {
    if (baseQuotaModel.scopes.length > 1) {
      return baseQuotaModel.scopes.map((scope) =>
        buildQuotaTrendModel(activeHistory, range, now, readout, {
          liveWindows,
          scopeFilter: scope,
        })
      )
    }
    return [baseQuotaModel]
  }, [baseQuotaModel, activeHistory, range, now, readout, liveWindows])

  const creditsModel = useMemo(
    () => buildCreditsTrendModel(activeHistory, range, now),
    [activeHistory, range, now]
  )

  const activeHasCredits = reportHasCredits(activeHistory)
  const hasQuotaData = quotaModels.some((m) => m.series.length > 0)
  const hasCreditsData = creditsModel.series.length > 0 || activeHasCredits
  const showQuotaCards = loading || hasQuotaData || !hasCreditsData
  const showCreditsCard = hasCreditsData

  if (selectableReports.length === 0) {
    return null
  }

  return (
    <section
      className="mt-5 space-y-3"
      data-testid="usage-limits-trends"
      aria-label={t("trends.title")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[0.8125rem] font-semibold">{t("trends.title")}</h2>
        <div className="ms-auto">
          <SegmentedFilter
            ariaLabel={t("trends.rangeLabel")}
            value={range}
            onChange={(next) => setRange(next as TrendRange)}
            options={[
              { value: "5h", label: t("trends.range5h") },
              { value: "24h", label: t("trends.range24h") },
              { value: "7d", label: t("trends.range7d") },
              { value: "30d", label: t("trends.range30d") },
            ]}
          />
        </div>
      </div>

      {selectableReports.length > 1 ? (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="tablist"
          aria-label={t("trends.accountSelectorLabel")}
        >
          {selectableReports.map((report) => {
            const iconAgent = reportIconAgent(report)
            const selected = report.id === activeId
            const title = reportTitle(report)
            const masked = report.account_label
              ? maskAccount(report.account_label)
              : null
            return (
              <button
                key={report.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setSelectedId(report.id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors",
                  selected
                    ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                    : "border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                {iconAgent ? (
                  <AgentIcon
                    agentType={iconAgent}
                    className="size-3.5 shrink-0"
                  />
                ) : null}
                <span>{title}</span>
                {masked ? (
                  <span className="max-w-32 truncate text-[0.6875rem] opacity-75">
                    {masked}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        {showQuotaCards
          ? quotaModels.map((model) => (
              <QuotaTrendCard
                key={model.activeScope ?? "default"}
                model={model}
                range={range}
                readout={readout}
                loading={loading}
              />
            ))
          : null}
        {showCreditsCard ? (
          <CreditsTrendCard
            model={creditsModel}
            range={range}
            loading={loading}
            activeHasCredits={activeHasCredits}
          />
        ) : null}
      </div>
    </section>
  )
}

function QuotaTrendCard({
  model,
  range,
  readout,
  loading,
}: {
  model: ReturnType<typeof buildQuotaTrendModel>
  range: TrendRange
  readout: LimitsReadout
  loading: boolean
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const windowLabel = useWindowLabel()
  const clipId = useId()
  const hatchId = useId()
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const [hoverMs, setHoverMs] = useState<number | null>(null)
  const [hoverBucketKey, setHoverBucketKey] = useState<string | null>(null)
  const [selectedBarSeriesKey, setSelectedBarSeriesKey] = useState<
    string | null
  >(null)
  const [showPlan, setShowPlan] = useState(true)
  const [showForecast, setShowForecast] = useState(true)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const isLongRange = range === "7d" || range === "30d"
  const plotTop = isLongRange ? BAR_PAD_TOP : PAD_TOP
  const plotWidth = Math.max(0, width - PAD_LEFT - PAD_RIGHT)
  const plotHeight = CHART_HEIGHT - plotTop - PAD_BOTTOM
  const hideSeriesScope = model.activeScope !== null && model.scopes.length > 1

  const tzOffsetMs = useMemo(
    () => new Date(model.nowMs).getTimezoneOffset() * 60_000,
    [model.nowMs]
  )

  const barModel = useMemo(
    () =>
      isLongRange
        ? buildQuotaBarModel(model, range, readout, {
            seriesKey: selectedBarSeriesKey,
            tzOffsetMs,
            includeForecast: showForecast,
          })
        : null,
    [
      isLongRange,
      model,
      range,
      readout,
      selectedBarSeriesKey,
      tzOffsetMs,
      showForecast,
    ]
  )

  const activeBarSeries = useMemo(
    () =>
      barModel
        ? (model.series.find((s) => s.key === barModel.seriesKey) ?? null)
        : null,
    [barModel, model.series]
  )

  const guide = isLongRange ? (barModel?.guide ?? null) : model.primaryGuide

  const yDomain = useMemo(
    () =>
      isLongRange
        ? { min: 0, max: 100, ticks: [0, 50, 100] as const, isZoomed: false }
        : resolveQuotaYDomain(model.series, guide, readout, showPlan),
    [isLongRange, model.series, guide, readout, showPlan]
  )
  const { min: yMin, max: yMax, ticks: yTicks, isZoomed } = yDomain
  const ySpan = Math.max(1, yMax - yMin)

  const domainStartMs = barModel ? barModel.domainStartMs : model.domainStartMs
  const domainEndMs = barModel ? barModel.domainEndMs : model.domainEndMs

  const allTimestamps = useMemo(() => {
    const seen = new Set<number>()
    for (const s of model.series) {
      for (const p of s.points) seen.add(p.ms)
    }
    return Array.from(seen).sort((a, b) => a - b)
  }, [model.series])

  const yPos = useCallback(
    (value: number) => plotTop + (1 - (value - yMin) / ySpan) * plotHeight,
    [plotHeight, plotTop, yMin, ySpan]
  )

  const xOf = useCallback(
    (ms: number) => xScale(ms, domainStartMs, domainEndMs, plotWidth),
    [domainStartMs, domainEndMs, plotWidth]
  )

  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!svgRef.current || plotWidth <= 0) return
    const rect = svgRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left - PAD_LEFT
    const ratio = Math.max(0, Math.min(1, x / plotWidth))
    const targetMs = domainStartMs + ratio * (domainEndMs - domainStartMs)

    if (barModel) {
      let best: QuotaBarBucket | null = null
      let bestDiff = barModel.bucketMs * 0.75
      for (const bucket of barModel.buckets) {
        const diff = Math.abs(bucket.centerMs - targetMs)
        if (diff <= bestDiff) {
          best = bucket
          bestDiff = diff
        }
      }
      setHoverBucketKey(best ? best.key : null)
      return
    }

    if (allTimestamps.length === 0) return
    setHoverMs(findNearestTimestamp(allTimestamps, targetMs))
  }

  const cycleBands = useMemo(() => {
    if (isLongRange || plotWidth <= 0 || model.fiveHourCycles.length === 0) {
      return []
    }
    return model.fiveHourCycles
      .map((cycle) => {
        const startX = xOf(cycle.startMs)
        const endX = xOf(cycle.endMs)
        const minBandPx = cycle.isActiveNow ? 5 : 14
        if (endX - startX < minBandPx) return null
        return {
          ...cycle,
          x: startX,
          width: endX - startX,
        }
      })
      .filter((b): b is NonNullable<typeof b> => b !== null)
  }, [isLongRange, model.fiveHourCycles, plotWidth, xOf])

  const barResetMarkers = useMemo(() => {
    if (!barModel || plotWidth <= 0) return []
    let lastLabelX = -Infinity
    return barModel.resets.map((rm) => {
      const rx = xOf(rm.ms)
      const showLabel =
        rx - lastLabelX >= 36 &&
        rx >= PAD_LEFT + 12 &&
        rx <= PAD_LEFT + plotWidth - 16
      if (showLabel) lastLabelX = rx
      return { ...rm, x: rx, showLabel }
    })
  }, [barModel, plotWidth, xOf])

  const axisTicks = useMemo(() => {
    if (barModel) {
      const nowCenterMs =
        (barModel.nowBucketStartMs + barModel.nowBucketEndMs) / 2
      return buildNonCollidingAxisTicks(
        barModel.domainStartMs,
        barModel.domainEndMs,
        nowCenterMs,
        true,
        range,
        plotWidth,
        54
      )
    }
    return buildNonCollidingAxisTicks(
      model.domainStartMs,
      model.domainEndMs,
      model.nowMs,
      model.hasFutureHorizon,
      range,
      plotWidth,
      52
    )
  }, [
    barModel,
    model.domainStartMs,
    model.domainEndMs,
    model.nowMs,
    model.hasFutureHorizon,
    range,
    plotWidth,
  ])

  const hoveredBucket = useMemo(() => {
    if (!barModel || hoverBucketKey === null) return null
    return barModel.buckets.find((b) => b.key === hoverBucketKey) ?? null
  }, [barModel, hoverBucketKey])

  const hoverRows = useMemo(() => {
    if (barModel) {
      if (!hoveredBucket || !activeBarSeries) return []
      const rows: {
        key: string
        label: string
        color: string
        value: number
      }[] = [
        {
          key: activeBarSeries.key,
          label: activeBarSeries.isFiveHour
            ? readout === "left"
              ? t("trends.fiveHourPeakLeft")
              : t("trends.fiveHourPeakUsed")
            : windowLabel(
                activeBarSeries.id,
                activeBarSeries.kind,
                activeBarSeries.scopeLabel,
                hideSeriesScope
              ),
          color: activeBarSeries.color,
          value: hoveredBucket.value,
        },
      ]
      for (const extra of hoveredBucket.extras) {
        const s = model.series.find((item) => item.key === extra.seriesKey)
        if (!s) continue
        rows.push({
          key: s.key,
          label: extra.isPeak
            ? readout === "left"
              ? t("trends.fiveHourPeakLeft")
              : t("trends.fiveHourPeakUsed")
            : windowLabel(s.id, s.kind, s.scopeLabel, hideSeriesScope),
          color: extra.isPeak ? FIVE_HOUR_CAP_COLOR : s.color,
          value: extra.value,
        })
      }
      return rows
    }

    if (hoverMs === null) return []
    return model.series
      .map((s) => {
        const pt = s.points.find((p) => p.ms === hoverMs)
        if (!pt) return null
        const activeCycle = s.isFiveHour
          ? s.fiveHourCycles.find((c) => pt.ms >= c.startMs && pt.ms <= c.endMs)
          : undefined
        if (s.isFiveHour && !activeCycle) return null
        const baseLabel = windowLabel(
          s.id,
          s.kind,
          s.scopeLabel,
          hideSeriesScope
        )
        const label = activeCycle
          ? `${baseLabel} (${formatClock(activeCycle.startMs, locale)}–${formatClock(activeCycle.endMs, locale)})`
          : baseLabel
        return {
          key: s.key,
          label,
          color: s.color,
          value: pt.value,
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
  }, [
    barModel,
    hoveredBucket,
    activeBarSeries,
    hoverMs,
    model.series,
    readout,
    t,
    windowLabel,
    hideSeriesScope,
    locale,
  ])

  const hoverX = useMemo(() => {
    if (plotWidth <= 0) return null
    if (barModel) {
      return hoveredBucket ? xOf(hoveredBucket.centerMs) : null
    }
    return hoverMs !== null ? xOf(hoverMs) : null
  }, [barModel, hoveredBucket, hoverMs, plotWidth, xOf])

  const nowX = useMemo(() => {
    if (plotWidth <= 0) return null
    if (barModel) {
      return barModel.domainEndMs > barModel.nowBucketEndMs + 60_000
        ? xOf(barModel.nowBucketEndMs)
        : null
    }
    return model.hasFutureHorizon ? xOf(model.nowMs) : null
  }, [barModel, model.hasFutureHorizon, model.nowMs, plotWidth, xOf])

  const shortfallText = (() => {
    const shortfallMs =
      guide?.pacing.projectedExhaustion?.shortfallMs ??
      (guide?.exhaustAtMs !== null && guide?.exhaustAtMs !== undefined
        ? Math.max(0, guide.cycleEndMs - guide.exhaustAtMs)
        : null)
    if (shortfallMs === null || shortfallMs <= 0) return null
    const span = formatPaceSpan(shortfallMs)
    if (span.kind === "days") return t("pacing.spanDays", { count: span.days })
    if (span.kind === "hours") {
      return t("pacing.spanHours", { count: span.hours })
    }
    return t("pacing.spanMinutes", { count: span.minutes })
  })()

  const summaryNote = (() => {
    if (!guide || (!showPlan && !showForecast)) return null
    const parts: string[] = []
    if (
      guide.pacing.burnRatePerUnit !== null &&
      guide.pacing.status !== "exhausted"
    ) {
      parts.push(
        t(
          guide.pacing.unit === "day"
            ? "pacing.burnRateDay"
            : "pacing.burnRateHour",
          { rate: formatPaceRate(guide.pacing.burnRatePerUnit, locale) }
        )
      )
    }
    if (showForecast && shortfallText) {
      parts.push(t("pacing.projectedEarly", { span: shortfallText }))
    } else if (
      showForecast &&
      guide.projectedLeftAtReset !== null &&
      guide.projectedUsedAtReset !== null
    ) {
      parts.push(
        readout === "left"
          ? t("trends.projectedAtResetLeft", {
              pct: Math.round(guide.projectedLeftAtReset),
            })
          : t("trends.projectedAtResetUsed", {
              pct: Math.round(guide.projectedUsedAtReset),
            })
      )
    } else if (showPlan) {
      if (guide.pacing.remainingBudget.kind === "per_day") {
        parts.push(
          t("pacing.budgetPerDay", {
            rate: formatPaceRate(guide.pacing.remainingBudget.rate, locale),
          })
        )
      } else if (guide.pacing.remainingBudget.kind === "per_hour") {
        parts.push(
          t("pacing.budgetPerHour", {
            rate: formatPaceRate(guide.pacing.remainingBudget.rate, locale),
          })
        )
      }
    }
    return parts.length > 0 ? parts.join(" · ") : null
  })()

  const forecastStroke =
    guide?.exhaustAtMs !== null
      ? "var(--destructive)"
      : guide?.pacing.status === "fast"
        ? "#f59e0b"
        : (guide?.color ?? TARGET_PACE_COLOR)

  const showRiskWedge =
    !isLongRange &&
    showPlan &&
    showForecast &&
    guide?.forecastSegment !== null &&
    guide?.forecastSegment !== undefined &&
    guide.planAtAnchor !== null &&
    guide.planAtForecastEnd !== null &&
    guide.pacing.status === "too_fast"

  const cardTitle = model.activeScope
    ? `${t("trends.quotaTitle")} · ${model.activeScope}`
    : t("trends.quotaTitle")

  return (
    <div
      className="flex flex-col rounded-xl border border-border bg-card p-3"
      data-testid="usage-quota-trend-card"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex items-center gap-1.5">
          <Activity
            className="size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <h3 className="text-xs font-semibold">{cardTitle}</h3>
        </div>

        <div className="ms-auto flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground tabular-nums">
          {summaryNote ? (
            <span
              data-testid="quota-guide-summary"
              className={cn(
                shortfallText
                  ? guide?.pacing.status === "too_fast"
                    ? "font-medium text-destructive"
                    : "font-medium text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground"
              )}
            >
              {summaryNote}
            </span>
          ) : null}
          {summaryNote ? <span aria-hidden="true">·</span> : null}
          <span>
            {readout === "left" ? t("readoutLeft") : t("readoutUsed")}
          </span>
        </div>
      </div>

      {model.series.length > 0 ? (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-muted-foreground">
          {model.series.map((s) => {
            if (!barModel) {
              return (
                <span key={s.key} className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block h-0.5 w-3 rounded-full"
                    style={{ backgroundColor: s.color }}
                    aria-hidden="true"
                  />
                  <span>
                    {windowLabel(s.id, s.kind, s.scopeLabel, hideSeriesScope)}
                  </span>
                </span>
              )
            }
            const isBar = s.key === barModel.seriesKey
            const isOverlay = barModel.overlaySeriesKeys.includes(s.key)
            const isFiveHourCap = s.isFiveHour && !isBar
            const label = isFiveHourCap
              ? readout === "left"
                ? t("trends.fiveHourPeakLeft")
                : t("trends.fiveHourPeakUsed")
              : windowLabel(s.id, s.kind, s.scopeLabel, hideSeriesScope)
            return (
              <button
                key={s.key}
                type="button"
                aria-pressed={isBar}
                onClick={() => setSelectedBarSeriesKey(s.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 transition-colors hover:text-foreground",
                  isBar && "font-medium text-foreground"
                )}
              >
                {isBar ? (
                  <span
                    className="inline-block size-2 rounded-[2px]"
                    style={{ backgroundColor: s.color }}
                    aria-hidden="true"
                  />
                ) : isFiveHourCap ? (
                  <span
                    className="inline-block h-[3px] w-2.5 rounded-full"
                    style={{ backgroundColor: FIVE_HOUR_CAP_COLOR }}
                    aria-hidden="true"
                  />
                ) : isOverlay ? (
                  <span
                    className="inline-block h-0.5 w-3 rounded-full"
                    style={{ backgroundColor: s.color }}
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className="inline-block size-2 rounded-[2px] opacity-35"
                    style={{ backgroundColor: s.color }}
                    aria-hidden="true"
                  />
                )}
                <span>{label}</span>
              </button>
            )
          })}
          {guide ? (
            <>
              <button
                type="button"
                aria-pressed={showPlan}
                onClick={() => setShowPlan((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 transition-opacity hover:text-foreground",
                  !showPlan && "opacity-40"
                )}
              >
                <span
                  className="inline-block h-0 w-3 border-t border-dashed"
                  style={{ borderColor: TARGET_PACE_COLOR }}
                  aria-hidden="true"
                />
                <span>{t("trends.planToggle")}</span>
              </button>
              <button
                type="button"
                aria-pressed={showForecast}
                onClick={() => setShowForecast((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 transition-opacity hover:text-foreground",
                  !showForecast && "opacity-40"
                )}
              >
                {barModel ? (
                  <span
                    className="inline-block size-2 rounded-[2px] border border-dashed"
                    style={{
                      borderColor: forecastStroke,
                      backgroundColor:
                        "color-mix(in srgb, currentColor 12%, transparent)",
                    }}
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className="inline-block h-0 w-3 border-t-[1.5px] border-dashed"
                    style={{ borderColor: forecastStroke }}
                    aria-hidden="true"
                  />
                )}
                <span>{t("trends.forecastToggle")}</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      <div ref={ref} className="relative min-h-[188px] w-full">
        {loading && model.series.length === 0 ? (
          <div className="flex h-[188px] items-center justify-center text-xs text-muted-foreground">
            {t("trends.loading")}
          </div>
        ) : model.series.length === 0 ? (
          <div className="flex h-[188px] items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {t("trends.noQuotaData")}
          </div>
        ) : width > 0 ? (
          <>
            <svg
              ref={svgRef}
              width={width}
              height={CHART_HEIGHT}
              role="img"
              aria-label={cardTitle}
              className="block overflow-visible"
              onMouseMove={handleMove}
              onMouseLeave={() => {
                setHoverMs(null)
                setHoverBucketKey(null)
              }}
            >
              <defs>
                <clipPath id={clipId}>
                  <rect
                    x={PAD_LEFT - 1}
                    y={plotTop - 3}
                    width={plotWidth + 2}
                    height={plotHeight + 6}
                  />
                </clipPath>
                {barModel ? (
                  <pattern
                    id={hatchId}
                    width={6}
                    height={6}
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <line
                      x1={0}
                      y1={0}
                      x2={0}
                      y2={6}
                      stroke="currentColor"
                      strokeOpacity={0.07}
                      strokeWidth={1.5}
                    />
                  </pattern>
                ) : null}
              </defs>

              {barModel && nowX !== null && PAD_LEFT + plotWidth - nowX > 2 ? (
                <rect
                  x={nowX}
                  y={plotTop}
                  width={PAD_LEFT + plotWidth - nowX}
                  height={plotHeight}
                  rx={2}
                  fill={`url(#${hatchId})`}
                />
              ) : null}

              {cycleBands.map((band) => (
                <rect
                  key={band.key}
                  data-testid="five-hour-range-band"
                  data-cycle-active={band.isActiveNow ? "true" : "false"}
                  x={band.x}
                  y={plotTop}
                  width={band.width}
                  height={plotHeight}
                  rx={4}
                  fill={band.color}
                  fillOpacity={band.isActiveNow ? 0.075 : 0.04}
                />
              ))}

              {yTicks.map((tick, idx) => {
                const y = yPos(tick)
                const isBaseline = idx === 0
                const dashedFloor = isBaseline && isZoomed && readout === "left"
                return (
                  <g key={tick}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={PAD_LEFT + plotWidth}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={isBaseline ? 0.16 : 0.06}
                      strokeWidth={1}
                      strokeDasharray={dashedFloor ? "3 3" : undefined}
                    />
                    <text
                      x={PAD_LEFT - 6}
                      y={y + 3}
                      textAnchor="end"
                      fill="currentColor"
                      fillOpacity={0.5}
                      fontSize={10}
                      className="tabular-nums"
                    >
                      {tick}%
                    </text>
                  </g>
                )
              })}

              {barResetMarkers.map((rm) => (
                <g key={rm.key} data-testid="quota-bar-reset-marker">
                  <line
                    x1={rm.x}
                    y1={plotTop - 4}
                    x2={rm.x}
                    y2={plotTop + plotHeight}
                    stroke="currentColor"
                    strokeOpacity={0.24}
                    strokeWidth={1}
                    strokeDasharray="2.5 2.5"
                  />
                  {rm.showLabel ? (
                    <text
                      x={rm.x}
                      y={plotTop - 8}
                      textAnchor="middle"
                      fill="currentColor"
                      fillOpacity={0.62}
                      fontSize={9}
                    >
                      {t("trends.resetMarker")}
                    </text>
                  ) : null}
                </g>
              ))}

              {nowX !== null ? (
                <line
                  data-testid="quota-now-marker"
                  x1={nowX}
                  y1={plotTop}
                  x2={nowX}
                  y2={plotTop + plotHeight}
                  stroke="currentColor"
                  strokeOpacity={0.2}
                  strokeWidth={1}
                  strokeDasharray="2 2"
                />
              ) : null}

              <g clipPath={`url(#${clipId})`}>
                {barModel ? (
                  <>
                    {hoveredBucket ? (
                      <rect
                        x={xOf(hoveredBucket.startMs)}
                        y={plotTop}
                        width={Math.max(
                          2,
                          xOf(hoveredBucket.endMs) - xOf(hoveredBucket.startMs)
                        )}
                        height={plotHeight}
                        rx={2}
                        fill="currentColor"
                        fillOpacity={0.05}
                      />
                    ) : null}

                    {barModel.buckets.map((bucket) => {
                      const sx1 = xOf(bucket.startMs)
                      const sx2 = xOf(bucket.endMs)
                      const slotW = sx2 - sx1
                      const gap = Math.max(1.6, Math.min(3.4, slotW * 0.28))
                      const barW = Math.max(2.2, slotW - gap)
                      const barX = sx1 + gap / 2
                      const rawH = (bucket.value / 100) * plotHeight
                      const barH = bucket.value > 0 ? Math.max(2, rawH) : 2
                      const barY = plotTop + plotHeight - barH
                      const r = Math.min(2.8, barW / 2, barH)
                      const d = roundedTopBarPath(barX, barY, barW, barH, r)
                      const isHovered = bucket.key === hoverBucketKey
                      const color = activeBarSeries?.color ?? "#8b5cf6"

                      if (bucket.isForecast) {
                        return (
                          <path
                            key={bucket.key}
                            data-testid="quota-bar-column"
                            data-bar-forecast="true"
                            d={d}
                            fill={forecastStroke}
                            fillOpacity={isHovered ? 0.32 : 0.18}
                            stroke={forecastStroke}
                            strokeOpacity={isHovered ? 0.95 : 0.7}
                            strokeWidth={1.1}
                            strokeDasharray="2.5 2"
                          />
                        )
                      }

                      const baseOpacity = activeBarSeries?.isFiveHour
                        ? bucket.isCurrentCycle
                          ? 0.88
                          : 0.18
                        : bucket.isCurrentCycle
                          ? 0.84
                          : 0.36
                      return (
                        <path
                          key={bucket.key}
                          data-testid="quota-bar-column"
                          data-bar-forecast="false"
                          d={d}
                          fill={color}
                          fillOpacity={isHovered ? 1 : baseOpacity}
                        />
                      )
                    })}

                    {showPlan && guide?.planSegment ? (
                      <line
                        data-testid="quota-plan-line"
                        x1={xOf(guide.planSegment.x1Ms)}
                        y1={yPos(guide.planSegment.y1)}
                        x2={xOf(guide.planSegment.x2Ms)}
                        y2={yPos(guide.planSegment.y2)}
                        stroke={TARGET_PACE_COLOR}
                        strokeOpacity={0.7}
                        strokeWidth={1.25}
                        strokeDasharray="2 3"
                      />
                    ) : null}

                    {barModel.overlaySeriesKeys.map((oKey) => {
                      const os = model.series.find((s) => s.key === oKey)
                      if (!os) return null
                      return (
                        <g key={os.key}>
                          {os.cycleEpisodes.map((pts, epIdx) =>
                            pts.length > 1 ? (
                              <path
                                key={`${os.key}:ov:${epIdx}`}
                                d={toLinePath(pts, xOf, yPos)}
                                fill="none"
                                stroke={os.color}
                                strokeWidth={1.65}
                                strokeOpacity={0.9}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            ) : pts.length === 1 ? (
                              <circle
                                key={`${os.key}:ov-pt:${epIdx}`}
                                cx={xOf(pts[0].ms)}
                                cy={yPos(pts[0].value)}
                                r={2.5}
                                fill={os.color}
                                stroke="var(--card)"
                                strokeWidth={1.5}
                              />
                            ) : null
                          )}
                        </g>
                      )
                    })}

                    {!activeBarSeries?.isFiveHour
                      ? barModel.buckets.map((bucket) => {
                          if (bucket.isForecast) return null
                          const peak5h = bucket.extras.find((e) => e.isPeak)
                          if (!peak5h) return null
                          const sx1 = xOf(bucket.startMs)
                          const sx2 = xOf(bucket.endMs)
                          const slotW = sx2 - sx1
                          const gap = Math.max(1.6, Math.min(3.4, slotW * 0.28))
                          const barW = Math.max(2.2, slotW - gap)
                          const capX = sx1 + gap / 2
                          const capY = yPos(peak5h.value) - 1.3
                          return (
                            <rect
                              key={`${bucket.key}:5h`}
                              data-testid="quota-bar-five-hour-cap"
                              x={capX}
                              y={capY}
                              width={barW}
                              height={2.6}
                              rx={1.3}
                              fill={FIVE_HOUR_CAP_COLOR}
                              stroke="var(--card)"
                              strokeWidth={0.9}
                            />
                          )
                        })
                      : null}
                  </>
                ) : (
                  <>
                    {showRiskWedge && guide?.forecastSegment ? (
                      <polygon
                        points={[
                          `${xOf(guide.forecastSegment.x1Ms)},${yPos(guide.forecastSegment.y1)}`,
                          `${xOf(guide.forecastSegment.x2Ms)},${yPos(guide.forecastSegment.y2)}`,
                          `${xOf(guide.forecastSegment.x2Ms)},${yPos(guide.planAtForecastEnd!)}`,
                          `${xOf(guide.forecastSegment.x1Ms)},${yPos(guide.planAtAnchor!)}`,
                        ].join(" ")}
                        fill="#ef4444"
                        fillOpacity={0.08}
                      />
                    ) : null}

                    {showPlan && guide?.planSegment ? (
                      <line
                        data-testid="quota-plan-line"
                        x1={xOf(guide.planSegment.x1Ms)}
                        y1={yPos(guide.planSegment.y1)}
                        x2={xOf(guide.planSegment.x2Ms)}
                        y2={yPos(guide.planSegment.y2)}
                        stroke={TARGET_PACE_COLOR}
                        strokeOpacity={0.65}
                        strokeWidth={1.25}
                        strokeDasharray="2 3"
                      />
                    ) : null}

                    {hoverX !== null ? (
                      <line
                        x1={hoverX}
                        y1={plotTop}
                        x2={hoverX}
                        y2={plotTop + plotHeight}
                        stroke="currentColor"
                        strokeOpacity={0.28}
                        strokeDasharray="2 2"
                      />
                    ) : null}

                    {model.series.map((s) => {
                      const hoveredPt =
                        hoverMs !== null
                          ? s.points.find(
                              (pt) =>
                                pt.ms === hoverMs &&
                                (!s.isFiveHour ||
                                  s.fiveHourCycles.some(
                                    (c) =>
                                      pt.ms >= c.startMs && pt.ms <= c.endMs
                                  ))
                            )
                          : undefined
                      const singleEpisodePts = s.isFiveHour
                        ? s.fiveHourEpisodes
                            .filter((ep) => ep.points.length === 1)
                            .map((ep) => ep.points[0])
                        : s.cycleEpisodes
                            .filter((pts) => pts.length === 1)
                            .map((pts) => pts[0])
                      const hasIdleSegments =
                        s.isFiveHour &&
                        s.segments.some((seg) => !seg.inFiveHour)

                      return (
                        <g key={s.key}>
                          {s.isFiveHour ? (
                            <>
                              {hasIdleSegments ? (
                                <path
                                  data-five-hour-segment="outside"
                                  d=""
                                  fill="none"
                                />
                              ) : null}
                              {s.fiveHourEpisodes.map((ep) =>
                                ep.points.length > 1 ? (
                                  <path
                                    key={ep.key}
                                    data-five-hour-segment="inside"
                                    d={toLinePath(ep.points, xOf, yPos)}
                                    fill="none"
                                    stroke={s.color}
                                    strokeWidth={2}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                ) : null
                              )}
                            </>
                          ) : (
                            s.cycleEpisodes.map((pts, epIdx) =>
                              pts.length > 1 ? (
                                <path
                                  key={`${s.key}:ep:${epIdx}`}
                                  d={toLinePath(pts, xOf, yPos)}
                                  fill="none"
                                  stroke={s.color}
                                  strokeWidth={1.85}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              ) : null
                            )
                          )}
                          {singleEpisodePts.map((pt) =>
                            hoveredPt && hoveredPt.ms === pt.ms ? null : (
                              <circle
                                key={`${s.key}:single:${pt.ms}`}
                                cx={xOf(pt.ms)}
                                cy={yPos(pt.value)}
                                r={2.5}
                                fill={s.color}
                                stroke="var(--card)"
                                strokeWidth={1.5}
                              />
                            )
                          )}
                          {hoveredPt ? (
                            <circle
                              cx={xOf(hoveredPt.ms)}
                              cy={yPos(hoveredPt.value)}
                              r={3.5}
                              fill={s.color}
                              stroke="var(--card)"
                              strokeWidth={1.5}
                            />
                          ) : null}
                        </g>
                      )
                    })}

                    {showForecast && guide?.forecastSegment ? (
                      <g data-testid="quota-forecast-line">
                        <line
                          x1={xOf(guide.forecastSegment.x1Ms)}
                          y1={yPos(guide.forecastSegment.y1)}
                          x2={xOf(guide.forecastSegment.x2Ms)}
                          y2={yPos(guide.forecastSegment.y2)}
                          stroke={forecastStroke}
                          strokeWidth={1.75}
                          strokeOpacity={0.9}
                          strokeDasharray="4 3"
                          strokeLinecap="round"
                        />
                        <circle
                          cx={xOf(guide.forecastSegment.x2Ms)}
                          cy={yPos(guide.forecastSegment.y2)}
                          r={2.5}
                          fill="var(--card)"
                          stroke={forecastStroke}
                          strokeWidth={1.5}
                        />
                      </g>
                    ) : null}
                  </>
                )}
              </g>

              {axisTicks.map((tick) => {
                const tx = xOf(tick.ms)
                const anchor =
                  tick.kind === "start"
                    ? "start"
                    : tick.kind === "end"
                      ? "end"
                      : "middle"
                const label =
                  tick.kind === "now"
                    ? t("trends.nowMarker")
                    : formatAxisTime(tick.ms, range, locale)
                return (
                  <text
                    key={`${tick.kind}-${tick.ms}`}
                    x={tx}
                    y={CHART_HEIGHT - 6}
                    textAnchor={anchor}
                    fill="currentColor"
                    fillOpacity={tick.kind === "now" ? 0.8 : 0.48}
                    fontSize={10}
                    fontWeight={tick.kind === "now" ? 600 : 400}
                    className="tabular-nums"
                  >
                    {label}
                  </text>
                )
              })}
            </svg>

            {hoverRows.length > 0 && hoverX !== null ? (
              <div
                className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-lg border border-border bg-popover/95 px-2.5 py-2 text-[0.6875rem] shadow-md backdrop-blur-xs"
                style={{
                  left:
                    hoverX > width * 0.56
                      ? Math.max(8, hoverX - 188)
                      : Math.min(width - 188, hoverX + 10),
                }}
              >
                <div className="mb-1 font-medium text-foreground">
                  {hoveredBucket && isLongRange
                    ? hoveredBucket.isForecast
                      ? `${t("trends.projectedBucketPrefix")} · ${formatBucketRange(hoveredBucket, range, locale)}`
                      : formatBucketRange(hoveredBucket, range, locale)
                    : hoverMs !== null
                      ? formatTooltipTime(hoverMs, locale)
                      : null}
                </div>
                <div className="space-y-0.5">
                  {hoverRows.map((row) => (
                    <div
                      key={row.key}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: row.color }}
                        />
                        {row.label}
                      </span>
                      <span className="font-mono font-medium tabular-nums text-foreground">
                        {Math.round(row.value * 10) / 10}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function CreditsTrendCard({
  model,
  range,
  loading,
  activeHasCredits,
}: {
  model: ReturnType<typeof buildCreditsTrendModel>
  range: TrendRange
  loading: boolean
  activeHasCredits: boolean
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const [hoverMs, setHoverMs] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const plotWidth = Math.max(0, width - PAD_LEFT - PAD_RIGHT)
  const plotHeight = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM
  const { min: minVal, max: maxVal, ticks: yTicks, isZoomed } = model.yDomain

  const allTimestamps = useMemo(() => {
    const seen = new Set<number>()
    for (const s of model.series) {
      for (const p of s.points) seen.add(p.ms)
    }
    return Array.from(seen).sort((a, b) => a - b)
  }, [model.series])

  const yPos = (value: number) => {
    const span = Math.max(1e-6, maxVal - minVal)
    return (
      PAD_TOP +
      (1 - Math.max(0, Math.min(1, (value - minVal) / span))) * plotHeight
    )
  }

  const axisTicks = useMemo(
    () =>
      buildNonCollidingAxisTicks(
        model.domainStartMs,
        model.domainEndMs,
        model.domainEndMs,
        false,
        range,
        plotWidth,
        52
      ),
    [model.domainStartMs, model.domainEndMs, range, plotWidth]
  )

  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!svgRef.current || plotWidth <= 0 || allTimestamps.length === 0) return
    const rect = svgRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left - PAD_LEFT
    const ratio = Math.max(0, Math.min(1, x / plotWidth))
    const targetMs =
      model.domainStartMs + ratio * (model.domainEndMs - model.domainStartMs)
    setHoverMs(findNearestTimestamp(allTimestamps, targetMs))
  }

  const labelForCredits = useCallback(
    (series: CreditsSeries) => {
      if (series.id === "reset_credits") return t("trends.resetCreditsSeries")
      if (series.mode === "used") {
        return `${series.label} · ${t("readoutUsed")}`
      }
      return `${series.label} · ${t("readoutLeft")}`
    },
    [t]
  )

  const hoverRows = useMemo(() => {
    if (hoverMs === null) return []
    return model.series
      .map((s) => {
        const pt = s.points.find((p) => p.ms === hoverMs)
        if (!pt) return null
        return {
          key: s.key,
          label: labelForCredits(s),
          color: s.color,
          valueText: formatCreditsValue(pt.value, s.unitLabel, locale),
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
  }, [hoverMs, model.series, labelForCredits, locale])

  const hoverX =
    hoverMs !== null && plotWidth > 0
      ? xScale(hoverMs, model.domainStartMs, model.domainEndMs, plotWidth)
      : null

  return (
    <div
      className="flex flex-col rounded-xl border border-border bg-card p-3"
      data-testid="usage-credits-trend-card"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Coins className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <h3 className="text-xs font-semibold">{t("trends.creditsTitle")}</h3>
      </div>

      {model.series.length > 0 ? (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-muted-foreground">
          {model.series.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-0.5 w-3 rounded-full"
                style={{ backgroundColor: s.color }}
                aria-hidden="true"
              />
              <span>{labelForCredits(s)}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div ref={ref} className="relative min-h-[188px] w-full">
        {loading && model.series.length === 0 ? (
          <div className="flex h-[188px] items-center justify-center text-xs text-muted-foreground">
            {t("trends.loading")}
          </div>
        ) : model.series.length === 0 ? (
          <div className="flex h-[188px] items-center justify-center px-4 text-center text-xs text-muted-foreground">
            <span>
              {activeHasCredits
                ? t("trends.noCreditsInRange")
                : t("trends.noCreditsData")}
            </span>
          </div>
        ) : width > 0 ? (
          <>
            <svg
              ref={svgRef}
              width={width}
              height={CHART_HEIGHT}
              role="img"
              aria-label={t("trends.creditsTitle")}
              className="block overflow-visible"
              onMouseMove={handleMove}
              onMouseLeave={() => setHoverMs(null)}
            >
              {yTicks.map((val, idx) => {
                const y = yPos(val)
                const isBase = idx === 0
                const dashedFloor = isBase && isZoomed
                return (
                  <g key={val}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={PAD_LEFT + plotWidth}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={isBase ? 0.16 : 0.06}
                      strokeWidth={1}
                      strokeDasharray={dashedFloor ? "3 3" : undefined}
                    />
                    <text
                      x={PAD_LEFT - 6}
                      y={y + 3}
                      textAnchor="end"
                      fill="currentColor"
                      fillOpacity={0.5}
                      fontSize={10}
                      className="tabular-nums"
                    >
                      {val >= 100 || Number.isInteger(val)
                        ? Math.round(val)
                        : val.toFixed(1)}
                    </text>
                  </g>
                )
              })}

              {hoverX !== null ? (
                <line
                  x1={hoverX}
                  y1={PAD_TOP}
                  x2={hoverX}
                  y2={PAD_TOP + plotHeight}
                  stroke="currentColor"
                  strokeOpacity={0.28}
                  strokeDasharray="2 2"
                />
              ) : null}

              {model.series.map((s) => {
                const xPos = (ms: number) =>
                  xScale(ms, model.domainStartMs, model.domainEndMs, plotWidth)
                const markerPt =
                  s.points.length === 1
                    ? s.points[0]
                    : hoverMs !== null
                      ? s.points.find((pt) => pt.ms === hoverMs)
                      : undefined
                return (
                  <g key={s.key}>
                    {s.points.length > 1 ? (
                      <path
                        d={toLinePath(s.points, xPos, yPos)}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ) : null}
                    {markerPt ? (
                      <circle
                        cx={xPos(markerPt.ms)}
                        cy={yPos(markerPt.value)}
                        r={hoverMs === markerPt.ms ? 3.5 : 2.5}
                        fill={s.color}
                        stroke="var(--card)"
                        strokeWidth={1.5}
                      />
                    ) : null}
                  </g>
                )
              })}

              {axisTicks.map((tick) => {
                const tx = xScale(
                  tick.ms,
                  model.domainStartMs,
                  model.domainEndMs,
                  plotWidth
                )
                const anchor =
                  tick.kind === "start"
                    ? "start"
                    : tick.kind === "end"
                      ? "end"
                      : "middle"
                return (
                  <text
                    key={`${tick.kind}-${tick.ms}`}
                    x={tx}
                    y={CHART_HEIGHT - 6}
                    textAnchor={anchor}
                    fill="currentColor"
                    fillOpacity={0.48}
                    fontSize={10}
                    className="tabular-nums"
                  >
                    {formatAxisTime(tick.ms, range, locale)}
                  </text>
                )
              })}
            </svg>

            {hoverMs !== null && hoverRows.length > 0 && hoverX !== null ? (
              <div
                className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-lg border border-border bg-popover/95 px-2.5 py-2 text-[0.6875rem] shadow-md backdrop-blur-xs"
                style={{
                  left:
                    hoverX > width * 0.58
                      ? Math.max(8, hoverX - 156)
                      : Math.min(width - 156, hoverX + 10),
                }}
              >
                <div className="mb-1 font-medium text-foreground">
                  {formatTooltipTime(hoverMs, locale)}
                </div>
                <div className="space-y-0.5">
                  {hoverRows.map((row) => (
                    <div
                      key={row.key}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: row.color }}
                        />
                        {row.label}
                      </span>
                      <span className="font-mono font-medium tabular-nums text-foreground">
                        {row.valueText}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
