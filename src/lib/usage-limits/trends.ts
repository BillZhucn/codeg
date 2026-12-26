import type {
  UsageHistoryBalancePoint,
  UsageHistoryPoint,
  UsageLimitsHistorySnapshot,
  UsageReportHistory,
  UsageWindow,
  UsageWindowKind,
} from "@/lib/types"
import {
  computeWindowPacing,
  resolveWindowDurationMs,
  type WindowPacing,
} from "./pacing"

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
export const TARGET_PACE_COLOR = "#71717a"
export const WEEKLY_COLOR = "#8b5cf6"
export const MONTHLY_COLOR = "#f59e0b"
export const OTHER_WINDOW_COLOR = "#64748b"
export const CREDITS_REMAINING_COLOR = "#10b981"
export const CREDITS_USED_COLOR = "#f59e0b"

export const FIVE_HOUR_PALETTE = [
  FIVE_HOUR_COLOR,
  "#10b981",
  "#38bdf8",
  "#14b8a6",
] as const

export const WEEKLY_PALETTE = [
  WEEKLY_COLOR,
  "#f59e0b",
  "#ec4899",
  "#a855f7",
] as const

export const MONTHLY_PALETTE = [MONTHLY_COLOR, "#fb7185", "#eab308"] as const

export const OTHER_WINDOW_PALETTE = [
  OTHER_WINDOW_COLOR,
  "#06b6d4",
  "#84cc16",
] as const

const MAX_FUTURE_HORIZON_MS: Record<TrendRange, number> = {
  "5h": FIVE_HOUR_MS,
  "24h": FIVE_HOUR_MS,
  "7d": 36 * 60 * 60 * 1000,
  "30d": 5 * 24 * 60 * 60 * 1000,
}

const ACTIVE_USED_EPS = 0.05
const RESET_MATCH_TOLERANCE_MS = 15 * 60_000
const RESET_SANITY_SLACK_MS = 20 * 60_000

export interface FiveHourSpan {
  startMs: number
  endMs: number
}

export interface FiveHourCycleBand extends FiveHourSpan {
  key: string
  seriesKey: string
  scopeLabel: string | null
  color: string
  isActiveNow: boolean
}

export interface QuotaFiveHourEpisode extends FiveHourSpan {
  key: string
  isActiveNow: boolean
  /** Curve points strictly belonging to this activated 5-hour cycle, anchored
   *  at `(startMs, 100% left / 0% used)` when activation began cleanly. */
  points: { ms: number; value: number; usedPercent: number }[]
}

export interface TrendSegment {
  x1Ms: number
  y1: number
  x2Ms: number
  y2: number
  inFiveHour: boolean
  cycleIndex: number | null
}

export interface QuotaLineSegment {
  x1Ms: number
  y1: number
  x2Ms: number
  y2: number
}

export interface QuotaSeriesPoint {
  ms: number
  usedPercent: number
  value: number
  resetsAt: string | null
  durationMins: number | null
}

export interface QuotaSeriesGuide {
  seriesKey: string
  seriesId: string
  kind: UsageWindowKind
  isFiveHour: boolean
  scopeLabel: string | null
  color: string
  cycleStartMs: number
  cycleEndMs: number
  anchorMs: number
  currentValue: number
  usedPercent: number
  remainingPercent: number
  projectedLeftAtReset: number | null
  projectedUsedAtReset: number | null
  exhaustAtMs: number | null
  pacing: WindowPacing
  planSegment: QuotaLineSegment | null
  forecastSegment: QuotaLineSegment | null
  /** Expected value on the ideal linear budget line at `forecastSegment.x2Ms`,
   *  used to shade the risk wedge when projected consumption exceeds target pace. */
  planAtForecastEnd: number | null
  planAtAnchor: number | null
}

export interface QuotaSeries {
  key: string
  id: string
  kind: UsageWindowKind
  scopeLabel: string | null
  isFiveHour: boolean
  color: string
  latestValue: number | null
  latestUsedPercent: number | null
  points: QuotaSeriesPoint[]
  /** Continuous sub-runs split at quota window resets so weekly/monthly resets
   *  never draw vertical wrap-around cliff walls back to 100%. */
  cycleEpisodes: QuotaSeriesPoint[][]
  segments: TrendSegment[]
  fiveHourCycles: FiveHourSpan[]
  fiveHourEpisodes: QuotaFiveHourEpisode[]
  guide: QuotaSeriesGuide | null
}

export interface QuotaYDomain {
  min: number
  max: number
  ticks: [number, number, number]
  isZoomed: boolean
}

export interface QuotaTrendModel {
  domainStartMs: number
  domainEndMs: number
  nowMs: number
  hasFutureHorizon: boolean
  hasFiveHour: boolean
  fiveHourSpan: FiveHourSpan | null
  fiveHourCycles: FiveHourCycleBand[]
  yDomain: QuotaYDomain
  scopes: string[]
  activeScope: string | null
  series: QuotaSeries[]
  guides: QuotaSeriesGuide[]
  primaryGuide: QuotaSeriesGuide | null
}

export interface QuotaBarBucketExtra {
  seriesKey: string
  value: number
  usedPercent: number
  isPeak: boolean
}

export interface QuotaBarBucket {
  key: string
  startMs: number
  endMs: number
  centerMs: number
  value: number
  usedPercent: number
  isForecast: boolean
  isCurrentCycle: boolean
  isNowBucket: boolean
  sampleMs: number
  extras: QuotaBarBucketExtra[]
}

export interface QuotaBarResetMarker {
  key: string
  ms: number
}

export interface QuotaBarModel {
  seriesKey: string
  bucketMs: number
  domainStartMs: number
  domainEndMs: number
  nowBucketStartMs: number
  nowBucketEndMs: number
  buckets: QuotaBarBucket[]
  resets: QuotaBarResetMarker[]
  overlaySeriesKeys: string[]
  guide: QuotaSeriesGuide | null
}

export interface QuotaBarBuildOptions {
  seriesKey?: string | null
  tzOffsetMs?: number
  includeForecast?: boolean
}

export interface QuotaTrendBuildOptions {
  liveWindows?: ReadonlyArray<UsageWindow>
  scopeFilter?: string | null
  extendHorizon?: boolean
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

export interface CreditsYDomain {
  min: number
  max: number
  ticks: [number, number, number]
  isZoomed: boolean
}

export interface CreditsTrendModel {
  domainStartMs: number
  domainEndMs: number
  yDomain: CreditsYDomain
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

const UPPER_TOKENS = new Set(["gpt", "mcp", "api", "cli", "ide"])

function humanizeSlug(raw: string): string {
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === "claude-gpt" ||
    normalized === "claude_gpt" ||
    normalized === "claude-and-gpt"
  ) {
    return "Claude and GPT"
  }
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase()
      if (UPPER_TOKENS.has(lower)) return lower.toUpperCase()
      if (lower === "and") return "and"
      return part.charAt(0).toUpperCase() + part.slice(1)
    })
    .join(" ")
}

