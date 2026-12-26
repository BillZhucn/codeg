"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Activity, Coins } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { SegmentedFilter } from "@/components/token-usage/token-usage-filters"
import { Button } from "@/components/ui/button"
import { useElementWidth } from "@/hooks/use-element-width"
import { usageLimitsHistory } from "@/lib/api"
import type {
  UsageLimitsHistorySnapshot,
  UsageReport,
  UsageReportHistory,
} from "@/lib/types"
import { formatMoney, maskAccount } from "@/lib/usage-limits/format"
import {
  buildCreditsTrendModel,
  buildQuotaTrendModel,
  findReportsWithCredits,
  FIVE_HOUR_COLOR,
  PRE_FIVE_HOUR_COLOR,
  reportHasCredits,
  TREND_RANGE_HOURS,
  type CreditsSeries,
  type QuotaSeries,
  type TrendRange,
} from "@/lib/usage-limits/trends"
import type { LimitsReadout } from "@/lib/usage-limits/view-prefs"
import { cn } from "@/lib/utils"
import { reportIconAgent, useReportTitle } from "./usage-limit-card"

const CHART_HEIGHT = 188
const PAD_LEFT = 36
const PAD_RIGHT = 12
const PAD_TOP = 16
const PAD_BOTTOM = 24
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

function formatAxisTime(ms: number, range: TrendRange, locale: string): string {
  const date = new Date(ms)
  if (range === "5h" || range === "24h") {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date)
  }
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
  }).format(date)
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

