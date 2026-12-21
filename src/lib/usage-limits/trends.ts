import type {
  UsageHistoryBalancePoint,
  UsageHistoryPoint,
  UsageLimitsHistorySnapshot,
  UsageReportHistory,
  UsageWindowKind,
} from "@/lib/types"

export type TrendRange = "5h" | "24h" | "7d" | "30d"

export const TREND_RANGE_HOURS: Record<TrendRange, number> = {
  "5h": 5,
  "24h": 24,
  "7d": 168,
  "30d": 720,
}

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000
export const FIVE_HOUR_COLOR = "#0ea5e9"
export const PRE_FIVE_HOUR_COLOR = "#94a3b8"
export const WEEKLY_COLOR = "#8b5cf6"
export const MONTHLY_COLOR = "#f59e0b"
export const OTHER_WINDOW_COLOR = "#64748b"
export const CREDITS_REMAINING_COLOR = "#10b981"
export const CREDITS_USED_COLOR = "#f59e0b"

export interface FiveHourSpan {
  startMs: number
  endMs: number
}

export interface TrendSegment {
  x1Ms: number
  y1: number
  x2Ms: number
  y2: number
  inFiveHour: boolean
}

export interface QuotaSeriesPoint {
  ms: number
  usedPercent: number
  value: number
  resetsAt: string | null
}

export interface QuotaSeries {
  key: string
  id: string
  kind: UsageWindowKind
  isFiveHour: boolean
  color: string
  points: QuotaSeriesPoint[]
  segments: TrendSegment[]
}

export interface QuotaTrendModel {
  domainStartMs: number
  domainEndMs: number
  hasFiveHour: boolean
  fiveHourSpan: FiveHourSpan | null
  series: QuotaSeries[]
}

export interface CreditsSeriesPoint {
  ms: number
  value: number
  used: number | null
  remaining: number | null
  limit: number | null
}

export interface CreditsSeries {
  key: string
  id: string
  label: string
  unitLabel: string
  mode: "remaining" | "used" | "reset_credits"
  color: string
  points: CreditsSeriesPoint[]
  maxValue: number
}

export interface CreditsTrendModel {
  domainStartMs: number
  domainEndMs: number
  series: CreditsSeries[]
}

export function isFiveHourWindow(win: {
  id: string
  kind: UsageWindowKind
  duration_mins: number | null
}): boolean {
  if (win.id === "five_hour") return true
  if (
    win.duration_mins !== null &&
    win.duration_mins >= 295 &&
    win.duration_mins <= 305
  ) {
    return true
  }
  return win.kind === "session" && win.duration_mins === null
}

export function resolveFiveHourSpan(
  points: UsageHistoryPoint[],
  nowMs: number
): FiveHourSpan | null {
  let latestFiveHourMs = -Infinity
  let latestResetsAtMs: number | null = null
  let found = false

  for (const pt of points) {
    const ptMs = Date.parse(pt.at)
    if (!Number.isFinite(ptMs)) continue
    const fiveWin = pt.windows.find((w) => isFiveHourWindow(w))
    if (!fiveWin) continue
    found = true
    if (ptMs >= latestFiveHourMs) {
      latestFiveHourMs = ptMs
      if (fiveWin.resets_at) {
        const parsed = Date.parse(fiveWin.resets_at)
        latestResetsAtMs = Number.isFinite(parsed) ? parsed : null
      } else {
        latestResetsAtMs = null
      }
    }
  }

  if (!found) return null

  if (latestResetsAtMs !== null && latestResetsAtMs > nowMs - FIVE_HOUR_MS) {
    const startMs = latestResetsAtMs - FIVE_HOUR_MS
    const endMs = Math.max(startMs + 1, latestResetsAtMs)
    return { startMs, endMs }
  }

  return {
    startMs: nowMs - FIVE_HOUR_MS,
    endMs: nowMs,
  }
}

function seriesColor(kind: UsageWindowKind, isFiveHour: boolean): string {
  if (isFiveHour) return FIVE_HOUR_COLOR
  if (kind === "weekly") return WEEKLY_COLOR
  if (kind === "monthly") return MONTHLY_COLOR
  return OTHER_WINDOW_COLOR
}