export function inferWindowScope(
  id: string,
  liveScopeLabel?: string | null
): string | null {
  if (liveScopeLabel && liveScopeLabel.trim().length > 0) {
    return liveScopeLabel.trim()
  }
  if (id.startsWith("weekly_model:")) {
    return id.slice("weekly_model:".length).trim() || null
  }
  if (id.startsWith("weekly_surface:")) {
    return id.slice("weekly_surface:".length).trim() || null
  }
  if (id.startsWith("minimax:interval:")) {
    return id.slice("minimax:interval:".length).trim() || null
  }
  if (id.startsWith("minimax:weekly:")) {
    return id.slice("minimax:weekly:".length).trim() || null
  }
  if (id.startsWith("gemini:")) {
    return id.slice("gemini:".length).trim() || null
  }
  if (id === "monthly_mcp") return "MCP"
  if (id.startsWith("agy:")) {
    const body = id
      .slice("agy:".length)
      .replace(/[-_](?:5h|five[-_]hour|weekly|monthly|session|quota)$/i, "")
      .trim()
    return body.length > 0 ? humanizeSlug(body) : null
  }
  return null
}

/**
 * Reconstructs every distinct activated 5-hour cycle for a single 5-hour
 * series. Untouched/idle samples (`usedPercent <= 0.05`) never open a cycle,
 * and each activated cycle starts at its true activation timestamp
 * (`resetsAt - 5h` when reported, else the first active observation).
 */
export function resolveSeriesFiveHourCycles(
  points: ReadonlyArray<{
    ms: number
    usedPercent: number
    resetsAt: string | null
  }>,
  liveWindow?: UsageWindow | null,
  nowMs?: number
): FiveHourSpan[] {
  interface MutableCycle {
    startMs: number
    endMs: number
    hasExplicitReset: boolean
    lastUsed: number
  }
  const cycles: MutableCycle[] = []

  const pushSample = (
    ms: number,
    usedPercent: number,
    resetsAt: string | null
  ) => {
    const rawResetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN
    const hasValidReset =
      Number.isFinite(rawResetMs) &&
      rawResetMs >= ms - RESET_MATCH_TOLERANCE_MS &&
      rawResetMs <= ms + FIVE_HOUR_MS + RESET_SANITY_SLACK_MS
    const isActive = usedPercent > ACTIVE_USED_EPS
    const cur = cycles[cycles.length - 1]

    if (!isActive) {
      if (cur && !cur.hasExplicitReset && ms > cur.startMs) {
        cur.endMs = Math.min(cur.endMs, ms)
      }
      return
    }

    if (hasValidReset) {
      const canMerge =
        cur !== undefined &&
        ((cur.hasExplicitReset &&
          Math.abs(rawResetMs - cur.endMs) <= RESET_MATCH_TOLERANCE_MS) ||
          (!cur.hasExplicitReset &&
            rawResetMs - FIVE_HOUR_MS <= cur.endMs &&
            usedPercent >= cur.lastUsed - 5))

      if (canMerge && cur) {
        const prevEnd =
          cycles.length >= 2 ? cycles[cycles.length - 2].endMs : -Infinity
        cur.endMs = rawResetMs
        cur.startMs = cur.hasExplicitReset
          ? Math.max(prevEnd, rawResetMs - FIVE_HOUR_MS)
          : Math.max(prevEnd, Math.min(cur.startMs, rawResetMs - FIVE_HOUR_MS))
        cur.hasExplicitReset = true
        cur.lastUsed = usedPercent
      } else {
        const prevEnd = cur ? cur.endMs : -Infinity
        const startMs = Math.max(prevEnd, rawResetMs - FIVE_HOUR_MS)
        if (rawResetMs > startMs) {
          cycles.push({
            startMs,
            endMs: rawResetMs,
            hasExplicitReset: true,
            lastUsed: usedPercent,
          })
        }
      }
      return
    }

    if (cur && ms <= cur.endMs && usedPercent >= cur.lastUsed - 5) {
      cur.lastUsed = usedPercent
      return
    }
    if (cur && !cur.hasExplicitReset && cur.endMs > ms) {
      cur.endMs = ms
    }
    const prevEnd = cur ? cur.endMs : -Infinity
    const startMs = Math.max(prevEnd, ms)
    cycles.push({
      startMs,
      endMs: startMs + FIVE_HOUR_MS,
      hasExplicitReset: false,
      lastUsed: usedPercent,
    })
  }

  for (const pt of points) {
    pushSample(pt.ms, pt.usedPercent, pt.resetsAt)
  }

  if (
    liveWindow &&
    nowMs !== undefined &&
    Number.isFinite(liveWindow.used_percent) &&
    liveWindow.used_percent > ACTIVE_USED_EPS
  ) {
    const lastMs = points.length > 0 ? points[points.length - 1].ms : -Infinity
    if (nowMs >= lastMs) {
      pushSample(
        nowMs,
        Math.max(0, Math.min(100, liveWindow.used_percent)),
        liveWindow.resets_at
      )
    }
  }

  return cycles
    .filter((c) => c.endMs > c.startMs)
    .map(({ startMs, endMs }) => ({ startMs, endMs }))
}

export function resolveFiveHourSpan(
  points: UsageHistoryPoint[],
  nowMs: number
): FiveHourSpan | null {
  const perSeries = new Map<
    string,
    { ms: number; usedPercent: number; resetsAt: string | null }[]
  >()

  for (const pt of points) {
    const ms = Date.parse(pt.at)
    if (!Number.isFinite(ms)) continue
    for (const win of pt.windows) {
      if (!isFiveHourWindow(win) || !Number.isFinite(win.used_percent)) continue
      let list = perSeries.get(win.id)
      if (!list) {
        list = []
        perSeries.set(win.id, list)
      }
      list.push({
        ms,
        usedPercent: Math.max(0, Math.min(100, win.used_percent)),
        resetsAt: win.resets_at,
      })
    }
  }

  const allCycles: FiveHourSpan[] = []
  for (const list of perSeries.values()) {
    list.sort((a, b) => a.ms - b.ms)
    allCycles.push(...resolveSeriesFiveHourCycles(list, null, nowMs))
  }
  if (allCycles.length === 0) return null

  allCycles.sort((a, b) => a.endMs - b.endMs)
  const activeNow = allCycles.filter(
    (c) => c.startMs <= nowMs && c.endMs >= nowMs
  )
  if (activeNow.length > 0) {
    return activeNow[activeNow.length - 1]
  }
  return allCycles[allCycles.length - 1]
}

function pickSeriesColor(
  kind: UsageWindowKind,
  isFiveHour: boolean,
  familyIndex: number
): string {
  if (isFiveHour) {
    return FIVE_HOUR_PALETTE[familyIndex % FIVE_HOUR_PALETTE.length]
  }
  if (kind === "weekly") {
    return WEEKLY_PALETTE[familyIndex % WEEKLY_PALETTE.length]
  }
  if (kind === "monthly") {
    return MONTHLY_PALETTE[familyIndex % MONTHLY_PALETTE.length]
  }
  return OTHER_WINDOW_PALETTE[familyIndex % OTHER_WINDOW_PALETTE.length]
}

