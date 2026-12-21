import { describe, expect, it } from "vitest"

import type { UsageReportHistory } from "@/lib/types"
import {
  buildCreditsTrendModel,
  buildQuotaTrendModel,
  FIVE_HOUR_COLOR,
  FIVE_HOUR_MS,
  isFiveHourWindow,
  reportHasCredits,
  resolveFiveHourSpan,
  WEEKLY_COLOR,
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

  it("splits five-hour series segments precisely at the 5h window start boundary", () => {
    const resetsAt = NOW + 2 * 3600_000
    const spanStart = resetsAt - FIVE_HOUR_MS // NOW - 3h
    const history: UsageReportHistory = {
      report_id: "claude:1",
      source: "claude",
      provider_name: null,
      account_label: "a@example.com",
      points: [
        {
          at: iso(NOW - 6 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 80,
              resets_at: iso(resetsAt - FIVE_HOUR_MS),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 40,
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
              resets_at: iso(resetsAt),
              duration_mins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              used_percent: 45,
              resets_at: iso(NOW + 5 * 24 * 3600_000),
              duration_mins: 10080,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    }

    const span = resolveFiveHourSpan(history.points, NOW)
    expect(span).toEqual({ startMs: spanStart, endMs: resetsAt })

    const model = buildQuotaTrendModel(history, "24h", NOW, "used")
    expect(model.hasFiveHour).toBe(true)
    const five = model.series.find((s) => s.id === "five_hour")!
    const weekly = model.series.find((s) => s.id === "weekly")!
    expect(five.color).toBe(FIVE_HOUR_COLOR)
    expect(weekly.color).toBe(WEEKLY_COLOR)
    expect(five.segments).toHaveLength(2)
    expect(five.segments[0].inFiveHour).toBe(false)
    expect(five.segments[0].x2Ms).toBe(spanStart)
    expect(five.segments[1].inFiveHour).toBe(true)
    expect(five.segments[1].x1Ms).toBe(spanStart)

    const leftModel = buildQuotaTrendModel(history, "24h", NOW, "left")
    expect(leftModel.series[0].points[1].value).toBe(70)
  })

  it("builds credits series from balances and reset_credits", () => {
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
    expect(credits.series.map((s) => s.id)).toEqual([
      "credits",
      "reset_credits",
    ])
    expect(credits.series[0].points.map((p) => p.value)).toEqual([50, 42.5])
    expect(credits.series[1].points.map((p) => p.value)).toEqual([2, 1])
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