function buildSegments(
  points: QuotaSeriesPoint[],
  isFiveHour: boolean,
  span: FiveHourSpan | null
): TrendSegment[] {
  const segments: TrendSegment[] = []
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]
    const b = points[i]
    if (!isFiveHour || !span) {
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: b.ms,
        y2: b.value,
        inFiveHour: false,
      })
      continue
    }
    const start = span.startMs
    const end = span.endMs
    const crossesStart = a.ms < start && b.ms > start
    const crossesEnd = a.ms < end && b.ms > end

    if (crossesStart) {
      const ratio = (start - a.ms) / (b.ms - a.ms)
      const yMid = a.value + (b.value - a.value) * ratio
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: start,
        y2: yMid,
        inFiveHour: false,
      })
      if (b.ms > end) {
        const endRatio = (end - a.ms) / (b.ms - a.ms)
        const yEnd = a.value + (b.value - a.value) * endRatio
        segments.push({
          x1Ms: start,
          y1: yMid,
          x2Ms: end,
          y2: yEnd,
          inFiveHour: true,
        })
        segments.push({
          x1Ms: end,
          y1: yEnd,
          x2Ms: b.ms,
          y2: b.value,
          inFiveHour: false,
        })
      } else {
        segments.push({
          x1Ms: start,
          y1: yMid,
          x2Ms: b.ms,
          y2: b.value,
          inFiveHour: true,
        })
      }
    } else if (crossesEnd) {
      const ratio = (end - a.ms) / (b.ms - a.ms)
      const yMid = a.value + (b.value - a.value) * ratio
      const firstInside = a.ms >= start && a.ms <= end
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: end,
        y2: yMid,
        inFiveHour: firstInside,
      })
      segments.push({
        x1Ms: end,
        y1: yMid,
        x2Ms: b.ms,
        y2: b.value,
        inFiveHour: false,
      })
    } else {
      const inFiveHour = a.ms >= start && b.ms <= end
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: b.ms,
        y2: b.value,
        inFiveHour,
      })
    }
  }
  return segments
}

export function buildQuotaTrendModel(
  history: UsageReportHistory | null,
  range: TrendRange,
  nowMs: number,
  readout: "used" | "left"
): QuotaTrendModel {
  const domainEndMs = nowMs
  const domainStartMs = nowMs - TREND_RANGE_HOURS[range] * 60 * 60 * 1000
  if (!history || history.points.length === 0) {
    return {
      domainStartMs,
      domainEndMs,
      hasFiveHour: false,
      fiveHourSpan: null,
      series: [],
    }
  }

  const allPoints = history.points
    .map((pt) => ({ pt, ms: Date.parse(pt.at) }))
    .filter((entry) => Number.isFinite(entry.ms))
    .sort((a, b) => a.ms - b.ms)

  const inRange = allPoints.filter(
    (entry) => entry.ms >= domainStartMs && entry.ms <= domainEndMs + 60_000
  )
  const fiveHourSpan = resolveFiveHourSpan(
    allPoints.map((e) => e.pt),
    nowMs
  )

  const grouped = new Map<
    string,
    {
      id: string
      kind: UsageWindowKind
      isFiveHour: boolean
      points: QuotaSeriesPoint[]
    }
  >()

  for (const { pt, ms } of inRange) {
    for (const win of pt.windows) {
      if (!Number.isFinite(win.used_percent)) continue
      const clamped = Math.max(0, Math.min(100, win.used_percent))
      const value = readout === "left" ? 100 - clamped : clamped
      const five = isFiveHourWindow(win)
      let bucket = grouped.get(win.id)
      if (!bucket) {
        bucket = {
          id: win.id,
          kind: win.kind,
          isFiveHour: five,
          points: [],
        }
        grouped.set(win.id, bucket)
      }
      bucket.points.push({
        ms,
        usedPercent: clamped,
        value,
        resetsAt: win.resets_at,
      })
    }
  }

  const series: QuotaSeries[] = Array.from(grouped.values())
    .sort((a, b) => {
      if (a.isFiveHour !== b.isFiveHour) return a.isFiveHour ? -1 : 1
      return a.id.localeCompare(b.id)
    })
    .map((entry) => ({
      key: entry.id,
      id: entry.id,
      kind: entry.kind,
      isFiveHour: entry.isFiveHour,
      color: seriesColor(entry.kind, entry.isFiveHour),
      points: entry.points,
      segments: buildSegments(entry.points, entry.isFiveHour, fiveHourSpan),
    }))

  const hasFiveHour = fiveHourSpan !== null && series.some((s) => s.isFiveHour)
  const maxPointMs = inRange.reduce((m, e) => Math.max(m, e.ms), domainEndMs)

  return {
    domainStartMs,
    domainEndMs: Math.max(domainEndMs, maxPointMs),
    hasFiveHour,
    fiveHourSpan: hasFiveHour ? fiveHourSpan : null,
    series,
  }
}