function toDisplayPercent(
  usedPercent: number,
  readout: "used" | "left"
): number {
  const clamped = Math.max(0, Math.min(100, usedPercent))
  return readout === "left" ? 100 - clamped : clamped
}

function assignPointToCycleIndex(
  pt: QuotaSeriesPoint,
  cycles: FiveHourSpan[]
): number {
  const rawResetMs = pt.resetsAt ? Date.parse(pt.resetsAt) : Number.NaN
  if (Number.isFinite(rawResetMs)) {
    let bestIdx = -1
    let bestDiff = RESET_MATCH_TOLERANCE_MS
    for (let i = 0; i < cycles.length; i += 1) {
      const diff = Math.abs(cycles[i].endMs - rawResetMs)
      if (diff <= bestDiff) {
        bestDiff = diff
        bestIdx = i
      }
    }
    return bestIdx
  }

  for (let i = 0; i < cycles.length; i += 1) {
    const c = cycles[i]
    const nextStart = i + 1 < cycles.length ? cycles[i + 1].startMs : Infinity
    const endExclusive = nextStart <= c.endMs + 60_000
    if (
      pt.ms >= c.startMs &&
      (endExclusive ? pt.ms < c.endMs : pt.ms <= c.endMs)
    ) {
      return i
    }
  }
  return -1
}

/**
 * Builds self-contained curve episodes for each activated 5-hour cycle,
 * avoiding false `100%` horizontal clutter lines during unactivated idle gaps
 * and avoiding vertical reset cliff lines between separate 5-hour sessions.
 */
function buildFiveHourEpisodes(
  seriesKey: string,
  fullPoints: QuotaSeriesPoint[],
  cycles: FiveHourSpan[],
  domainStartMs: number,
  domainEndMs: number,
  nowMs: number,
  readout: "used" | "left"
): QuotaFiveHourEpisode[] {
  const episodes: QuotaFiveHourEpisode[] = []
  const freshStartValue = toDisplayPercent(0, readout)
  const byCycleIndex = new Map<number, QuotaSeriesPoint[]>()

  for (const pt of fullPoints) {
    if (pt.usedPercent <= ACTIVE_USED_EPS) continue
    const cycleIdx = assignPointToCycleIndex(pt, cycles)
    if (cycleIdx === -1) continue
    let list = byCycleIndex.get(cycleIdx)
    if (!list) {
      list = []
      byCycleIndex.set(cycleIdx, list)
    }
    list.push(pt)
  }

  cycles.forEach((cycle, idx) => {
    if (cycle.endMs <= domainStartMs || cycle.startMs >= domainEndMs) return
    const inCycle = byCycleIndex.get(idx) ?? []
    if (inCycle.length === 0) return

    const rawPts: { ms: number; value: number; usedPercent: number }[] = []
    const first = inCycle[0]
    if (first.ms > cycle.startMs + 60_000) {
      rawPts.push({
        ms: cycle.startMs,
        value: freshStartValue,
        usedPercent: 0,
      })
    }
    for (const pt of inCycle) {
      const clampedMs = Math.max(cycle.startMs, Math.min(cycle.endMs, pt.ms))
      rawPts.push({
        ms: clampedMs,
        value: pt.value,
        usedPercent: pt.usedPercent,
      })
    }

    // Clip to [domainStartMs, domainEndMs] with linear boundary interpolation
    // so partially visible historical cycles enter cleanly from the left edge.
    const clipped: { ms: number; value: number; usedPercent: number }[] = []
    for (let i = 0; i < rawPts.length; i += 1) {
      const cur = rawPts[i]
      const prev = i > 0 ? rawPts[i - 1] : null
      if (prev && prev.ms < domainStartMs && cur.ms >= domainStartMs) {
        const ratio =
          cur.ms === prev.ms
            ? 0
            : (domainStartMs - prev.ms) / (cur.ms - prev.ms)
        const interpUsed =
          prev.usedPercent + (cur.usedPercent - prev.usedPercent) * ratio
        clipped.push({
          ms: domainStartMs,
          value: toDisplayPercent(interpUsed, readout),
          usedPercent: interpUsed,
        })
      }
      if (cur.ms >= domainStartMs && cur.ms <= domainEndMs) {
        clipped.push(cur)
      }
    }

    if (clipped.length === 0) return
    episodes.push({
      key: `${seriesKey}:ep:${idx}`,
      startMs: cycle.startMs,
      endMs: cycle.endMs,
      isActiveNow: cycle.startMs <= nowMs && cycle.endMs > nowMs,
      points: clipped,
    })
  })

  return episodes
}

function buildSegments(
  points: QuotaSeriesPoint[],
  isFiveHour: boolean,
  cycles: FiveHourSpan[]
): TrendSegment[] {
  const segments: TrendSegment[] = []
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]
    const b = points[i]
    if (!isFiveHour) {
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: b.ms,
        y2: b.value,
        inFiveHour: false,
        cycleIndex: null,
      })
      continue
    }
    if (b.ms <= a.ms) {
      const idx = cycles.findIndex((c) => a.ms >= c.startMs && a.ms <= c.endMs)
      segments.push({
        x1Ms: a.ms,
        y1: a.value,
        x2Ms: b.ms,
        y2: b.value,
        inFiveHour: idx !== -1,
        cycleIndex: idx === -1 ? null : idx,
      })
      continue
    }

    const cutSet = new Set<number>([a.ms, b.ms])
    for (const c of cycles) {
      if (c.startMs > a.ms && c.startMs < b.ms) cutSet.add(c.startMs)
      if (c.endMs > a.ms && c.endMs < b.ms) cutSet.add(c.endMs)
    }
    const cuts = Array.from(cutSet).sort((x, y) => x - y)
    const yAt = (ms: number) =>
      a.value + ((b.value - a.value) * (ms - a.ms)) / (b.ms - a.ms)

    for (let k = 1; k < cuts.length; k += 1) {
      const x1Ms = cuts[k - 1]
      const x2Ms = cuts[k]
      const mid = (x1Ms + x2Ms) / 2
      const idx = cycles.findIndex((c) => mid >= c.startMs && mid <= c.endMs)
      segments.push({
        x1Ms,
        y1: yAt(x1Ms),
        x2Ms,
        y2: yAt(x2Ms),
        inFiveHour: idx !== -1,
        cycleIndex: idx === -1 ? null : idx,
      })
    }
  }
  return segments
}

function isWindowResetTransition(
  prev: QuotaSeriesPoint,
  curr: QuotaSeriesPoint
): boolean {
  const prevReset = prev.resetsAt ? Date.parse(prev.resetsAt) : Number.NaN
  const currReset = curr.resetsAt ? Date.parse(curr.resetsAt) : Number.NaN
  if (
    Number.isFinite(prevReset) &&
    Number.isFinite(currReset) &&
    Math.abs(currReset - prevReset) > 60 * 60_000
  ) {
    return true
  }
  return prev.usedPercent - curr.usedPercent > 5
}

