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
  useElementWidth: () => [{ current: null }, 480] as const,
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

const antigravityReport: UsageReport = {
  ...claudeReport,
  id: "antigravity:1",
  source: "antigravity",
  account_label: "dev@example.com",
  plan_label: "Pro",
  agents: ["antigravity"],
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
          at: iso(NOW - 14 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 55,
              resets_at: iso(NOW - 11 * 3600_000),
              duration_mins: 300,
            },
          ],
          balances: [],
          reset_credits: null,
        },
        {
          at: iso(NOW - 7 * 3600_000),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              used_percent: 0,
              resets_at: null,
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

  it("renders per-activated 5h bands, usage plan & forecast lines without static curve dots, and switches to credits", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport, codexReport]}
          readout="left"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() =>
      expect(screen.getAllByTestId("five-hour-range-band")).toHaveLength(2)
    )
    const quotaCard = screen.getByTestId("usage-quota-trend-card")
    const quotaSvg = within(quotaCard).getByRole("img")
    expect(
      quotaSvg.querySelector('[data-five-hour-segment="outside"]')
    ).not.toBeNull()
    expect(
      quotaSvg.querySelector('[data-five-hour-segment="inside"]')
    ).not.toBeNull()
    expect(within(quotaCard).getByTestId("quota-plan-line")).toBeInTheDocument()
    expect(
      within(quotaCard).getByTestId("quota-forecast-line")
    ).toBeInTheDocument()
    expect(
      within(quotaCard).getByTestId("quota-guide-summary")
    ).toBeInTheDocument()

    // Only the forecast endpoint marker circle is present at rest (no static dots on the curve).
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(1)

    fireEvent.mouseMove(quotaSvg, { clientX: 410 })
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(2)
    fireEvent.mouseLeave(quotaSvg)
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(1)

    // Toggling off usage plan and forecast removes both overlays cleanly.
    await user.click(
      within(quotaCard).getByRole("button", { name: /Usage plan/i })
    )
    await user.click(
      within(quotaCard).getByRole("button", { name: /Forecast/i })
    )
    expect(quotaSvg.querySelectorAll("circle")).toHaveLength(0)

    const switchTab = screen.getByRole("tab", { name: /Codex/i })
    await user.click(switchTab)
    const creditsCard = screen.getByTestId("usage-credits-trend-card")
    const creditsSvg = await within(creditsCard).findByRole("img")
    expect(creditsSvg.querySelectorAll("circle")).toHaveLength(1)
    expect(within(creditsCard).getByText(/Credits · Left/i)).toBeInTheDocument()
    expect(within(creditsCard).queryByText(/reset/i)).not.toBeInTheDocument()
  })

  it("renders side-by-side compact cards per scope for Antigravity with independent adaptive Y-axes", async () => {
    h.history.mockResolvedValueOnce({
      reports: [
        {
          report_id: "antigravity:1",
          source: "antigravity",
          provider_name: null,
          account_label: "dev@example.com",
          points: [
            {
              at: iso(NOW - 3 * 3600_000),
              windows: [
                {
                  id: "agy:claude-gpt-5h",
                  kind: "session",
                  used_percent: 12,
                  resets_at: iso(NOW + 2 * 3600_000),
                  duration_mins: 300,
                },
                {
                  id: "agy:claude-gpt-weekly",
                  kind: "weekly",
                  used_percent: 18,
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
                  used_percent: 29,
                  resets_at: iso(NOW + 4 * 24 * 3600_000),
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
                  id: "agy:claude-gpt-5h",
                  kind: "session",
                  used_percent: 24,
                  resets_at: iso(NOW + 2 * 3600_000),
                  duration_mins: 300,
                },
                {
                  id: "agy:claude-gpt-weekly",
                  kind: "weekly",
                  used_percent: 20,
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
                  used_percent: 29,
                  resets_at: iso(NOW + 4 * 24 * 3600_000),
                  duration_mins: 10080,
                },
              ],
              balances: [],
              reset_credits: null,
            },
          ],
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[antigravityReport]}
          readout="left"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() =>
      expect(screen.getAllByTestId("usage-quota-trend-card")).toHaveLength(2)
    )
    const quotaCards = screen.getAllByTestId("usage-quota-trend-card")
    expect(quotaCards[0]).toHaveTextContent("Quota trend · Claude and GPT")
    expect(quotaCards[1]).toHaveTextContent("Quota trend · Gemini")
    expect(
      within(quotaCards[0]).getAllByTestId("five-hour-range-band")
    ).toHaveLength(1)
    expect(
      within(quotaCards[1]).queryAllByTestId("five-hour-range-band")
    ).toHaveLength(0)
    // Zoomed Y-axis ticks on Gemini: weekly plan stays above 57% -> [50%, 75%, 100%], never 0%.
    expect(within(quotaCards[1]).getByText("50%")).toBeInTheDocument()
    expect(within(quotaCards[1]).getByText("75%")).toBeInTheDocument()
    expect(within(quotaCards[1]).queryByText("0%")).toBeNull()
    // Active 5h plan on Claude & GPT keeps 0% visible so plan lands cleanly at reset without early clipping.
    expect(within(quotaCards[0]).getByText("0%")).toBeInTheDocument()
    expect(within(quotaCards[0]).getByText("50%")).toBeInTheDocument()
  })

  it("renders discrete bucketed bars with reset dividers and 5h peak caps on 7d range", async () => {
    const user = userEvent.setup()
    const day = 24 * 3600_000
    h.history.mockResolvedValue({
      reports: [
        {
          report_id: "claude:1",
          source: "claude",
          provider_name: null,
          account_label: "alice@example.com",
          points: [
            {
              at: iso(NOW - 5 * day),
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  used_percent: 45,
                  resets_at: iso(NOW - 5 * day + 2 * 3600_000),
                  duration_mins: 300,
                },
                {
                  id: "weekly",
                  kind: "weekly",
                  used_percent: 62,
                  resets_at: iso(NOW - 3 * day),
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
                  used_percent: 38,
                  resets_at: iso(NOW - 2 * day + 2 * 3600_000),
                  duration_mins: 300,
                },
                {
                  id: "weekly",
                  kind: "weekly",
                  used_percent: 14,
                  resets_at: iso(NOW + 4 * day),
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
                  used_percent: 25,
                  resets_at: iso(NOW + 2 * 3600_000),
                  duration_mins: 300,
                },
                {
                  id: "weekly",
                  kind: "weekly",
                  used_percent: 36,
                  resets_at: iso(NOW + 4 * day),
                  duration_mins: 10080,
                },
              ],
              balances: [],
              reset_credits: null,
            },
          ],
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport]}
          readout="left"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    const range7d = await screen.findByRole("button", { name: "7d" })
    await user.click(range7d)

    const quotaCard = await screen.findByTestId("usage-quota-trend-card")
    await waitFor(() =>
      expect(
        within(quotaCard).getAllByTestId("quota-bar-column").length
      ).toBeGreaterThan(3)
    )
    expect(
      within(quotaCard).getAllByTestId("quota-bar-reset-marker")
    ).toHaveLength(1)
    expect(
      within(quotaCard).getAllByTestId("quota-bar-five-hour-cap").length
    ).toBeGreaterThanOrEqual(2)

    // Clicking "5h low" switches main bar columns to 5h peaks and hides weekly reset dividers.
    await user.click(within(quotaCard).getByRole("button", { name: /5h low/i }))
    expect(
      within(quotaCard).queryAllByTestId("quota-bar-reset-marker")
    ).toHaveLength(0)
    expect(
      within(quotaCard).queryAllByTestId("quota-bar-five-hour-cap")
    ).toHaveLength(0)
  })

  it("renders fallback markers for each single-point cycle episode across a reset", async () => {
    h.history.mockResolvedValueOnce({
      reports: [
        {
          report_id: "claude:1",
          source: "claude",
          provider_name: null,
          account_label: "alice@example.com",
          points: [
            {
              at: iso(NOW - 10 * 3600_000),
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  used_percent: 82,
                  resets_at: iso(NOW - 6 * 3600_000),
                  duration_mins: 10080,
                },
              ],
              balances: [],
              reset_credits: null,
            },
            {
              at: iso(NOW - 2 * 3600_000),
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  used_percent: 12,
                  resets_at: iso(NOW + 6 * 24 * 3600_000),
                  duration_mins: 10080,
                },
              ],
              balances: [],
              reset_credits: null,
            },
          ],
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UsageLimitsTrendsSection
          reports={[claudeReport]}
          readout="left"
          now={NOW}
        />
      </NextIntlClientProvider>
    )

    const quotaCard = await screen.findByTestId("usage-quota-trend-card")
    const quotaSvg = within(quotaCard).getByRole("img")
    // Both single-point weekly episodes (pre-reset and post-reset) render fallback dots.
    expect(quotaSvg.querySelectorAll("circle").length).toBeGreaterThanOrEqual(2)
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
    const user = userEvent.setup()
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
      expect(screen.getByRole("tab", { name: /Codex/i })).toBeInTheDocument()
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
    await user.click(screen.getByRole("tab", { name: /Codex/i }))
    expect(
      screen.queryByTestId("usage-credits-trend-card")
    ).not.toBeInTheDocument()

    resolveRefetch?.({ reports: [historyFixture.reports[0]] })
    await waitFor(() =>
      expect(
        screen.queryByTestId("usage-credits-trend-card")
      ).not.toBeInTheDocument()
    )
  })
})