function unitText(balance: UsageHistoryBalancePoint): string {
  return balance.unit.kind === "currency" ? balance.unit.code : "credits"
}

export function reportHasCredits(history: UsageReportHistory | null): boolean {
  if (!history) return false
  return history.points.some(
    (pt) =>
      pt.reset_credits !== null ||
      pt.balances.some(
        (b) =>
          (b.remaining !== null && Number.isFinite(b.remaining)) ||
          (b.used !== null && Number.isFinite(b.used))
      )
  )
}

export function findReportsWithCredits(
  snapshot: UsageLimitsHistorySnapshot | null
): UsageReportHistory[] {
  if (!snapshot) return []
  return snapshot.reports.filter((r) => reportHasCredits(r))
}

export function buildCreditsTrendModel(
  history: UsageReportHistory | null,
  range: TrendRange,
  nowMs: number
): CreditsTrendModel {
  const domainEndMs = nowMs
  const domainStartMs = nowMs - TREND_RANGE_HOURS[range] * 60 * 60 * 1000
  if (!history || history.points.length === 0) {
    return { domainStartMs, domainEndMs, series: [] }
  }

  const inRange = history.points
    .map((pt) => ({ pt, ms: Date.parse(pt.at) }))
    .filter(
      (entry) =>
        Number.isFinite(entry.ms) &&
        entry.ms >= domainStartMs &&
        entry.ms <= domainEndMs + 60_000
    )
    .sort((a, b) => a.ms - b.ms)

  const buckets = new Map<
    string,
    {
      key: string
      id: string
      label: string
      unitLabel: string
      mode: "remaining" | "used" | "reset_credits"
      points: CreditsSeriesPoint[]
    }
  >()

  for (const { pt, ms } of inRange) {
    for (const balance of pt.balances) {
      const hasRemaining =
        balance.remaining !== null && Number.isFinite(balance.remaining)
      const hasUsed = balance.used !== null && Number.isFinite(balance.used)
      if (!hasRemaining && !hasUsed) continue
      const mode: "remaining" | "used" = hasRemaining ? "remaining" : "used"
      const value = hasRemaining
        ? (balance.remaining as number)
        : (balance.used as number)
      const unitLabel = unitText(balance)
      const key = `${balance.id}:${mode}:${unitLabel}`
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = {
          key,
          id: balance.id,
          label: balance.label,
          unitLabel,
          mode,
          points: [],
        }
        buckets.set(key, bucket)
      }
      bucket.points.push({
        ms,
        value,
        used: balance.used,
        remaining: balance.remaining,
        limit: balance.limit,
      })
    }
    if (pt.reset_credits !== null && Number.isFinite(pt.reset_credits)) {
      const key = "reset_credits"
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = {
          key,
          id: key,
          label: "Reset credits",
          unitLabel: "credits",
          mode: "reset_credits",
          points: [],
        }
        buckets.set(key, bucket)
      }
      bucket.points.push({
        ms,
        value: pt.reset_credits,
        used: null,
        remaining: pt.reset_credits,
        limit: null,
      })
    }
  }

  const palette = [
    CREDITS_REMAINING_COLOR,
    CREDITS_USED_COLOR,
    FIVE_HOUR_COLOR,
    WEEKLY_COLOR,
  ]
  const series: CreditsSeries[] = Array.from(buckets.values()).map(
    (entry, idx) => ({
      key: entry.key,
      id: entry.id,
      label: entry.label,
      unitLabel: entry.unitLabel,
      mode: entry.mode,
      color:
        entry.mode === "used"
          ? CREDITS_USED_COLOR
          : palette[idx % palette.length],
      points: entry.points,
      maxValue: entry.points.reduce((m, p) => Math.max(m, p.value), 0),
    })
  )

  const maxPointMs = inRange.reduce((m, e) => Math.max(m, e.ms), domainEndMs)
  return {
    domainStartMs,
    domainEndMs: Math.max(domainEndMs, maxPointMs),
    series,
  }
}