function splitPointsIntoCycleEpisodes(
  points: ReadonlyArray<QuotaSeriesPoint>
): QuotaSeriesPoint[][] {
  if (points.length === 0) return []
  const episodes: QuotaSeriesPoint[][] = [[points[0]]]
  for (let i = 1; i < points.length; i += 1) {
    if (isWindowResetTransition(points[i - 1], points[i])) {
      episodes.push([points[i]])
    } else {
      episodes[episodes.length - 1].push(points[i])
    }
  }
  return episodes
}

interface RawSeriesGuide {
  seriesKey: string
  seriesId: string
  kind: UsageWindowKind
  isFiveHour: boolean
  scopeLabel: string | null
  color: string
  cycleStartMs: number
  cycleEndMs: number
  anchorMs: number
  usedPercent: number
  remainingPercent: number
  projectedLeftAtReset: number | null
  projectedUsedAtReset: number | null
  exhaustAtMs: number | null
  pacing: WindowPacing
}

function computeRawSeriesGuide(
  meta: {
    key: string
    id: string
    kind: UsageWindowKind
    isFiveHour: boolean
    scopeLabel: string | null
    color: string
    points: QuotaSeriesPoint[]
  },
  nowMs: number,
  liveWin: UsageWindow | undefined
): RawSeriesGuide | null {
  const lastPt = meta.points[meta.points.length - 1]
  if (!lastPt && !liveWin) return null

  const usedPercent = Math.max(
    0,
    Math.min(100, liveWin ? liveWin.used_percent : lastPt.usedPercent)
  )
  if (meta.isFiveHour && usedPercent <= ACTIVE_USED_EPS) {
    return null
  }

  const resetsAt = liveWin?.resets_at ?? lastPt?.resetsAt ?? null
  if (!resetsAt) return null
  const resetsAtMs = Date.parse(resetsAt)
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return null

  const durationMins =
    liveWin?.duration_mins ??
    lastPt?.durationMins ??
    (meta.isFiveHour ? 300 : null)

  const syntheticWindow: UsageWindow = {
    id: meta.id,
    kind: meta.kind,
    label: liveWin?.label ?? meta.id,
    scope_label: meta.scopeLabel,
    used_percent: usedPercent,
    resets_at: new Date(resetsAtMs).toISOString(),
    duration_mins: durationMins,
    model_scope: liveWin?.model_scope ?? [],
  }

  const totalMs = meta.isFiveHour
    ? FIVE_HOUR_MS
    : resolveWindowDurationMs(syntheticWindow, resetsAtMs)
  if (!totalMs || totalMs <= 0) return null

  const cycleStartMs = resetsAtMs - totalMs
  const cycleEndMs = resetsAtMs
  const anchorMs = liveWin
    ? nowMs
    : Math.min(nowMs, Math.max(cycleStartMs, lastPt.ms))

  const pacing = computeWindowPacing(syntheticWindow, anchorMs)
  if (!pacing) return null

  const elapsedAtAnchor = Math.max(1, anchorMs - cycleStartMs)

  let projectedUsedAtReset: number | null = null
  let projectedLeftAtReset: number | null = null
  let exhaustAtMs: number | null = null

  if (pacing.burnRatePerUnit !== null) {
    if (pacing.burnRatePerUnit <= 0) {
      projectedUsedAtReset = usedPercent
      projectedLeftAtReset = 100 - usedPercent
    } else {
      const ratePerMs = usedPercent / elapsedAtAnchor
      const rawAtReset = usedPercent + ratePerMs * (cycleEndMs - anchorMs)
      if (rawAtReset > 100.1 && usedPercent < 100) {
        exhaustAtMs = anchorMs + (100 - usedPercent) / ratePerMs
        projectedUsedAtReset = 100
        projectedLeftAtReset = 0
      } else {
        projectedUsedAtReset = Math.max(0, Math.min(100, rawAtReset))
        projectedLeftAtReset = 100 - projectedUsedAtReset
      }
    }
  }

  return {
    seriesKey: meta.key,
    seriesId: meta.id,
    kind: meta.kind,
    isFiveHour: meta.isFiveHour,
    scopeLabel: meta.scopeLabel,
    color: meta.color,
    cycleStartMs,
    cycleEndMs,
    anchorMs,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    projectedLeftAtReset,
    projectedUsedAtReset,
    exhaustAtMs,
    pacing,
  }
}

function finalizeGuide(
  raw: RawSeriesGuide,
  domainStartMs: number,
  domainEndMs: number,
  readout: "used" | "left"
): QuotaSeriesGuide {
  const totalMs = Math.max(1, raw.cycleEndMs - raw.cycleStartMs)
  const planStart = Math.max(domainStartMs, raw.cycleStartMs)
  const planEnd = Math.min(domainEndMs, raw.cycleEndMs)
  const planUsedAt = (ms: number) =>
    Math.max(0, Math.min(100, ((ms - raw.cycleStartMs) / totalMs) * 100))

  const planSegment: QuotaLineSegment | null =
    planEnd > planStart
      ? {
          x1Ms: planStart,
          y1: toDisplayPercent(planUsedAt(planStart), readout),
          x2Ms: planEnd,
          y2: toDisplayPercent(planUsedAt(planEnd), readout),
        }
      : null

  let forecastSegment: QuotaLineSegment | null = null
  let planAtForecastEnd: number | null = null
  let planAtAnchor: number | null = null

  if (raw.pacing.burnRatePerUnit !== null && domainEndMs > raw.anchorMs) {
    const targetEnd =
      raw.exhaustAtMs !== null
        ? Math.min(raw.cycleEndMs, raw.exhaustAtMs)
        : raw.cycleEndMs
    const fStart = Math.max(domainStartMs, raw.anchorMs)
    const fEnd = Math.min(domainEndMs, targetEnd)
    if (fEnd > fStart) {
      const elapsedAtAnchor = Math.max(1, raw.anchorMs - raw.cycleStartMs)
      const ratePerMs =
        raw.pacing.burnRatePerUnit <= 0 ? 0 : raw.usedPercent / elapsedAtAnchor
      const usedAt = (ms: number) =>
        Math.max(
          0,
          Math.min(100, raw.usedPercent + ratePerMs * (ms - raw.anchorMs))
        )
      forecastSegment = {
        x1Ms: fStart,
        y1: toDisplayPercent(usedAt(fStart), readout),
        x2Ms: fEnd,
        y2: toDisplayPercent(usedAt(fEnd), readout),
      }
      planAtAnchor = toDisplayPercent(planUsedAt(fStart), readout)
      planAtForecastEnd = toDisplayPercent(planUsedAt(fEnd), readout)
    }
  }

  return {
    seriesKey: raw.seriesKey,
    seriesId: raw.seriesId,
    kind: raw.kind,
    isFiveHour: raw.isFiveHour,
    scopeLabel: raw.scopeLabel,
    color: raw.color,
    cycleStartMs: raw.cycleStartMs,
    cycleEndMs: raw.cycleEndMs,
    anchorMs: raw.anchorMs,
    currentValue: toDisplayPercent(raw.usedPercent, readout),
    usedPercent: raw.usedPercent,
    remainingPercent: raw.remainingPercent,
    projectedLeftAtReset: raw.projectedLeftAtReset,
    projectedUsedAtReset: raw.projectedUsedAtReset,
    exhaustAtMs: raw.exhaustAtMs,
    pacing: raw.pacing,
    planSegment,
    forecastSegment,
    planAtForecastEnd,
    planAtAnchor,
  }
}

