import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import type { UsageLimitsHistorySnapshot, UsageReport } from "@/lib/types"
import { UsageLimitsTrendsSection } from "./usage-limits-trends"

const h = vi.hoisted(() => ({
  history: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  usageLimitsHistory: h.history,
}))

vi.mock("@/hooks/use-element-width", () => ({
  useElementWidth: () => [{ current: null }, 520] as const,
}))

const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()

const claudeReport: UsageReport = {
  id: "claude:1",
  source: "claude",
  provider_name: null,
  account_label: "alice@example.com",
  plan_label: "Max 5x",
  agents: ["claude_code"],
  state: { kind: "not_fetched" },
  checked_at: null,
  succeeded_at: iso(NOW),
  live_at: null,
  refresh: "auto",
  retry_at: null,
  next_read_at: null,
  fetching: false,
  rejections: [],
}

const codexReport: UsageReport = {
  ...claudeReport,
  id: "codex:1",
  source: "codex",
  account_label: "bob@example.com",
  plan_label: "Plus",
  agents: ["codex"],
}

const historyFixture: UsageLimitsHistorySnapshot = {
  reports: [
    {
      report_id: "claude:1",
      source: "claude",
      provider_name: null,
      account_label: "alice@example.com",
      points: [
        {
          at: iso(NOW - 7 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 60,
              resets_at: iso(NOW - 3 * 3600_000),
              duration_mins: 300,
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
              used_percent: 25,
              resets_at: iso(NOW + 2 * 3600_000),
              duration_mins: 300,
            },
          ],
          balances: [],
          reset_credits: null,
        },
      ],
    },
    {
      report_id: "codex:1",
      source: "codex",
      provider_name: null,
      account_label: "bob@example.com",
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
              remaining: 42.5,
              limit: null,
            },
          ],
          reset_credits: 1,
        },
      ],
    },
  ],
}

describe("UsageLimitsTrendsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.history.mockResolvedValue(historyFixture)
  })

  it("highlights the 5h window segment separately and offers quick switch to credits accounts", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport, codexReport]}
          readout="used"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId("five-hour-range-band")).toBeInTheDocument()
    )
    const quotaCard = screen.getByTestId("usage-quota-trend-card")
    const quotaSvg = within(quotaCard).getByRole("img")
    expect(
      quotaSvg.querySelector('[data-five-hour-segment="outside"]')
    ).not.toBeNull()
    expect(
      quotaSvg.querySelector('[data-five-hour-segment="inside"]')
    ).not.toBeNull()
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(0)

    fireEvent.mouseMove(quotaSvg, { clientX: 480 })
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(1)
    fireEvent.mouseLeave(quotaSvg)
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(0)

    const switchBtn = screen.getByRole("button", { name: /Codex/i })
    await user.click(switchBtn)
    const creditsCard = screen.getByTestId("usage-credits-trend-card")
    const creditsSvg = await within(creditsCard).findByRole("img")
    // Single-sample series retain a lone fallback dot so 1-point history stays visible.
    expect(creditsSvg.querySelectorAll("circle")).toHaveLength(2)
  })

  it("omits static dots on multi-point credits series and only renders an active dot on hover", async () => {
    h.history.mockResolvedValueOnce({
      reports: [
        {
          report_id: "codex:1",
          source: "codex",
          provider_name: null,
          account_label: "bob@example.com",
          points: [
            {
              at: iso(NOW - 4 * 3600_000),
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
              reset_credits: null,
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
              reset_credits: null,
            },
          ],
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[codexReport]}
          readout="used"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    const creditsCard = await screen.findByTestId("usage-credits-trend-card")
    const creditsSvg = await within(creditsCard).findByRole("img")
    expect(creditsSvg.querySelectorAll("path")).toHaveLength(1)
    expect(creditsSvg.querySelectorAll("circle")).toHaveLength(0)

    fireEvent.mouseMove(creditsSvg, { clientX: 480 })
    expect(creditsSvg.querySelectorAll("circle")).toHaveLength(1)
    fireEvent.mouseLeave(creditsSvg)
    expect(creditsSvg.querySelectorAll("circle")).toHaveLength(0)
  })

  it("refetches and drops stale cached history when a non-latest report loses its account identity", async () => {
    const olderCodexReport: UsageReport = {
      ...codexReport,
      succeeded_at: iso(NOW - 3600_000),
    }
    let resolveRefetch: ((v: UsageLimitsHistorySnapshot) => void) | undefined
    const refetchPromise = new Promise<UsageLimitsHistorySnapshot>(
      (resolve) => {
        resolveRefetch = resolve
      }
    )
    h.history
      .mockResolvedValueOnce(historyFixture)
      .mockReturnValueOnce(refetchPromise)

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport, olderCodexReport]}
          readout="used"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Codex/i })).toBeInTheDocument()
    )
    expect(h.history).toHaveBeenCalledTimes(1)

    const clearedCodexReport: UsageReport = {
      ...olderCodexReport,
      account_label: null,
      plan_label: null,
      succeeded_at: null,
      live_at: null,
      state: {
        kind: "unavailable",
        problem: { kind: "failed", message: "auth failed" },
        last: null,
      },
    }
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport, clearedCodexReport]}
          readout="used"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(h.history).toHaveBeenCalledTimes(2))
    expect(
      screen.queryByRole("button", { name: /Codex/i })
    ).not.toBeInTheDocument()

    resolveRefetch?.({ reports: [historyFixture.reports[0]] })
    await waitFor(() =>
      expect(screen.getByTestId("five-hour-range-band")).toBeInTheDocument()
    )
    expect(
      screen.queryByRole("button", { name: /Codex/i })
    ).not.toBeInTheDocument()
  })
})
