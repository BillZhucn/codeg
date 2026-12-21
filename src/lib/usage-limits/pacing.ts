import type { UsageWindow } from "@/lib/types"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const SKEW_TOLERANCE_MS = 10 * MINUTE

export type PacingUnit = "day" | "hour"

export type PacingStatus =
  | "exhausted"
  | "idle"
  | "early"
  | "relaxed"
  | "on_track"
  | "fast"
  | "too_fast"

export type RemainingBudget =
  | { kind: "exhausted" }
  | {
      kind: "per_day"
      rate: number
      remainingPercent: number
      remainingDays: number
    }
  | {
      kind: "per_hour"
      rate: number
      remainingPercent: number
      remainingHours: number
    }
  | {
      kind: "before_reset_total"
      remainingPercent: number
      remainingMs: number
    }

export interface ProjectedExhaustion {
  msToExhaust: number
  shortfallMs: number
}

export interface WindowPacing {
  totalMs: number
  elapsedMs: number
  remainingMs: number
  elapsedPercent: number
  usedPercent: number
  remainingPercent: number
  unit: PacingUnit
  baselinePerUnit: number
  /** Current consumption rate in % per `unit`, or null during early warm-up. */
  burnRatePerUnit: number | null
  remainingBudget: RemainingBudget
  status: PacingStatus
  projectedExhaustion: ProjectedExhaustion | null
}

export type PaceSpan =
  | { kind: "days"; days: number }
  | { kind: "hours"; hours: number }
  | { kind: "minutes"; minutes: number }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function prevUtcCalendarMonthSpanMs(resetsAtMs: number): number {
  const end = new Date(resetsAtMs)
  const year = end.getUTCFullYear()
  const month = end.getUTCMonth()
  const day = end.getUTCDate()
  const prevMonth = month === 0 ? 11 : month - 1
  const prevYear = month === 0 ? year - 1 : year
  const maxDay = new Date(Date.UTC(prevYear, prevMonth + 1, 0)).getUTCDate()
  const start = Date.UTC(
    prevYear,
    prevMonth,
    Math.min(day, maxDay),
    end.getUTCHours(),
    end.getUTCMinutes(),
    end.getUTCSeconds(),
    end.getUTCMilliseconds()
  )
  const span = resetsAtMs - start
  if (span >= 28 * DAY && span <= 31 * DAY) return span
  return 30 * DAY
}

const MONTHLY_FALLBACK_MINS = 43_200

/**
 * Total cycle length in ms for a timed quota window, or `null` when unknown
 * (for example, Gemini buckets without a reported duration).
 *
 * Always resolves independently of `now` so the inferred cycle length never
 * jumps midway through a billing period. Monthly windows with no duration or
 * the 30-day fallback (`43_200` mins) used by several sources resolve to the
 * calendar month ending at `resetsAtMs`.
 */
export function resolveWindowDurationMs(
  window: UsageWindow,
  resetsAtMs: number
): number | null {
  if (window.kind === "monthly") {
    if (
      window.duration_mins == null ||
      window.duration_mins <= 0 ||
      window.duration_mins === MONTHLY_FALLBACK_MINS
    ) {
      return prevUtcCalendarMonthSpanMs(resetsAtMs)
    }
    return window.duration_mins * MINUTE
  }
  if (window.duration_mins != null && window.duration_mins > 0) {
    return window.duration_mins * MINUTE
  }
  if (window.kind === "weekly") return 7 * DAY
  return null
}

/**
 * Computes burn rate, remaining budget per day/hour, and pacing status for a
 * single usage window at `now`. Returns `null` when the reset time or cycle
 * length is missing, already passed, or outside tolerance (clock skew).
 */