function guidePriorityScore(raw: RawSeriesGuide, range: TrendRange): number {
  const prefersFiveHour = range === "5h" || range === "24h"
  const rangeMatch = prefersFiveHour === raw.isFiveHour ? 1000 : 0
  const statusWeight =
    raw.pacing.status === "exhausted"
      ? 500
      : raw.pacing.status === "too_fast"
        ? 400
        : raw.pacing.status === "fast"
          ? 300
          : raw.pacing.status === "on_track"
            ? 200
            : raw.pacing.status === "relaxed"
              ? 150
              : 50
  return rangeMatch + statusWeight + raw.usedPercent
}

/**
 * Generates non-colliding X-axis time ticks in pixel space so intermediate
 * ticks, `nowMs`, and the domain start/end labels never overlap.
 */
const LEFT_ZOOM_FLOORS = [80, 70, 60, 50, 40, 20, 0] as const
const USED_ZOOM_CEILINGS = [20, 30, 40, 50, 60, 80, 100] as const

/**
 * Computes an adaptive integer-tick Y-axis domain (`[floor, 100]` in `left`
 * mode, `[0, ceiling]` in `used` mode) so modest 5h/24h quota movements are
 * not squashed into a flat strip at the edge of a rigid 0–100% axis.
 */
export function resolveQuotaYDomain(
  series: ReadonlyArray<QuotaSeries>,
  primaryGuide: QuotaSeriesGuide | null,
  readout: "used" | "left",
  includePlan = false
): QuotaYDomain {
  const values: number[] = []
  for (const s of series) {
    if (s.isFiveHour) {
      for (const ep of s.fiveHourEpisodes) {
        for (const pt of ep.points) values.push(pt.value)
      }
    } else {
      for (const pt of s.points) values.push(pt.value)
    }
  }
  if (primaryGuide?.forecastSegment) {
    values.push(primaryGuide.forecastSegment.y1)
    values.push(primaryGuide.forecastSegment.y2)
  }
  if (includePlan && primaryGuide?.planSegment) {
    values.push(primaryGuide.planSegment.y1)
    values.push(primaryGuide.planSegment.y2)
  }

  if (values.length === 0) {
    return { min: 0, max: 100, ticks: [0, 50, 100], isZoomed: false }
  }

  if (readout === "left") {
    const minVal = values.reduce((m, v) => Math.min(m, v), 100)
    const targetFloor = Math.min(80, minVal - 4)
    const floor = LEFT_ZOOM_FLOORS.find((f) => f <= targetFloor) ?? 0
    return {
      min: floor,
      max: 100,
      ticks: [floor, (floor + 100) / 2, 100],
      isZoomed: floor > 0,
    }
  }

  const maxVal = values.reduce((m, v) => Math.max(m, v), 0)
  const targetCeil = Math.max(20, maxVal + 4)
  const ceil = USED_ZOOM_CEILINGS.find((c) => c >= targetCeil) ?? 100
  return {
    min: 0,
    max: ceil,
    ticks: [0, ceil / 2, ceil],
    isZoomed: ceil < 100,
  }
}

export function buildNonCollidingAxisTicks(
  domainStartMs: number,
  domainEndMs: number,
  nowMs: number,
  hasFutureHorizon: boolean,
  range: TrendRange,
  plotWidth: number,
  minGapPx = 56
): { ms: number; kind: "start" | "tick" | "now" | "end" }[] {
  if (plotWidth <= 0 || domainEndMs <= domainStartMs) return []
  const xAt = (ms: number) =>
    ((ms - domainStartMs) / (domainEndMs - domainStartMs)) * plotWidth

  const anchors: {
    ms: number
    x: number
    kind: "start" | "tick" | "now" | "end"
  }[] = [{ ms: domainStartMs, x: 0, kind: "start" }]

  const endX = plotWidth
  let keepEnd = endX >= minGapPx
  if (hasFutureHorizon) {
    const nx = xAt(nowMs)
    if (nx >= minGapPx * 0.75) {
      anchors.push({ ms: nowMs, x: nx, kind: "now" })
      if (endX - nx < minGapPx * 0.85) {
        keepEnd = false
      }
    }
  }
  if (keepEnd) {
    anchors.push({ ms: domainEndMs, x: endX, kind: "end" })
  }

  const stepMs =
    range === "5h"
      ? 60 * 60_000
      : range === "24h"
        ? 6 * 3600_000
        : range === "7d"
          ? 2 * 24 * 3600_000
          : 7 * 24 * 3600_000

  const firstTick = Math.ceil(domainStartMs / stepMs) * stepMs
  for (let t = firstTick; t < domainEndMs; t += stepMs) {
    const tx = xAt(t)
    const collides = anchors.some((a) => Math.abs(a.x - tx) < minGapPx)
    if (!collides) {
      anchors.push({ ms: t, x: tx, kind: "tick" })
    }
  }

  anchors.sort((a, b) => a.ms - b.ms)
  return anchors.map(({ ms, kind }) => ({ ms, kind }))
}

