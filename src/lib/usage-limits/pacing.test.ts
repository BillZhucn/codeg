import { describe, expect, it } from "vitest"

import type { UsageWindow } from "@/lib/types"
import {
  computeWindowPacing,
  formatPaceRate,
  formatPaceSpan,
  paceMarkerPercent,
  resolveWindowDurationMs,
} from "./pacing"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const BASE_NOW = Date.parse("2026-12-19T12:00:00Z")

function makeWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    scope_label: null,
    used_percent: 50,
    resets_at: new Date(BASE_NOW + 3.5 * DAY).toISOString(),
    duration_mins: 10_080,
    model_scope: [],
    ...overrides,
  }
}

describe("resolveWindowDurationMs", () => {
  it("uses reported duration_mins when available", () => {
    const win = makeWindow({ duration_mins: 300, kind: "session" })
    expect(resolveWindowDurationMs(win, BASE_NOW + 2 * HOUR)).toBe(5 * HOUR)
  })

  it("keeps 30-day fallback monthly window tied to calendar month across the cycle", () => {
    const resetsAt = Date.parse("2027-01-31T00:00:00Z")
    const win = makeWindow({
      kind: "monthly",
      duration_mins: 30 * 24 * 60,
      used_percent: 5,
      resets_at: new Date(resetsAt).toISOString(),
    })
    expect(resolveWindowDurationMs(win, resetsAt)).toBe(31 * DAY)

    const beforeCutoff = computeWindowPacing(
      win,
      Date.parse("2026-12-31T23:59:00Z")
    )
    const afterCutoff = computeWindowPacing(
      win,
      Date.parse("2027-01-01T00:00:00Z")
    )
    expect(beforeCutoff?.totalMs).toBe(31 * DAY)
    expect(afterCutoff?.totalMs).toBe(31 * DAY)
    expect(afterCutoff!.elapsedMs - beforeCutoff!.elapsedMs).toBe(MINUTE)
    expect(afterCutoff?.burnRatePerUnit).not.toBeNull()
  })

  it("preserves explicit non-fallback monthly duration_mins", () => {
    const resetsAt = Date.parse("2027-01-31T00:00:00Z")
    const win = makeWindow({
      kind: "monthly",
      duration_mins: 29 * 24 * 60,
      resets_at: new Date(resetsAt).toISOString(),
    })
    expect(resolveWindowDurationMs(win, resetsAt)).toBe(29 * DAY)
  })

  it("infers weekly and monthly durations when duration_mins is null", () => {
    const weekly = makeWindow({ kind: "weekly", duration_mins: null })
    expect(resolveWindowDurationMs(weekly, BASE_NOW + 2 * DAY)).toBe(7 * DAY)
    const monthly = makeWindow({ kind: "monthly", duration_mins: null })
    expect(
      resolveWindowDurationMs(monthly, Date.parse("2026-03-01T00:00:00Z"))
    ).toBe(28 * DAY)
  })

  it("returns null for unknown other/session durations", () => {
    const other = makeWindow({ kind: "other", duration_mins: null })
    expect(resolveWindowDurationMs(other, BASE_NOW + DAY)).toBeNull()
    const session = makeWindow({ kind: "session", duration_mins: null })
    expect(resolveWindowDurationMs(session, BASE_NOW + HOUR)).toBeNull()
  })
})