function buildQuotaRuns(segments: QuotaSeries["segments"]) {
  const runs: {
    inFiveHour: boolean
    points: { ms: number; value: number }[]
  }[] = []
  for (const seg of segments) {
    const last = runs[runs.length - 1]
    const tail = last?.points[last.points.length - 1]
    if (
      !last ||
      last.inFiveHour !== seg.inFiveHour ||
      !tail ||
      tail.ms !== seg.x1Ms ||
      tail.value !== seg.y1
    ) {
      runs.push({
        inFiveHour: seg.inFiveHour,
        points: [
          { ms: seg.x1Ms, value: seg.y1 },
          { ms: seg.x2Ms, value: seg.y2 },
        ],
      })
    } else {
      last.points.push({ ms: seg.x2Ms, value: seg.y2 })
    }
  }
  return runs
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
    (id: string, kind: QuotaSeries["kind"]) => {
      if (id === "five_hour") return t("trends.windowFiveHour")
      if (id === "weekly") return t("window.weekly")
      if (id === "monthly") return t("window.monthly")
      if (id === "monthly_spend") return t("window.monthlySpend")
      if (id.startsWith("weekly_model:")) {
        return `${t("window.weekly")} · ${id.slice("weekly_model:".length)}`
      }
      if (id.startsWith("weekly_surface:")) {
        return `${t("window.weekly")} · ${id.slice("weekly_surface:".length)}`
      }
      if (kind === "session") return t("window.session")
      if (kind === "weekly") return t("window.weekly")
      if (kind === "monthly") return t("window.monthly")
      return id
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

  const selectableReports = useMemo(() => {
    if (reports.length > 0) return reports
    return []
  }, [reports])

  const activeId = useMemo(() => {
    if (selectedId && reportMap.has(selectedId)) return selectedId
    const withFiveHour = selectableReports.find((r) => {
      const h = history?.reports.find((item) => item.report_id === r.id)
      return h?.points.some((p) => p.windows.some((w) => w.id === "five_hour"))
    })
    return withFiveHour?.id ?? selectableReports[0]?.id ?? null
  }, [selectedId, reportMap, selectableReports, history])

  const activeHistory: UsageReportHistory | null = useMemo(
    () => history?.reports.find((r) => r.report_id === activeId) ?? null,
    [history, activeId]
  )

  const creditAlternatives = useMemo(
    () =>
      findReportsWithCredits(history).filter(
        (r) => r.report_id !== activeId && reportMap.has(r.report_id)
      ),
    [history, activeId, reportMap]
  )

  const quotaModel = useMemo(
    () => buildQuotaTrendModel(activeHistory, range, now, readout),
    [activeHistory, range, now, readout]
  )

  const creditsModel = useMemo(
    () => buildCreditsTrendModel(activeHistory, range, now),
    [activeHistory, range, now]
  )

  const activeHasCredits = reportHasCredits(activeHistory)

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
        <div className="flex items-center gap-2">
          <h2 className="text-[0.8125rem] font-semibold">
            {t("trends.title")}
          </h2>
          {quotaModel.hasFiveHour ? (
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium"
              style={{
                backgroundColor: "rgba(14, 165, 233, 0.12)",
                color: FIVE_HOUR_COLOR,
              }}
            >
              <span
                className="size-1.5 rounded-full"
                style={{ backgroundColor: FIVE_HOUR_COLOR }}
                aria-hidden="true"
              />
              {t("trends.fiveHourRangeBadge")}
            </span>
          ) : null}
        </div>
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
        <QuotaTrendCard
          model={quotaModel}
          range={range}
          readout={readout}
          loading={loading}
        />
        <CreditsTrendCard
          model={creditsModel}
          range={range}
          loading={loading}
          activeHasCredits={activeHasCredits}
          alternatives={creditAlternatives}
          reportMap={reportMap}
          onSelectReport={setSelectedId}
        />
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
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const [hoverMs, setHoverMs] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const plotWidth = Math.max(0, width - PAD_LEFT - PAD_RIGHT)
  const plotHeight = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

  const allTimestamps = useMemo(() => {
    const seen = new Set<number>()
    for (const s of model.series) {
      for (const p of s.points) seen.add(p.ms)
    }
    return Array.from(seen).sort((a, b) => a - b)
  }, [model.series])

  const yPos = (value: number) =>
    PAD_TOP + (1 - Math.max(0, Math.min(100, value)) / 100) * plotHeight

  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!svgRef.current || plotWidth <= 0 || allTimestamps.length === 0) return
    const rect = svgRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left - PAD_LEFT
    const ratio = Math.max(0, Math.min(1, x / plotWidth))
    const targetMs =
      model.domainStartMs + ratio * (model.domainEndMs - model.domainStartMs)
    setHoverMs(findNearestTimestamp(allTimestamps, targetMs))
  }

  const hasPreFiveHour = useMemo(
    () =>
      model.series.some(
        (s) => s.isFiveHour && s.segments.some((seg) => !seg.inFiveHour)
      ),
    [model.series]
  )

  const bandRect = useMemo(() => {
    if (!model.fiveHourSpan || plotWidth <= 0) return null
    const startX = xScale(
      model.fiveHourSpan.startMs,
      model.domainStartMs,
      model.domainEndMs,
      plotWidth
    )
    const endX = xScale(
      model.fiveHourSpan.endMs,
      model.domainStartMs,
      model.domainEndMs,
      plotWidth
    )
    if (endX <= startX) return null
    return { x: startX, width: endX - startX }
  }, [model.fiveHourSpan, model.domainStartMs, model.domainEndMs, plotWidth])

  const hoverRows = useMemo(() => {
    if (hoverMs === null) return []
    return model.series
      .map((s) => {
        const pt = s.points.find((p) => p.ms === hoverMs)
        if (!pt) return null
        const inside =
          s.isFiveHour &&
          model.fiveHourSpan !== null &&
          pt.ms >= model.fiveHourSpan.startMs &&
          pt.ms <= model.fiveHourSpan.endMs
        return {
          key: s.key,
          label: windowLabel(s.id, s.kind),
          color: s.isFiveHour && !inside ? PRE_FIVE_HOUR_COLOR : s.color,
          value: pt.value,
          inside,
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
  }, [hoverMs, model.series, model.fiveHourSpan, windowLabel])

  const hoverX =
    hoverMs !== null && plotWidth > 0
      ? xScale(hoverMs, model.domainStartMs, model.domainEndMs, plotWidth)
      : null

  return (
    <div
      className="flex flex-col rounded-xl border border-border bg-card p-3"
      data-testid="usage-quota-trend-card"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Activity
          className="size-3.5 text-muted-foreground"
          aria-hidden="true"
        />
        <h3 className="text-xs font-semibold">{t("trends.quotaTitle")}</h3>
        <span className="ms-auto text-[0.6875rem] text-muted-foreground">
          {readout === "left" ? t("readoutLeft") : t("readoutUsed")}
        </span>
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
              <span>{windowLabel(s.id, s.kind)}</span>
            </span>
          ))}
          {hasPreFiveHour ? (
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-0 w-3 border-t-2 border-dashed"
                style={{ borderColor: PRE_FIVE_HOUR_COLOR }}
                aria-hidden="true"
              />
              <span>{t("trends.preFiveHour")}</span>
            </span>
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
              aria-label={t("trends.quotaTitle")}
              className="block overflow-visible"
              onMouseMove={handleMove}
              onMouseLeave={() => setHoverMs(null)}
            >
              {bandRect ? (
                <g data-testid="five-hour-range-band">
                  <rect
                    x={bandRect.x}
                    y={PAD_TOP}
                    width={bandRect.width}
                    height={plotHeight}
                    fill="rgba(14, 165, 233, 0.08)"
                    rx={3}
                  />
                  <line
                    x1={bandRect.x}
                    y1={PAD_TOP}
                    x2={bandRect.x}
                    y2={PAD_TOP + plotHeight}
                    stroke="rgba(14, 165, 233, 0.45)"
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  <text
                    x={Math.min(bandRect.x + 6, width - PAD_RIGHT - 20)}
                    y={PAD_TOP + 11}
                    fill={FIVE_HOUR_COLOR}
                    fontSize={10}
                    fontWeight={600}
                  >
                    5h
                  </text>
                </g>
              ) : null}

              {[0, 25, 50, 75, 100].map((tick) => {
                const y = yPos(tick)
                return (
                  <g key={tick}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={PAD_LEFT + plotWidth}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={tick === 0 ? 0.18 : 0.08}
                      strokeWidth={1}
                    />
                    <text
                      x={PAD_LEFT - 6}
                      y={y + 3}
                      textAnchor="end"
                      fill="currentColor"
                      fillOpacity={0.55}
                      fontSize={10}
                      className="tabular-nums"
                    >
                      {tick}%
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
                  strokeOpacity={0.3}
                  strokeDasharray="2 2"
                />
              ) : null}

              {model.series.map((s) => {
                const xOf = (ms: number) =>
                  xScale(ms, model.domainStartMs, model.domainEndMs, plotWidth)
                const runs = buildQuotaRuns(s.segments)
                const markerPt =
                  s.points.length === 1
                    ? s.points[0]
                    : hoverMs !== null
                      ? s.points.find((pt) => pt.ms === hoverMs)
                      : undefined
                const markerInside =
                  markerPt !== undefined &&
                  s.isFiveHour &&
                  model.fiveHourSpan !== null &&
                  markerPt.ms >= model.fiveHourSpan.startMs &&
                  markerPt.ms <= model.fiveHourSpan.endMs
                const markerFill =
                  s.isFiveHour && !markerInside ? PRE_FIVE_HOUR_COLOR : s.color
                return (
                  <g key={s.key}>
                    {runs.map((run, idx) => {
                      const stroke =
                        s.isFiveHour && !run.inFiveHour
                          ? PRE_FIVE_HOUR_COLOR
                          : s.color
                      const dashed = s.isFiveHour && !run.inFiveHour
                      return (
                        <path
                          key={`${s.key}-run-${idx}`}
                          d={toLinePath(run.points, xOf, yPos)}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={
                            s.isFiveHour && run.inFiveHour ? 2.25 : 1.75
                          }
                          strokeDasharray={dashed ? "4 3" : undefined}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          data-five-hour-segment={
                            s.isFiveHour
                              ? run.inFiveHour
                                ? "inside"
                                : "outside"
                              : undefined
                          }
                        />
                      )
                    })}
                    {markerPt ? (
                      <circle
                        cx={xOf(markerPt.ms)}
                        cy={yPos(markerPt.value)}
                        r={hoverMs === markerPt.ms ? 3.5 : 2.5}
                        fill={markerFill}
                        stroke="var(--card)"
                        strokeWidth={1.5}
                      />
                    ) : null}
                  </g>
                )
              })}

              <text
                x={PAD_LEFT}
                y={CHART_HEIGHT - 6}
                fill="currentColor"
                fillOpacity={0.55}
                fontSize={10}
              >
                {formatAxisTime(model.domainStartMs, range, locale)}
              </text>
              <text
                x={PAD_LEFT + plotWidth}
                y={CHART_HEIGHT - 6}
                textAnchor="end"
                fill="currentColor"
                fillOpacity={0.55}
                fontSize={10}
              >
                {formatAxisTime(model.domainEndMs, range, locale)}
              </text>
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
  alternatives,
  reportMap,
  onSelectReport,
}: {
  model: ReturnType<typeof buildCreditsTrendModel>
  range: TrendRange
  loading: boolean
  activeHasCredits: boolean
  alternatives: UsageReportHistory[]
  reportMap: Map<string, UsageReport>
  onSelectReport: (id: string) => void
}) {
  const t = useTranslations("UsageLimits")
  const locale = useLocale()
  const reportTitle = useReportTitle()
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const [hoverMs, setHoverMs] = useState<number | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const plotWidth = Math.max(0, width - PAD_LEFT - PAD_RIGHT)
  const plotHeight = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

  const maxVal = useMemo(() => {
    const raw = model.series.reduce((m, s) => Math.max(m, s.maxValue), 0)
    return raw <= 0 ? 1 : raw * 1.15
  }, [model.series])

  const allTimestamps = useMemo(() => {
    const seen = new Set<number>()
    for (const s of model.series) {
      for (const p of s.points) seen.add(p.ms)
    }
    return Array.from(seen).sort((a, b) => a - b)
  }, [model.series])

  const yPos = (value: number) =>
    PAD_TOP + (1 - Math.max(0, Math.min(maxVal, value)) / maxVal) * plotHeight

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
          <div className="flex h-[188px] flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
            <span>
              {activeHasCredits
                ? t("trends.noCreditsInRange")
                : t("trends.noCreditsData")}
            </span>
            {alternatives.length > 0 ? (
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {alternatives.map((alt) => {
                  const report = reportMap.get(alt.report_id)
                  if (!report) return null
                  return (
                    <Button
                      key={alt.report_id}
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 rounded-full px-2.5 text-[0.6875rem]"
                      onClick={() => onSelectReport(alt.report_id)}
                    >
                      {t("trends.switchToAccount", {
                        name: reportTitle(report),
                      })}
                    </Button>
                  )
                })}
              </div>
            ) : null}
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
              {[0, 0.5, 1].map((frac) => {
                const val = maxVal * frac
                const y = yPos(val)
                return (
                  <g key={frac}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={PAD_LEFT + plotWidth}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={frac === 0 ? 0.18 : 0.08}
                      strokeWidth={1}
                    />
                    <text
                      x={PAD_LEFT - 6}
                      y={y + 3}
                      textAnchor="end"
                      fill="currentColor"
                      fillOpacity={0.55}
                      fontSize={10}
                      className="tabular-nums"
                    >
                      {val >= 100
                        ? Math.round(val)
                        : Number.isInteger(val)
                          ? val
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
                  strokeOpacity={0.3}
                  strokeDasharray="2 2"
                />
              ) : null}

              {model.series.map((s) => {
                const xOf = (ms: number) =>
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
                        d={toLinePath(s.points, xOf, yPos)}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ) : null}
                    {markerPt ? (
                      <circle
                        cx={xOf(markerPt.ms)}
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

              <text
                x={PAD_LEFT}
                y={CHART_HEIGHT - 6}
                fill="currentColor"
                fillOpacity={0.55}
                fontSize={10}
              >
                {formatAxisTime(model.domainStartMs, range, locale)}
              </text>
              <text
                x={PAD_LEFT + plotWidth}
                y={CHART_HEIGHT - 6}
                textAnchor="end"
                fill="currentColor"
                fillOpacity={0.55}
                fontSize={10}
              >
                {formatAxisTime(model.domainEndMs, range, locale)}
              </text>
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