export function buildQuotaTrendModel(
  history: UsageReportHistory | null,
  range: TrendRange,
  nowMs: number,
  readout: "used" | "left",
  options?: QuotaTrendBuildOptions
): QuotaTrendModel {
  const domainStartMs = nowMs - TREND_RANGE_HOURS[range] * 60 * 60 * 1000
  const liveWinMap = new Map((options?.liveWindows ?? []).map((w) => [w.id, w]))

  if (!history || history.points.length === 0) {
    return {
      domainStartMs,
      domainEndMs: nowMs,
      nowMs,
      hasFutureHorizon: false,
      hasFiveHour: false,
      fiveHourSpan: null,
      fiveHourCycles: [],
      yDomain: { min: 0, max: 100, ticks: [0, 50, 100], isZoomed: false },
      scopes: [],
      activeScope: null,
      series: [],
      guides: [],
      primaryGuide: null,
    }
  }

  const allPoints = history.points
    .map((pt) => ({ pt, ms: Date.parse(pt.at) }))
    .filter((entry) => Number.isFinite(entry.ms))
    .sort((a, b) => a.ms - b.ms)

  const fullSeriesPoints = new Map<string, QuotaSeriesPoint[]>()
  for (const { pt, ms } of allPoints) {
    for (const win of pt.windows) {
      if (!Number.isFinite(win.used_percent)) continue
      const clamped = Math.max(0, Math.min(100, win.used_percent))
      const value = toDisplayPercent(clamped, readout)
      let list = fullSeriesPoints.get(win.id)
      if (!list) {
        list = []
        fullSeriesPoints.set(win.id, list)
      }
      list.push({
        ms,
        usedPercent: clamped,
        value,
        resetsAt: win.resets_at,
        durationMins: win.duration_mins,
      })
    }
  }

  const inRange = allPoints.filter(
    (entry) => entry.ms >= domainStartMs && entry.ms <= nowMs + 60_000
  )

  const grouped = new Map<
    string,
    {
      id: string
      kind: UsageWindowKind
      scopeLabel: string | null
      isFiveHour: boolean
      points: QuotaSeriesPoint[]
    }
  >()

  for (const { pt, ms } of inRange) {
    for (const win of pt.windows) {
      if (!Number.isFinite(win.used_percent)) continue
      const clamped = Math.max(0, Math.min(100, win.used_percent))
      const value = toDisplayPercent(clamped, readout)
      const five = isFiveHourWindow(win)
      const liveWin = liveWinMap.get(win.id)
      let bucket = grouped.get(win.id)
      if (!bucket) {
        bucket = {
          id: win.id,
          kind: win.kind,
          scopeLabel: inferWindowScope(win.id, liveWin?.scope_label),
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
        durationMins: win.duration_mins,
      })
    }
  }

  const scopesSeen = new Set<string>()
  let hasUnscopedSeries = false
  for (const entry of grouped.values()) {
    if (entry.scopeLabel) scopesSeen.add(entry.scopeLabel)
    else hasUnscopedSeries = true
  }
  const scopes =
    !hasUnscopedSeries && scopesSeen.size > 1
      ? Array.from(scopesSeen).sort((a, b) => a.localeCompare(b))
      : []

  // For multi-pool accounts (e.g. Antigravity's independent model groups),
  // default to the most active pool so one calm chart never tangles 4 curves.
  const defaultScope = (() => {
    if (scopes.length <= 1) return null
    let bestScope = scopes[0]
    let bestScore = -Infinity
    for (const scope of scopes) {
      let score = 0
      for (const entry of grouped.values()) {
        if (entry.scopeLabel !== scope) continue
        const last = entry.points[entry.points.length - 1]
        if (!last) continue
        if (entry.isFiveHour && last.usedPercent > ACTIVE_USED_EPS) {
          score += 1000 + last.usedPercent
        } else {
          score += last.usedPercent
        }
      }
      if (score > bestScore) {
        bestScore = score
        bestScope = scope
      }
    }
    return bestScope
  })()

  const activeScope =
    scopes.length > 1
      ? options?.scopeFilter && scopesSeen.has(options.scopeFilter)
        ? options.scopeFilter
        : options?.scopeFilter === "all"
          ? null
          : defaultScope
      : null

  // Group by scope first when multi-scope (e.g. Claude and GPT 5h + Weekly,
  // then Gemini 5h + Weekly), else 5h before Weekly/Monthly.
  const hasMultiScopes = scopes.length > 1
  const sortedEntries = Array.from(grouped.values()).sort((a, b) => {
    if (hasMultiScopes) {
      const sa = a.scopeLabel ?? "\uffff"
      const sb = b.scopeLabel ?? "\uffff"
      if (sa !== sb) return sa.localeCompare(sb)
    }
    if (a.isFiveHour !== b.isFiveHour) return a.isFiveHour ? -1 : 1
    const sa = a.scopeLabel ?? ""
    const sb = b.scopeLabel ?? ""
    if (sa !== sb) return sa.localeCompare(sb)
    return a.id.localeCompare(b.id)
  })

  const visibleEntries = activeScope
    ? sortedEntries.filter((e) => e.scopeLabel === activeScope)
    : sortedEntries

  const familyCounts = { fiveHour: 0, weekly: 0, monthly: 0, other: 0 }
  const visibleDrafts = visibleEntries.map((entry) => {
    let familyIdx = 0
    if (entry.isFiveHour) {
      familyIdx = familyCounts.fiveHour
      familyCounts.fiveHour += 1
    } else if (entry.kind === "weekly") {
      familyIdx = familyCounts.weekly
      familyCounts.weekly += 1
    } else if (entry.kind === "monthly") {
      familyIdx = familyCounts.monthly
      familyCounts.monthly += 1
    } else {
      familyIdx = familyCounts.other
      familyCounts.other += 1
    }

    const color = pickSeriesColor(entry.kind, entry.isFiveHour, familyIdx)
    const fullPts = fullSeriesPoints.get(entry.id) ?? entry.points
    const liveWin = liveWinMap.get(entry.id)
    const cycles = entry.isFiveHour
      ? resolveSeriesFiveHourCycles(fullPts, liveWin, nowMs)
      : []
    const lastPt = entry.points[entry.points.length - 1]
    const latestUsed = liveWin
      ? Math.max(0, Math.min(100, liveWin.used_percent))
      : (lastPt?.usedPercent ?? null)

    return {
      key: entry.id,
      id: entry.id,
      kind: entry.kind,
      scopeLabel: entry.scopeLabel,
      isFiveHour: entry.isFiveHour,
      color,
      fullPts,
      points: entry.points,
      cycles,
      latestUsedPercent: latestUsed,
      latestValue:
        latestUsed !== null ? toDisplayPercent(latestUsed, readout) : null,
    }
  })

  const rawGuidesByKey = new Map<string, RawSeriesGuide>()
  const rawGuides: RawSeriesGuide[] = []
  for (const d of visibleDrafts) {
    const raw = computeRawSeriesGuide(d, nowMs, liveWinMap.get(d.id))
    if (raw) {
      rawGuidesByKey.set(d.key, raw)
      rawGuides.push(raw)
    }
  }
  rawGuides.sort(
    (a, b) => guidePriorityScore(b, range) - guidePriorityScore(a, range)
  )

  const primaryRaw = rawGuides[0] ?? null
  const maxPointMs = inRange.reduce((m, e) => Math.max(m, e.ms), nowMs)
  let domainEndMs = Math.max(nowMs, maxPointMs)

  if (options?.extendHorizon !== false) {
    const horizonCap = nowMs + MAX_FUTURE_HORIZON_MS[range]
    if (range === "5h" || range === "24h") {
      for (const d of visibleDrafts) {
        for (const c of d.cycles) {
          if (c.startMs <= nowMs && c.endMs > nowMs) {
            domainEndMs = Math.max(domainEndMs, Math.min(c.endMs, horizonCap))
          }
        }
      }
    } else if (primaryRaw && primaryRaw.cycleEndMs > nowMs) {
      domainEndMs = Math.max(
        domainEndMs,
        Math.min(primaryRaw.cycleEndMs, horizonCap)
      )
    }
  }

  const finalizedByKey = new Map<string, QuotaSeriesGuide>()
  const guides = rawGuides.map((raw) => {
    const fin = finalizeGuide(raw, domainStartMs, domainEndMs, readout)
    finalizedByKey.set(fin.seriesKey, fin)
    return fin
  })

  const series: QuotaSeries[] = visibleDrafts.map((d) => ({
    key: d.key,
    id: d.id,
    kind: d.kind,
    scopeLabel: d.scopeLabel,
    isFiveHour: d.isFiveHour,
    color: d.color,
    latestValue: d.latestValue,
    latestUsedPercent: d.latestUsedPercent,
    points: d.points,
    cycleEpisodes: splitPointsIntoCycleEpisodes(d.points),
    segments: buildSegments(d.points, d.isFiveHour, d.cycles),
    fiveHourCycles: d.cycles,
    fiveHourEpisodes: d.isFiveHour
      ? buildFiveHourEpisodes(
          d.key,
          d.fullPts,
          d.cycles,
          domainStartMs,
          domainEndMs,
          nowMs,
          readout
        )
      : [],
    guide: finalizedByKey.get(d.key) ?? null,
  }))

  const fiveHourCycles: FiveHourCycleBand[] = []
  for (const s of series) {
    if (!s.isFiveHour) continue
    s.fiveHourCycles.forEach((c, idx) => {
      if (c.endMs <= domainStartMs || c.startMs >= domainEndMs) return
      fiveHourCycles.push({
        key: `${s.key}:cycle:${idx}`,
        seriesKey: s.key,
        scopeLabel: s.scopeLabel,
        color: s.color,
        startMs: c.startMs,
        endMs: c.endMs,
        isActiveNow: c.startMs <= nowMs && c.endMs > nowMs,
      })
    })
  }
  fiveHourCycles.sort((a, b) => a.startMs - b.startMs)

  const primaryGuide = guides[0] ?? null
  const yDomain = resolveQuotaYDomain(series, primaryGuide, readout)
  const latestBand =
    fiveHourCycles.find((c) => c.isActiveNow) ??
    fiveHourCycles[fiveHourCycles.length - 1] ??
    null
  const hasFiveHour = fiveHourCycles.length > 0

  return {
    domainStartMs,
    domainEndMs,
    nowMs,
    hasFutureHorizon: domainEndMs > nowMs + 60_000,
    hasFiveHour,
    fiveHourSpan: latestBand
      ? { startMs: latestBand.startMs, endMs: latestBand.endMs }
      : null,
    fiveHourCycles,
    yDomain,
    scopes,
    activeScope,
    series,
    guides,
    primaryGuide,
  }
}