export function computeWindowPacing(
  window: UsageWindow,
  now: number
): WindowPacing | null {
  if (!window.resets_at) return null
  const resetsAtMs = Date.parse(window.resets_at)
  if (Number.isNaN(resetsAtMs)) return null
  const remainingMs = resetsAtMs - now
  if (remainingMs <= 0) return null

  const totalMs = resolveWindowDurationMs(window, resetsAtMs)
  if (totalMs === null || totalMs <= 0) return null
  if (remainingMs > totalMs + SKEW_TOLERANCE_MS) return null

  const elapsedMs = Math.max(0, totalMs - remainingMs)
  const elapsedPercent = clamp((elapsedMs / totalMs) * 100, 0, 100)
  const usedPercent = clamp(window.used_percent, 0, 100)
  const remainingPercent = 100 - usedPercent

  const isMultiDay = totalMs >= DAY
  const unit: PacingUnit = isMultiDay ? "day" : "hour"
  const unitMs = isMultiDay ? DAY : HOUR
  const baselinePerUnit = 100 / (totalMs / unitMs)
  const minElapsedForRate = isMultiDay
    ? 4 * HOUR
    : Math.min(20 * MINUTE, totalMs * 0.1)

  const burnRatePerUnit =
    usedPercent <= 0.1
      ? 0
      : elapsedMs >= minElapsedForRate
        ? usedPercent / (elapsedMs / unitMs)
        : null

  let remainingBudget: RemainingBudget
  if (usedPercent >= 99.5) {
    remainingBudget = { kind: "exhausted" }
  } else if (isMultiDay && remainingMs >= DAY) {
    const remainingDays = remainingMs / DAY
    remainingBudget = {
      kind: "per_day",
      rate: remainingPercent / remainingDays,
      remainingPercent,
      remainingDays,
    }
  } else if (!isMultiDay && remainingMs >= HOUR) {
    const remainingHours = remainingMs / HOUR
    remainingBudget = {
      kind: "per_hour",
      rate: remainingPercent / remainingHours,
      remainingPercent,
      remainingHours,
    }
  } else {
    remainingBudget = {
      kind: "before_reset_total",
      remainingPercent,
      remainingMs,
    }
  }

  let status: PacingStatus
  if (usedPercent >= 99.5) {
    status = "exhausted"
  } else if (usedPercent <= 0.1) {
    status = "idle"
  } else if (elapsedMs < minElapsedForRate) {
    status = usedPercent >= 20 ? "too_fast" : "early"
  } else {
    const deltaPct = usedPercent - elapsedPercent
    const paceRatio = usedPercent / elapsedPercent
    const budgetRatio = remainingPercent / (100 - elapsedPercent)
    if (
      (paceRatio >= 1.5 && deltaPct >= 12) ||
      (budgetRatio <= 0.5 && deltaPct >= 6) ||
      (usedPercent >= 90 && deltaPct >= 5)
    ) {
      status = "too_fast"
    } else if (
      (paceRatio >= 1.15 && deltaPct >= 5) ||
      (budgetRatio <= 0.8 && deltaPct >= 4)
    ) {
      status = "fast"
    } else if (paceRatio <= 0.85 && deltaPct <= -5) {
      status = "relaxed"
    } else {
      status = "on_track"
    }
  }

  let projectedExhaustion: ProjectedExhaustion | null = null
  if (
    burnRatePerUnit != null &&
    burnRatePerUnit > 0 &&
    remainingPercent > 0 &&
    (status === "fast" || status === "too_fast")
  ) {
    const msToExhaust = (remainingPercent / usedPercent) * elapsedMs
    const shortfallMs = remainingMs - msToExhaust
    const minShortfall = isMultiDay ? 2 * HOUR : 15 * MINUTE
    if (shortfallMs > minShortfall) {
      projectedExhaustion = { msToExhaust, shortfallMs }
    }
  }

  return {
    totalMs,
    elapsedMs,
    remainingMs,
    elapsedPercent,
    usedPercent,
    remainingPercent,
    unit,
    baselinePerUnit,
    burnRatePerUnit,
    remainingBudget,
    status,
    projectedExhaustion,
  }
}

/**
 * Position (0..100) of the elapsed-time reference tick on a progress bar,
 * matching the bar's `used` (elapsed %) or `left` (remaining %) orientation.
 */
export function paceMarkerPercent(
  elapsedPercent: number,
  readout: "used" | "left"
): number {
  const safe = clamp(elapsedPercent, 0, 100)
  return readout === "used" ? safe : 100 - safe
}

export function formatPaceRate(rate: number, locale: string): string {
  const safe = Math.max(0, Number.isFinite(rate) ? rate : 0)
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: safe >= 100 ? 0 : 1,
    minimumFractionDigits: 0,
  }).format(safe)
}

export function formatPaceSpan(ms: number): PaceSpan {
  const safe = Math.max(0, ms)
  if (safe >= DAY) {
    return { kind: "days", days: Math.round((safe / DAY) * 10) / 10 }
  }
  if (safe >= HOUR) {
    return { kind: "hours", hours: Math.round((safe / HOUR) * 10) / 10 }
  }
  return { kind: "minutes", minutes: Math.max(1, Math.ceil(safe / MINUTE)) }
}
