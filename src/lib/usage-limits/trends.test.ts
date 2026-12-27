import { describe, expect, it } from "vitest"

import type { UsageReportHistory } from "@/lib/types"
import {
  buildCreditsTrendModel,
  buildNonCollidingAxisTicks,
  buildQuotaBarModel,
  buildQuotaTrendModel,
  FIVE_HOUR_COLOR,
  FIVE_HOUR_MS,
  FIVE_HOUR_PALETTE,
  inferWindowScope,
  isFiveHourWindow,
  reportHasCredits,
  resolveFiveHourSpan,
  resolveQuotaYDomain,
  resolveSeriesFiveHourCycles,
  WEEKLY_COLOR,
  WEEKLY_PALETTE,
} from "./trends"

const NOW = Date.parse("2026-12-20T12:00:00Z")
const iso = (ms: number) => new Date(ms).toISOString()

describe("usage-limits trends helpers", () => {
  it("identifies five-hour windows by id, duration, or session kind", () => {
    expect(
      isFiveHourWindow({ id: "five_hour", kind: "session", duration_mins: 300 })
    ).toBe(true)
    expect(
      isFiveHourWindow({ id: "primary", kind: "other", duration_mins: 301 })
    ).toBe(true)
    expect(
      isFiveHourWindow({
        id: "custom_session",
        kind: "session",
        duration_mins: null,
      })
    ).toBe(true)
    expect(
      isFiveHourWindow({ id: "weekly", kind: "weekly", duration_mins: 10080 })
    ).toBe(false)
  })

  it("reconstructs separate activated 5h cycles from true activation times and skips idle stretches", () => {
    const cycle1End = NOW - 12 * 3600_000
    const cycle1Start = cycle1End - FIVE_HOUR_MS // NOW - 17h
    const cycle2End = NOW + 2 * 3600_000
    const cycle2Start = cycle2End - FIVE_HOUR_MS // NOW - 3h

    const history: UsageReportHistory = {
      report_id: "claude:1",
      source: "claude",
      provider_name: null,
      account_label: "a@example.com",
      points: [
        {
          at: iso(NOW - 15 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 45,
              resets_at: iso(cycle1End),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 30,
              resets_at: iso(NOW + 5 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          // Idle stretch between the two activated 5-hour sessions.
          at: iso(NOW - 7 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 0,
              resets_at: null,
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 30,
              resets_at: iso(NOW + 5 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 1 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 30,
              resets_at: iso(cycle2End),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 35,
              resets_at: iso(NOW + 5 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }

    expect(resolveFiveHourSpan(history.points, NOW)).toEqual({
      startMs: cycle2Start,
      endMs: cycle2End,
    })

    const model = buildQuotaTrendModel(history, "24h", NOW, "left")
    expect(model.hasFiveHour).toBe(true)
    expect(model.hasFutureHorizon).toBe(true)
    expect(model.domainEndMs).toBe(cycle2End)
    expect(model.fiveHourCycles).toHaveLength(2)
    expect(model.fiveHourCycles[0]).toMatchObject({
      startMs: cycle1Start,
      endMs: cycle1End,
      isActiveNow: false,
    })
    expect(model.fiveHourCycles[1]).toMatchObject({
      startMs: cycle2Start,
      endMs: cycle2End,
      isActiveNow: true,
    })

    const five = model.series.find((s) => s.id === "five_hour")!
    const weekly = model.series.find((s) => s.id === "weekly")!
    expect(five.color).toBe(FIVE_HOUR_COLOR)
    expect(weekly.color).toBe(WEEKLY_COLOR)
    expect(five.points[2].value).toBe(70)

    // Segments outside the two activated 5h cycles span [cycle1End, NOW - 7h] and [NOW - 7h, cycle2Start].
    const idleSegs = five.segments.filter((seg) => !seg.inFiveHour)
    expect(idleSegs).toHaveLength(2)
    expect(idleSegs[0].x1Ms).toBe(cycle1End)
    expect(idleSegs[0].x2Ms).toBe(NOW - 7 * 3600_000)
    expect(idleSegs[1].x1Ms).toBe(NOW - 7 * 3600_000)
    expect(idleSegs[1].x2Ms).toBe(cycle2Start)
    const activeSeg = five.segments[five.segments.length - 1]
    expect(activeSeg.inFiveHour).toBe(true)
    expect(activeSeg.x1Ms).toBe(cycle2Start)

    // Usage plan and forecast guide are generated for the active 5h cycle.
    // Sample is at NOW - 1h (2h into the 5h cycle) with 30% used (15%/h),
    // so both summary and forecast endpoint consistently project 75% used (25% left) at reset.
    expect(model.primaryGuide).not.toBeNull()
    expect(model.primaryGuide!.cycleStartMs).toBe(cycle2Start)
    expect(model.primaryGuide!.cycleEndMs).toBe(cycle2End)
    expect(model.primaryGuide!.planSegment).not.toBeNull()
    expect(model.primaryGuide!.forecastSegment).not.toBeNull()
    expect(model.primaryGuide!.projectedLeftAtReset).toBeCloseTo(25, 1)
    expect(model.primaryGuide!.forecastSegment!.y2).toBeCloseTo(25, 1)

    // With a live window observed at NOW (3h elapsed, 30% used -> 10%/h),
    // both summary and forecast endpoint project 50% left at reset.
    const liveModel = buildQuotaTrendModel(history, "24h", NOW, "left", {
      liveWindows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5h window",
          scope_label: null,
          used_percent: 30,
          resets_at: iso(cycle2End),
          duration_mins: 300,
          model_scope: [],
        },
      ],
    })
    expect(liveModel.primaryGuide!.projectedLeftAtReset).toBeCloseTo(50, 1)
    expect(liveModel.primaryGuide!.forecastSegment!.y2).toBeCloseTo(50, 1)

    // Back-to-back 5h cycles with samples within 1 minute of reset must never bleed across episodes.
    const resetBoundary = NOW - 3600_000
    const backToBackHistory: UsageReportHistory = {
      ...history,
      points: [
        {
          at: iso(resetBoundary - 60_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 90,
              resets_at: iso(resetBoundary),
              duration_mins: 300,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(resetBoundary + 30_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 1,
              resets_at: iso(resetBoundary + FIVE_HOUR_MS),
              duration_mins: 300,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }
    const b2bModel = buildQuotaTrendModel(backToBackHistory, "24h", NOW, "left")
    const b2bFive = b2bModel.series.find((s) => s.id === "five_hour")!
    expect(b2bFive.fiveHourEpisodes).toHaveLength(2)
    expect(
      b2bFive.fiveHourEpisodes[0].points.map((p) => p.usedPercent)
    ).toEqual([0, 90])
    expect(
      b2bFive.fiveHourEpisodes[1].points.map((p) => p.usedPercent)
    ).toEqual([1])

    // Multi-week resets split cycleEpisodes cleanly instead of drawing vertical reset cliffs.
    const multiWeekHistory: UsageReportHistory = {
      ...history,
      points: [
        {
          at: iso(NOW - 5 * 24 * 3600_000),
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 42,
              resets_at: iso(NOW - 3 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 4 * 24 * 3600_000),
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 64,
              resets_at: iso(NOW - 3 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 2 * 24 * 3600_000),
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 8,
              resets_at: iso(NOW + 4 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 24 * 3600_000),
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 22,
              resets_at: iso(NOW + 4 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }
    const weekModel = buildQuotaTrendModel(multiWeekHistory, "7d", NOW, "left")
    expect(weekModel.series[0].cycleEpisodes).toHaveLength(2)
    expect(weekModel.series[0].cycleEpisodes[0]).toHaveLength(2)
    expect(weekModel.series[0].cycleEpisodes[1]).toHaveLength(2)

    // Including an active 5h linear plan in Y-domain keeps 0% visible so plan never clips early.
    expect(
      resolveQuotaYDomain(model.series, model.primaryGuide, "left", true)
    ).toEqual({
      min: 0,
      max: 100,
      ticks: [0, 50, 100],
      isZoomed: false,
    })
  })

  it("buckets 7d and 30d history into discrete bars with reset dividers, 5h peak caps, and forecast bars", () => {
    const day = 24 * 3600_000
    const prevReset = NOW - 3 * day
    const nextReset = NOW + 4 * day
    const history: UsageReportHistory = {
      report_id: "codex:1",
      source: "codex",
      provider_name: null,
      account_label: "b@example.com",
      points: [
        {
          at: iso(NOW - 5 * day),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 42,
              resets_at: iso(NOW - 5 * day + 2 * 3600_000),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 58,
              resets_at: iso(prevReset),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 4 * day),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 0,
              resets_at: null,
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 76,
              resets_at: iso(prevReset),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 2 * day),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 65,
              resets_at: iso(NOW - 2 * day + 2 * 3600_000),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 16,
              resets_at: iso(nextReset),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 30,
              resets_at: iso(NOW + 2 * 3600_000),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 42,
              resets_at: iso(nextReset),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }

    const m7d = buildQuotaTrendModel(history, "7d", NOW, "left")
    const bars7d = buildQuotaBarModel(m7d, "7d", "left")
    expect(bars7d).not.toBeNull()
    expect(bars7d!.seriesKey).toBe("weekly")
    expect(bars7d!.resets).toHaveLength(1)
    const histBars = bars7d!.buckets.filter((b) => !b.isForecast)
    const fcBars = bars7d!.buckets.filter((b) => b.isForecast)
    expect(histBars).toHaveLength(4)
    expect(histBars.filter((b) => b.isCurrentCycle)).toHaveLength(2)
    expect(histBars.filter((b) => !b.isCurrentCycle)).toHaveLength(2)
    expect(fcBars.length).toBeGreaterThan(0)
    // Active 5h peaks are recorded on the buckets where 5h was used, omitted on idle 0% buckets.
    expect(histBars[0].extras.find((e) => e.isPeak)?.value).toBe(58)
    expect(histBars[1].extras.find((e) => e.isPeak)).toBeUndefined()
    expect(histBars[2].extras.find((e) => e.isPeak)?.value).toBe(35)

    // Switching bar series to five_hour omits weekly reset dividers and multi-day forecast bars.
    const bars5h = buildQuotaBarModel(m7d, "7d", "left", {
      seriesKey: "five_hour",
    })
    expect(bars5h).not.toBeNull()
    expect(bars5h!.seriesKey).toBe("five_hour")
    expect(bars5h!.resets).toHaveLength(0)
    expect(bars5h!.buckets.some((b) => b.isForecast)).toBe(false)
    expect(bars5h!.overlaySeriesKeys).toEqual(["weekly"])

    // Turning off forecast removes future buckets and caps bar domain at nowBucketEnd.
    const barsNoFc = buildQuotaBarModel(m7d, "7d", "left", {
      includeForecast: false,
    })
    expect(barsNoFc!.buckets.some((b) => b.isForecast)).toBe(false)
    expect(barsNoFc!.domainEndMs).toBe(barsNoFc!.nowBucketEndMs)
  })

  it("disambiguates Antigravity multi-group windows by scope, distinct colors, and ignores unactivated 5h buckets", () => {
    expect(inferWindowScope("agy:claude-gpt-5h")).toBe("Claude and GPT")
    expect(inferWindowScope("agy:gemini-weekly")).toBe("Gemini")

    const history: UsageReportHistory = {
      report_id: "antigravity:1",
      source: "antigravity",
      provider_name: null,
      account_label: "dev@example.com",
      points: [
        {
          at: iso(NOW - 3600_000),
          windows: [
            {
              id: "agy:claude-gpt-5h",
              kind: "session",
              used_percent: 20,
              resets_at: iso(NOW + 2 * 3600_000),
              duration_mins: 300,
            },
            {
              id: "agy:claude-gpt-weekly",
              kind: "weekly",
              used_percent: 15,
              resets_at: iso(NOW + 4 * 24 * 3600_000),
              duration_mins: 10080,
            },
            {
              id: "agy:gemini-5h",
              kind: "session",
              used_percent: 0,
              resets_at: null,
              duration_mins: 300,
            },
            {
              id: "agy:gemini-weekly",
              kind: "weekly",
              used_percent: 28,
              resets_at: iso(NOW + 4 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }

    const defaultModel = buildQuotaTrendModel(history, "24h", NOW, "left")
    expect(defaultModel.scopes).toEqual(["Claude and GPT", "Gemini"])
    expect(defaultModel.activeScope).toBe("Claude and GPT")
    expect(defaultModel.series.map((s) => s.id)).toEqual([
      "agy:claude-gpt-5h",
      "agy:claude-gpt-weekly",
    ])

    const allModel = buildQuotaTrendModel(history, "24h", NOW, "left", {
      scopeFilter: "all",
    })
    expect(allModel.series).toHaveLength(4)
    const colors = allModel.series.map((s) => s.color)
    expect(new Set(colors).size).toBe(4)
    expect(allModel.series.map((s) => s.id)).toEqual([
      "agy:claude-gpt-5h",
      "agy:claude-gpt-weekly",
      "agy:gemini-5h",
      "agy:gemini-weekly",
    ])
    expect(colors).toEqual([
      FIVE_HOUR_PALETTE[0],
      WEEKLY_PALETTE[0],
      FIVE_HOUR_PALETTE[1],
      WEEKLY_PALETTE[1],
    ])

    // Non-colliding axis ticks guarantee pixel separation across ticks and `now`.
    const ticks = buildNonCollidingAxisTicks(
      defaultModel.domainStartMs,
      defaultModel.domainEndMs,
      NOW,
      true,
      "24h",
      480,
      56
    )
    for (let i = 1; i < ticks.length; i += 1) {
      const xPrev =
        ((ticks[i - 1].ms - defaultModel.domainStartMs) /
          (defaultModel.domainEndMs - defaultModel.domainStartMs)) *
        480
      const xCur =
        ((ticks[i].ms - defaultModel.domainStartMs) /
          (defaultModel.domainEndMs - defaultModel.domainStartMs)) *
        480
      expect(xCur - xPrev).toBeGreaterThanOrEqual(44)
    }

    // Untouched Gemini 5h bucket (0% used, resets_at: null) produces 0 active cycles.
    expect(
      resolveSeriesFiveHourCycles([
        { ms: NOW - 2 * 3600_000, usedPercent: 0, resetsAt: null },
      ])
    ).toEqual([])
    expect(defaultModel.fiveHourCycles).toHaveLength(1)
    expect(defaultModel.fiveHourCycles[0].scopeLabel).toBe("Claude and GPT")

    const geminiOnly = buildQuotaTrendModel(history, "24h", NOW, "left", {
      scopeFilter: "Gemini",
    })
    expect(geminiOnly.series.map((s) => s.id)).toEqual([
      "agy:gemini-5h",
      "agy:gemini-weekly",
    ])
    expect(geminiOnly.fiveHourCycles).toHaveLength(0)
    // Gemini remaining is 72%..100%, so Y-domain zooms cleanly to [60, 80, 100].
    expect(geminiOnly.yDomain).toEqual({
      min: 60,
      max: 100,
      ticks: [60, 80, 100],
      isZoomed: true,
    })

    const usedZoomed = buildQuotaTrendModel(history, "24h", NOW, "used", {
      scopeFilter: "Claude and GPT",
    })
    // Claude and GPT used is 15%..20% at 2h elapsed (projected 50% at reset) -> [0, 30, 60].
    expect(usedZoomed.yDomain).toEqual({
      min: 0,
      max: 60,
      ticks: [0, 30, 60],
      isZoomed: true,
    })
  })

  it("keeps banked resets out of credits series, axis scaling and card visibility", () => {
    const history: UsageReportHistory = {
      report_id: "codex:1",
      source: "codex",
      provider_name: null,
      account_label: "b@example.com",
      points: [
        {
          at: iso(NOW - 2 * 3600_000),
          windows: [],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: null,
              remaining: 50,
              limit: null,
            },
          ],
          reset_credits: 2,
        },
        {
          at: iso(NOW - 3600_000),
          windows: [],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: null,
              remaining: 42.5,
              limit: null,
            },
          ],
          reset_credits: 1,
        },
      ],
    }

    expect(reportHasCredits(history)).toBe(true)
    const credits = buildCreditsTrendModel(history, "24h", NOW)
    expect(credits.series.map((s) => s.id)).toEqual(["credits"])
    expect(credits.series[0].points.map((p) => p.value)).toEqual([50, 42.5])

    const zoomedHistory: UsageReportHistory = {
      ...history,
      points: [
        {
          ...history.points[0],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: null,
              remaining: 148.4,
              limit: null,
            },
          ],
          reset_credits: 2,
        },
        {
          ...history.points[1],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: null,
              remaining: 136.2,
              limit: null,
            },
          ],
          reset_credits: 0,
        },
      ],
    }
    const zoomedCredits = buildCreditsTrendModel(zoomedHistory, "24h", NOW)
    expect(zoomedCredits.series.map((s) => s.id)).toEqual(["credits"])
    expect(zoomedCredits.yDomain).toEqual({
      min: 130,
      max: 150,
      ticks: [130, 140, 150],
      isZoomed: true,
    })

    const resetsOnly: UsageReportHistory = {
      ...history,
      points: history.points.map((pt) => ({ ...pt, balances: [] })),
    }
    expect(reportHasCredits(resetsOnly)).toBe(false)
    expect(buildCreditsTrendModel(resetsOnly, "24h", NOW).series).toEqual([])

    const zeroHistory: UsageReportHistory = {
      ...history,
      points: [
        {
          ...history.points[0],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: 0,
              remaining: 0,
              limit: null,
            },
          ],
          reset_credits: 0,
        },
      ],
    }
    expect(reportHasCredits(zeroHistory)).toBe(false)
  })

  it("separates remaining and used observations for the same balance id into distinct series", () => {
    const history: UsageReportHistory = {
      report_id: "claude:1",
      source: "claude",
      provider_name: null,
      account_label: "a@example.com",
      points: [
        {
          at: iso(NOW - 2 * 3600_000),
          windows: [],
          balances: [
            {
              id: "extra_usage",
              label: "Extra usage",
              unit: { kind: "currency", code: "USD" },
              used: 20,
              remaining: 80,
              limit: 100,
            },
          ],
          reset_credits: null,
        },
        {
          at: iso(NOW - 3600_000),
          windows: [],
          balances: [
            {
              id: "extra_usage",
              label: "Extra usage",
              unit: { kind: "currency", code: "USD" },
              used: 25,
              remaining: null,
              limit: null,
            },
          ],
          reset_credits: null,
        },
      ],
    }

    const credits = buildCreditsTrendModel(history, "24h", NOW)
    expect(credits.series).toHaveLength(2)
    expect(credits.series.map((s) => s.key)).toEqual([
      "extra_usage:remaining:USD",
      "extra_usage:used:USD",
    ])
    expect(credits.series[0].mode).toBe("remaining")
    expect(credits.series[0].points.map((p) => p.value)).toEqual([80])
    expect(credits.series[1].mode).toBe("used")
    expect(credits.series[1].points.map((p) => p.value)).toEqual([25])
  })
})