export const LONG_RANGE_BUCKET_MS: Record<"7d" | "30d", number> = {
  "7d": 6 * 60 * 60 * 1000,
  "30d": 24 * 60 * 60 * 1000,
}

export function pickDefaultLongRangeSeriesKey(
  series: ReadonlyArray<QuotaSeries>,
  primaryGuide: QuotaSeriesGuide | null
): string | null {
  if (series.length === 0) return null
  const primaryWeekly =
    series.find((s) => !s.isFiveHour && s.kind === "weekly" && !s.scopeLabel) ??
    series.find((s) => !s.isFiveHour && s.kind === "weekly")
  if (primaryWeekly) return primaryWeekly.key
  const primaryMonthly = series.find(
    (s) => !s.isFiveHour && s.kind === "monthly"
  )
  if (primaryMonthly) return primaryMonthly.key
  const anyLong = series.find((s) => !s.isFiveHour)
  if (anyLong) return anyLong.key
  if (primaryGuide && series.some((s) => s.key === primaryGuide.seriesKey)) {
    return primaryGuide.seriesKey
  }
  return series[0].key
}

/**
 * Buckets 7d (6-hour slots) and 30d (daily slots) quota history into discrete
 * bars with explicit cycle-reset markers and projected future ghost bars.
 */
export function buildQuotaBarModel(
  model: QuotaTrendModel,
  range: "7d" | "30d",
  readout: "used" | "left",
  options?: QuotaBarBuildOptions
): QuotaBarModel | null {
  if (model.series.length === 0) return null
  const chosenKey =
    options?.seriesKey && model.series.some((s) => s.key === options.seriesKey)
      ? options.seriesKey
      : pickDefaultLongRangeSeriesKey(model.series, model.primaryGuide)
  if (!chosenKey) return null

  const activeSeries = model.series.find((s) => s.key === chosenKey)
  if (!activeSeries) return null

  const bucketMs = LONG_RANGE_BUCKET_MS[range]
  const tzOffsetMs = options?.tzOffsetMs ?? 0
  const alignFloor = (ms: number) =>
    Math.floor((ms - tzOffsetMs) / bucketMs) * bucketMs + tzOffsetMs
  const alignCeil = (ms: number) =>
    Math.ceil((ms - tzOffsetMs) / bucketMs) * bucketMs + tzOffsetMs

  const barDomainStartMs = alignFloor(model.domainStartMs)
  const nowBucketStartMs = alignFloor(model.nowMs)
  const nowBucketEndMs = nowBucketStartMs + bucketMs

  const byBucket = new Map<number, QuotaSeriesPoint[]>()
  for (const pt of activeSeries.points) {
    const bStart = alignFloor(pt.ms)
    if (bStart < barDomainStartMs || bStart > nowBucketStartMs) continue
    let list = byBucket.get(bStart)
    if (!list) {
      list = []
      byBucket.set(bStart, list)
    }
    list.push(pt)
  }

  const otherSeries = model.series.filter((s) => s.key !== activeSeries.key)
  const otherByBucket = new Map<string, Map<number, QuotaSeriesPoint[]>>()
  for (const os of otherSeries) {
    const map = new Map<number, QuotaSeriesPoint[]>()
    for (const pt of os.points) {
      const bStart = alignFloor(pt.ms)
      if (bStart < barDomainStartMs || bStart > nowBucketStartMs) continue
      let list = map.get(bStart)
      if (!list) {
        list = []
        map.set(bStart, list)
      }
      list.push(pt)
    }
    otherByBucket.set(os.key, map)
  }

  const sortedStarts = Array.from(byBucket.keys()).sort((a, b) => a - b)
  const historicalRaw: {
    startMs: number
    endMs: number
    sample: QuotaSeriesPoint
    extras: QuotaBarBucketExtra[]
  }[] = []

  for (const bStart of sortedStarts) {
    const pts = byBucket.get(bStart)!
    let sample = pts[pts.length - 1]
    if (activeSeries.isFiveHour) {
      sample = pts.reduce((best, cur) =>
        cur.usedPercent > best.usedPercent ||
        (cur.usedPercent === best.usedPercent && cur.ms > best.ms)
          ? cur
          : best
      )
    }

    const extras: QuotaBarBucketExtra[] = []
    for (const os of otherSeries) {
      const opts = otherByBucket.get(os.key)?.get(bStart)
      if (!opts || opts.length === 0) continue
      if (os.isFiveHour) {
        const peak = opts.reduce((best, cur) =>
          cur.usedPercent > best.usedPercent ? cur : best
        )
        if (peak.usedPercent > ACTIVE_USED_EPS) {
          extras.push({
            seriesKey: os.key,
            value: peak.value,
            usedPercent: peak.usedPercent,
            isPeak: true,
          })
        }
      } else {
        const last = opts[opts.length - 1]
        extras.push({
          seriesKey: os.key,
          value: last.value,
          usedPercent: last.usedPercent,
          isPeak: false,
        })
      }
    }

    historicalRaw.push({
      startMs: bStart,
      endMs: bStart + bucketMs,
      sample,
      extras,
    })
  }

  const resets: QuotaBarResetMarker[] = []
  if (!activeSeries.isFiveHour) {
    for (let i = 1; i < historicalRaw.length; i += 1) {
      const prev = historicalRaw[i - 1]
      const curr = historicalRaw[i]
      if (isWindowResetTransition(prev.sample, curr.sample)) {
        resets.push({
          key: `reset:${curr.startMs}`,
          ms: curr.startMs,
        })
      }
    }
  }

  const latestResetMs =
    resets.length > 0 ? resets[resets.length - 1].ms : -Infinity

  const buckets: QuotaBarBucket[] = historicalRaw.map((entry) => ({
    key: `bar:${entry.startMs}`,
    startMs: entry.startMs,
    endMs: entry.endMs,
    centerMs: entry.startMs + bucketMs / 2,
    value: entry.sample.value,
    usedPercent: entry.sample.usedPercent,
    isForecast: false,
    isCurrentCycle: activeSeries.isFiveHour
      ? entry.sample.usedPercent > ACTIVE_USED_EPS
      : entry.startMs >= latestResetMs,
    isNowBucket: entry.startMs === nowBucketStartMs,
    sampleMs: entry.sample.ms,
    extras: entry.extras,
  }))

  const activeGuide = activeSeries.isFiveHour ? null : activeSeries.guide
  const includeForecast = options?.includeForecast !== false
  let barDomainEndMs = nowBucketEndMs
  if (
    includeForecast &&
    activeGuide?.forecastSegment &&
    model.hasFutureHorizon &&
    activeGuide.cycleEndMs > nowBucketEndMs
  ) {
    const fc = activeGuide.forecastSegment
    const fcHorizonEnd = Math.min(model.domainEndMs, activeGuide.cycleEndMs)
    const spanMs = Math.max(1, fc.x2Ms - fc.x1Ms)
    let fcIndex = 0
    for (
      let bStart = nowBucketEndMs;
      bStart < fcHorizonEnd;
      bStart += bucketMs
    ) {
      fcIndex += 1
      const bEnd = bStart + bucketMs
      const sampleT = Math.min(model.nowMs + fcIndex * bucketMs, fc.x2Ms)
      const ratio = Math.max(0, Math.min(1, (sampleT - fc.x1Ms) / spanMs))
      const value = Math.max(0, Math.min(100, fc.y1 + (fc.y2 - fc.y1) * ratio))
      const usedPercent = readout === "left" ? 100 - value : value
      buckets.push({
        key: `fc:${bStart}`,
        startMs: bStart,
        endMs: bEnd,
        centerMs: bStart + bucketMs / 2,
        value,
        usedPercent,
        isForecast: true,
        isCurrentCycle: true,
        isNowBucket: false,
        sampleMs: sampleT,
        extras: [],
      })
      barDomainEndMs = Math.max(barDomainEndMs, bEnd)
    }
  } else if (
    includeForecast &&
    !activeSeries.isFiveHour &&
    model.hasFutureHorizon
  ) {
    barDomainEndMs = Math.max(barDomainEndMs, alignCeil(model.domainEndMs))
  }

  const overlaySeriesKeys = otherSeries
    .filter((s) => !s.isFiveHour)
    .map((s) => s.key)

  return {
    seriesKey: activeSeries.key,
    bucketMs,
    domainStartMs: barDomainStartMs,
    domainEndMs: barDomainEndMs,
    nowBucketStartMs,
    nowBucketEndMs,
    buckets,
    resets,
    overlaySeriesKeys,
    guide: activeGuide,
  }
}