describe("computeWindowPacing", () => {
  it("returns null for missing reset, past reset, unknown duration, or clock skew", () => {
    expect(computeWindowPacing(makeWindow({ resets_at: null }), BASE_NOW)).toBe(
      null
    )
    expect(
      computeWindowPacing(
        makeWindow({ resets_at: new Date(BASE_NOW - MINUTE).toISOString() }),
        BASE_NOW
      )
    ).toBeNull()
    expect(
      computeWindowPacing(
        makeWindow({ kind: "other", duration_mins: null }),
        BASE_NOW
      )
    ).toBeNull()
    expect(
      computeWindowPacing(
        makeWindow({
          resets_at: new Date(BASE_NOW + 7 * DAY + 30 * MINUTE).toISOString(),
        }),
        BASE_NOW
      )
    ).toBeNull()
  })

  it("reports on_track when usage matches elapsed time", () => {
    const pacing = computeWindowPacing(
      makeWindow({ used_percent: 50 }),
      BASE_NOW
    )
    expect(pacing).not.toBeNull()
    expect(pacing!.status).toBe("on_track")
    expect(pacing!.unit).toBe("day")
    expect(pacing!.elapsedPercent).toBeCloseTo(50, 2)
    expect(pacing!.burnRatePerUnit).toBeCloseTo(50 / 3.5, 2)
    expect(pacing!.remainingBudget).toMatchObject({
      kind: "per_day",
      remainingPercent: 50,
    })
    expect(pacing!.projectedExhaustion).toBeNull()
  })

  it("reports exhausted at 99.5% or above", () => {
    const pacing = computeWindowPacing(
      makeWindow({ used_percent: 99.6 }),
      BASE_NOW
    )
    expect(pacing?.status).toBe("exhausted")
    expect(pacing?.remainingBudget).toEqual({ kind: "exhausted" })
    expect(pacing?.projectedExhaustion).toBeNull()
  })

  it("reports idle at 0.1% or below with zero burn rate", () => {
    const pacing = computeWindowPacing(
      makeWindow({ used_percent: 0.1 }),
      BASE_NOW
    )
    expect(pacing?.status).toBe("idle")
    expect(pacing?.burnRatePerUnit).toBe(0)
  })

  it("suppresses burn-rate spikes early in the window unless usage is already high", () => {
    const earlyLow = computeWindowPacing(
      makeWindow({
        used_percent: 5,
        resets_at: new Date(BASE_NOW + 7 * DAY - 2 * HOUR).toISOString(),
      }),
      BASE_NOW
    )
    expect(earlyLow?.status).toBe("early")
    expect(earlyLow?.burnRatePerUnit).toBeNull()

    const earlyHigh = computeWindowPacing(
      makeWindow({
        used_percent: 24,
        resets_at: new Date(BASE_NOW + 7 * DAY - 2 * HOUR).toISOString(),
      }),
      BASE_NOW
    )
    expect(earlyHigh?.status).toBe("too_fast")
    expect(earlyHigh?.burnRatePerUnit).toBeNull()
    expect(earlyHigh?.projectedExhaustion).toBeNull()
  })

  it("reports relaxed when well below linear pace", () => {
    const pacing = computeWindowPacing(
      makeWindow({ used_percent: 20 }),
      BASE_NOW
    )
    expect(pacing?.status).toBe("relaxed")
    expect(pacing?.projectedExhaustion).toBeNull()
  })

  it("reports fast and too_fast with projected exhaustion shortfall", () => {
    const fast = computeWindowPacing(makeWindow({ used_percent: 60 }), BASE_NOW)
    expect(fast?.status).toBe("fast")
    expect(fast?.projectedExhaustion).not.toBeNull()
    expect(fast!.projectedExhaustion!.shortfallMs).toBeGreaterThan(2 * HOUR)

    const tooFast = computeWindowPacing(
      makeWindow({ used_percent: 80 }),
      BASE_NOW
    )
    expect(tooFast?.status).toBe("too_fast")
    expect(tooFast?.projectedExhaustion).not.toBeNull()
  })

  it("uses before_reset_total when less than one day/hour remains", () => {
    const weeklyEnding = computeWindowPacing(
      makeWindow({
        used_percent: 75,
        resets_at: new Date(BASE_NOW + 6 * HOUR).toISOString(),
      }),
      BASE_NOW
    )
    expect(weeklyEnding?.remainingBudget).toEqual({
      kind: "before_reset_total",
      remainingPercent: 25,
      remainingMs: 6 * HOUR,
    })

    const sessionEnding = computeWindowPacing(
      makeWindow({
        id: "five_hour",
        kind: "session",
        duration_mins: 300,
        used_percent: 60,
        resets_at: new Date(BASE_NOW + 30 * MINUTE).toISOString(),
      }),
      BASE_NOW
    )
    expect(sessionEnding?.unit).toBe("hour")
    expect(sessionEnding?.remainingBudget).toEqual({
      kind: "before_reset_total",
      remainingPercent: 40,
      remainingMs: 30 * MINUTE,
    })
  })

  it("computes per_hour budget for 5h session windows", () => {
    const pacing = computeWindowPacing(
      makeWindow({
        id: "five_hour",
        kind: "session",
        duration_mins: 300,
        used_percent: 40,
        resets_at: new Date(BASE_NOW + 3 * HOUR).toISOString(),
      }),
      BASE_NOW
    )
    expect(pacing?.unit).toBe("hour")
    expect(pacing?.status).toBe("on_track")
    expect(pacing?.burnRatePerUnit).toBeCloseTo(20, 2)
    expect(pacing?.remainingBudget).toMatchObject({
      kind: "per_hour",
      remainingPercent: 60,
      remainingHours: 3,
    })
  })
})

describe("paceMarkerPercent", () => {
  it("maps elapsed percentage for used and left readouts and clamps bounds", () => {
    expect(paceMarkerPercent(25, "used")).toBe(25)
    expect(paceMarkerPercent(25, "left")).toBe(75)
    expect(paceMarkerPercent(0, "used")).toBe(0)
    expect(paceMarkerPercent(0, "left")).toBe(100)
    expect(paceMarkerPercent(100, "used")).toBe(100)
    expect(paceMarkerPercent(100, "left")).toBe(0)
    expect(paceMarkerPercent(-5, "used")).toBe(0)
    expect(paceMarkerPercent(-5, "left")).toBe(100)
    expect(paceMarkerPercent(120, "used")).toBe(100)
    expect(paceMarkerPercent(120, "left")).toBe(0)
  })
})

describe("formatting helpers", () => {
  it("formats rates and spans cleanly", () => {
    expect(formatPaceRate(14.26, "en-US")).toBe("14.3")
    expect(formatPaceRate(125.4, "en-US")).toBe("125")
    expect(formatPaceSpan(1.44 * DAY)).toEqual({ kind: "days", days: 1.4 })
    expect(formatPaceSpan(3.26 * HOUR)).toEqual({ kind: "hours", hours: 3.3 })
    expect(formatPaceSpan(12.2 * MINUTE)).toEqual({
      kind: "minutes",
      minutes: 13,
    })
  })
})