function unitText(balance: UsageHistoryBalancePoint): string {
  return balance.unit.kind === "currency" ? balance.unit.code : "credits"
}

export function reportHasCredits(history: UsageReportHistory | null): boolean {
  if (!history) return false
  return history.points.some(
    (pt) =>
      (pt.reset_credits !== null &&
        Number.isFinite(pt.reset_credits) &&
        pt.reset_credits > 0) ||
      pt.balances.some(
        (b) =>
          (b.remaining !== null &&
            Number.isFinite(b.remaining) &&
            b.remaining > 0) ||
          (b.used !== null && Number.isFinite(b.used) && b.used > 0)
      )
  )
}

export function resolveCreditsYDomain(
  series: ReadonlyArray<CreditsSeries>
): CreditsYDomain {
  let hi = 0
  let lo = Infinity
  for (const s of series) {
    for (const p of s.points) {
      hi = Math.max(hi, p.value)
      lo = Math.min(lo, p.value)
    }
  }
  if (hi <= 0 || !Number.isFinite(lo)) {
    return { min: 0, max: 10, ticks: [0, 5, 10], isZoomed: false }
  }
  const niceHalfSteps = (minHalf: number): number[] => {
    const safe = Math.max(hi >= 2 ? 1 : 0.5, minHalf)
    const pow = 10 ** Math.floor(Math.log10(safe))
    const baseMults =
      pow < 1 ? [0.5, 1, 2, 5, 10] : [1, 2, 5, 10, 15, 20, 25, 50, 100]
    return baseMults
      .map((m) => m * pow)
      .filter((s) => (hi >= 2 ? Number.isInteger(s) : true) && s >= safe - 1e-9)
  }
  const span = hi - lo
  if (lo > hi * 0.55 && span < hi * 0.45) {
    const minSpan = Math.max(span * 1.16, hi * 0.1, hi >= 2 ? 2 : 1)
    for (const halfStep of niceHalfSteps(minSpan / 2)) {
      const pad = Math.min(halfStep * 0.08, Math.max(0.15, span * 0.08))
      const anchor =
        halfStep >= 25 ? 25 : halfStep >= 10 ? 10 : halfStep >= 5 ? 5 : halfStep
      const idealFloor = (lo + hi) / 2 - halfStep
      const snapped = Math.max(0, Math.round(idealFloor / anchor) * anchor)
      const floored = Math.max(0, Math.floor((lo - pad) / anchor) * anchor)
      for (const floor of [snapped, floored]) {
        const ceil = floor + halfStep * 2
        if (floor > 0 && floor <= lo - pad && ceil >= hi + pad) {
          return {
            min: floor,
            max: ceil,
            ticks: [floor, floor + halfStep, ceil],
            isZoomed: true,
          }
        }
      }
    }
  }
  const half = niceHalfSteps((hi * 1.08) / 2)[0] ?? 5
  return { min: 0, max: half * 2, ticks: [0, half, half * 2], isZoomed: false }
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
    return {
      domainStartMs,
      domainEndMs,
      yDomain: { min: 0, max: 10, ticks: [0, 5, 10], isZoomed: false },
      series: [],
    }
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

  const hasPositiveResetCredits = inRange.some(
    ({ pt }) =>
      pt.reset_credits !== null &&
      Number.isFinite(pt.reset_credits) &&
      pt.reset_credits > 0
  )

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
    if (
      hasPositiveResetCredits &&
      pt.reset_credits !== null &&
      Number.isFinite(pt.reset_credits)
    ) {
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
    yDomain: resolveCreditsYDomain(series),
    series,
  }
}
