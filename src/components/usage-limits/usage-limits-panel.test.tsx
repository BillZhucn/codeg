import {
  act,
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
import type {
  ExtensionContributions,
  MountDeclarations,
} from "@/lib/extensions/types.gen"
import type { UsageLimitsSnapshot, UsageReport } from "@/lib/types"
import {
  LIMITS_READOUT_KEY,
  useUsageViewPrefs,
} from "@/lib/usage-limits/view-prefs"
import {
  resetExtensionsStore,
  useExtensionsStore,
} from "@/stores/extensions-store"
import {
  useAgyResetStore,
  useCodexResetStore,
} from "@/stores/public-reset-store"
import { useUsageLimitsStore } from "@/stores/usage-limits-store"
import { ComposerUsageLimits } from "./composer-usage-limits"
import { UsageReportIcon } from "./usage-limit-card"
import { UsageLimitsPanel } from "./usage-limits-panel"

const h = vi.hoisted(() => ({
  snapshot: vi.fn(),
  history: vi.fn(),
  refresh: vi.fn(),
  save: vi.fn(),
  codexReset: vi.fn(),
  agyReset: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { info: h.info, error: h.error } }))

vi.mock("@/lib/api", () => ({
  usageLimitsSnapshot: h.snapshot,
  usageLimitsHistory: h.history,
  usageLimitsRefresh: h.refresh,
  usageLimitsSaveSettings: h.save,
  usageLimitsCodexResetStatus: h.codexReset,
  usageLimitsAgyResetStatus: h.agyReset,
  listModelProviders: vi.fn().mockResolvedValue([]),
  modelFingerprintBankStatus: vi.fn().mockResolvedValue({
    ready: false,
    builtAt: null,
    detectorSha256: null,
    modelCount: 0,
    models: [],
    sourceUrl: null,
    checkedAt: null,
    error: null,
  }),
  modelFingerprintGenerateChallenges: vi.fn().mockResolvedValue([]),
  modelFingerprintDetect: vi.fn(),
  modelFingerprintCancel: vi.fn(),
  modelFingerprintAnalyze: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
}))
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({
    agents: [
      { agent_type: "codex", name: "Codex", enabled: true, available: true },
      { agent_type: "qoder", name: "Qoder", enabled: true, available: true },
      { agent_type: "kiro", name: "Kiro", enabled: true, available: false },
    ],
    fresh: true,
    refresh: vi.fn(),
  }),
}))

const resetsAt = new Date(Date.now() + (90 + 1) * 60_000).toISOString()

const snapshot: UsageLimitsSnapshot = {
  generation: "g",
  revision: 1,
  settings: {
    enabled: true,
    interval_mins: 10,
    disabled_agents: [],
    status_bar: true,
    codex_reset_tracker: true,
    agy_reset_tracker: true,
  },
  reports: [
    {
      id: "codex:1",
      source: "codex",
      provider_name: null,
      account_label: "alice@example.com",
      plan_label: "Plus",
      agents: ["codex"],
      state: {
        kind: "available",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            scope_label: null,
            used_percent: 92,
            resets_at: resetsAt,
            duration_mins: 300,
            model_scope: [],
          },
        ],
        balances: [],
        reset_credits: 1,
      },
      checked_at: new Date().toISOString(),
      succeeded_at: new Date().toISOString(),
      live_at: null,
      refresh: "auto",
      retry_at: null,
      next_read_at: null,
      fetching: false,
      rejections: [],
    },
  ],
  agents: [
    { agent_type: "codex", status: { kind: "report", report_id: "codex:1" } },
    {
      agent_type: "qoder",
      status: { kind: "not_applicable", reason: { kind: "no_source" } },
    },
    {
      agent_type: "kiro",
      status: { kind: "not_applicable", reason: { kind: "no_source" } },
    },
  ],
}

function withIntl(children: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      {children}
    </NextIntlClientProvider>
  )
}

describe("UsageLimitsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.agyReset.mockResolvedValue(null)
    localStorage.clear()
    resetExtensionsStore()
    useUsageLimitsStore.setState({ snapshot: null })
    useCodexResetStore.setState({ status: null, lang: null, loading: false })
    useAgyResetStore.setState({ status: null, lang: null, loading: false })
    useUsageViewPrefs.setState({ readout: "used" })
    h.snapshot.mockResolvedValue(snapshot)
    h.history.mockResolvedValue({ reports: [] })
    h.refresh.mockResolvedValue(snapshot)
    h.codexReset.mockResolvedValue({
      state: {
        kind: "available",
        latest_global: null,
        latest_banked: null,
        next_scheduled: null,
      },
      fetched_at: new Date().toISOString(),
      next_read_at: null,
      retry_at: null,
    })
  })

  it("draws a card per account and the agents without limits", async () => {
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    expect(
      within(card).getByRole("heading", { name: "Codex" })
    ).toBeInTheDocument()
    expect(within(card).getByText("Plus")).toBeInTheDocument()
    expect(within(card).getByText("92% used")).toBeInTheDocument()
    expect(within(card).getByText(/a•••@example.com/)).toBeInTheDocument()
    const resets = within(card).getByText("Banked resets")
    expect(within(resets.parentElement!).getByText("1")).toBeInTheDocument()
    // The page asks for whatever is due as soon as it opens.
    expect(h.refresh).toHaveBeenCalledWith()
    // Only agents this window lists: Kiro is not installed.
    const without = screen.getByTestId("usage-limits-not-applicable")
    expect(within(without).getAllByText("Qoder").length).toBeGreaterThan(0)
    expect(within(without).queryAllByText("Kiro")).toHaveLength(0)
  })

  it.each([2, 0, null])(
    "shows reported banked resets (%s) separately from the credits balance",
    async (count) => {
      const withCredits: UsageLimitsSnapshot = {
        ...snapshot,
        reports: [
          {
            ...snapshot.reports[0],
            state: {
              kind: "available",
              windows: [],
              balances: [
                {
                  id: "credits",
                  label: "Credits",
                  unit: { kind: "credits" },
                  used: null,
                  remaining: 42.5,
                  limit: null,
                  topped_up: null,
                  granted: null,
                },
              ],
              reset_credits: count,
            },
          },
        ],
      }
      h.snapshot.mockResolvedValue(withCredits)
      h.refresh.mockResolvedValue(withCredits)
      render(withIntl(<UsageLimitsPanel />))
      const card = within(await screen.findByTestId("usage-limit-card"))
      const credits = card.getByText("Credits").parentElement!
      expect(within(credits).getByText("42.5")).toBeInTheDocument()
      expect(within(credits).queryByText("Banked resets")).toBeNull()
      if (count === null) {
        expect(card.queryByText("Banked resets")).toBeNull()
      } else {
        const resets = card.getByText("Banked resets").parentElement!
        expect(within(resets).getByText(String(count))).toBeInTheDocument()
      }
    }
  )

  it("reads as left when asked and remembers it", async () => {
    const user = userEvent.setup()
    render(withIntl(<UsageLimitsPanel />))
    await screen.findByTestId("usage-limit-card")
    await user.click(screen.getByRole("button", { name: "Left" }))
    expect(screen.getByText("8% left")).toBeInTheDocument()
    expect(localStorage.getItem(LIMITS_READOUT_KEY)).toBe("left")
  })

  it("refreshes one card by hand", async () => {
    const user = userEvent.setup()
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    await user.click(within(card).getByRole("button", { name: "Refresh" }))
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({ ids: ["codex:1"], manual: true })
    )
  })

  it("says when a refresh was skipped as too soon, and for how long", async () => {
    const user = userEvent.setup()
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    // The backend read nothing: the last read was moments ago.
    const skipped = {
      ...snapshot,
      revision: 2,
      reports: [
        {
          ...snapshot.reports[0],
          next_read_at: new Date(Date.now() + 39_500).toISOString(),
        },
      ],
    }
    h.refresh.mockResolvedValue(skipped)
    await user.click(within(card).getByRole("button", { name: "Refresh" }))
    await waitFor(() =>
      expect(h.info).toHaveBeenCalledWith(
        "Checked a moment ago. Refresh again in 40 s."
      )
    )
  })

  it("says nothing when the refresh started a read", async () => {
    const user = userEvent.setup()
    render(withIntl(<UsageLimitsPanel />))
    await screen.findByTestId("usage-limit-card")
    const started = {
      ...snapshot,
      revision: 2,
      reports: [
        {
          ...snapshot.reports[0],
          fetching: true,
          next_read_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    }
    h.refresh.mockResolvedValue(started)
    await user.click(screen.getByRole("button", { name: "Refresh all" }))
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({ ids: undefined, manual: true })
    )
    await waitFor(() =>
      expect(useUsageLimitsStore.getState().snapshot?.revision).toBe(2)
    )
    expect(h.info).not.toHaveBeenCalled()
  })

  it("shows window pacing marker, burn rate, remaining budget and early exhaustion warning", async () => {
    const weeklyResetsAt = new Date(
      Date.now() + 3.5 * 24 * 60 * 60_000
    ).toISOString()
    const pacedSnapshot: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          state: {
            kind: "available",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                scope_label: null,
                used_percent: 80,
                resets_at: weeklyResetsAt,
                duration_mins: 10_080,
                model_scope: [],
              },
            ],
            balances: [],
            reset_credits: null,
          },
        },
      ],
    }
    h.snapshot.mockResolvedValue(pacedSnapshot)
    h.refresh.mockResolvedValue(pacedSnapshot)
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    expect(
      within(card).getByTestId("usage-window-pace-marker")
    ).toBeInTheDocument()
    const pacing = within(card).getByTestId("usage-window-pacing")
    expect(within(pacing).getByText("Burning fast")).toBeInTheDocument()
    expect(within(pacing).getByText(/Pace .*\/day/)).toBeInTheDocument()
    expect(within(pacing).getByText(/Avail .*\/day/)).toBeInTheDocument()
    expect(
      within(pacing).getByText(/Est\. runs out .* early/)
    ).toBeInTheDocument()
  })

  it("renders the Codex public reset tracker section and inline pending callout", async () => {
    const user = userEvent.setup()
    const pendingAt = new Date(Date.now() + 8 * 60 * 60_000).toISOString()
    const weeklyResetsAt = new Date(
      Date.now() + 4 * 24 * 60 * 60_000
    ).toISOString()
    const withWeekly: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          state: {
            kind: "available",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                scope_label: null,
                used_percent: 45,
                resets_at: weeklyResetsAt,
                duration_mins: 10_080,
                model_scope: [],
              },
            ],
            balances: [],
            reset_credits: 1,
          },
        },
      ],
    }
    const fetchedAt = new Date().toISOString()
    const nextReadAt = new Date(Date.now() + 45_000).toISOString()
    const resetStatus = {
      state: {
        kind: "available" as const,
        next_scheduled: {
          id: "sched-1",
          kind: "reset_scheduled",
          reset_type: "global",
          announced_at: fetchedAt,
          effective_at: pendingAt,
          schedule_start_at: new Date(
            Date.now() + 7 * 60 * 60_000
          ).toISOString(),
          schedule_end_at: pendingAt,
          completed_at: null,
          text: "Reset landing soon.",
          translated_text: null,
          author_name: "Tibo",
          author_handle: "thsottiaux",
          source_url: "https://x.com/thsottiaux/status/1",
          detail_url: "https://didcodexreset.com/history/1",
          schedule_state: "pending",
          schedule_constraint: "deadline",
          schedule_timezone: "PST",
        },
        latest_global: {
          id: "glob-1",
          kind: "reset_completed",
          reset_type: "global",
          announced_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
          effective_at: null,
          completed_at: null,
          text: "Reset landed.",
          translated_text: null,
          author_name: "Tibo",
          author_handle: "thsottiaux",
          source_url: null,
          detail_url: "https://didcodexreset.com/history/2",
          schedule_state: null,
          schedule_constraint: null,
          schedule_timezone: null,
        },
        latest_banked: {
          id: "bank-1",
          kind: "reset_completed",
          reset_type: "banked",
          announced_at: new Date(
            Date.now() - 5 * 24 * 60 * 60_000
          ).toISOString(),
          effective_at: null,
          completed_at: null,
          text: "Banked reset is online.",
          translated_text: null,
          author_name: "Tibo",
          author_handle: "thsottiaux",
          source_url: null,
          detail_url: null,
          schedule_state: null,
          schedule_constraint: null,
          schedule_timezone: null,
        },
      },
      fetched_at: fetchedAt,
      next_read_at: nextReadAt,
      retry_at: null,
    }
    h.snapshot.mockResolvedValue(withWeekly)
    h.refresh.mockResolvedValue(withWeekly)
    h.codexReset.mockResolvedValue(resetStatus)

    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    const callout = await within(card).findByTestId(
      "codex-card-scheduled-reset"
    )
    expect(within(callout).getByText("Before weekly reset")).toBeInTheDocument()
    expect(callout).toHaveTextContent("in 7 h 0 min – in 8 h 0 min")
    expect(within(callout).getByText("Reset landing soon.")).toBeInTheDocument()

    const tracker = await screen.findByTestId("codex-reset-tracker")
    expect(tracker).toHaveTextContent("in 7 h 0 min – in 8 h 0 min")
    expect(within(tracker).getByText(/^Expected /).textContent).toEqual(
      within(callout).getByText(/^Expected /).textContent
    )
    expect(within(tracker).getByText("Reset landed.")).toBeInTheDocument()
    expect(
      within(tracker).getByText("Banked reset is online.")
    ).toBeInTheDocument()
    expect(
      within(tracker).getByRole("link", { name: /didcodexreset\.com/i })
    ).toHaveAttribute("href", "https://didcodexreset.com/")

    // Manual refresh returning the identical cached snapshot triggers cooldown toast.
    await user.click(
      within(tracker).getByRole("button", {
        name: "Refresh public reset tracker",
      })
    )
    await waitFor(() =>
      expect(h.codexReset).toHaveBeenCalledWith({ lang: "en", manual: true })
    )
    await waitFor(() =>
      expect(h.info).toHaveBeenCalledWith(
        expect.stringMatching(/Checked a moment ago\. Refresh again in \d+ s\./)
      )
    )
  })

  it("shows Gemini announcements separately and allows disabling only the AGY tracker", async () => {
    const user = userEvent.setup()
    const both: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        ...snapshot.reports,
        {
          ...snapshot.reports[0],
          id: "antigravity:1",
          source: "antigravity",
          agents: ["antigravity"],
          state: { kind: "not_fetched" },
        },
      ],
    }
    h.snapshot.mockResolvedValue(both)
    h.refresh.mockResolvedValue(both)
    h.save.mockImplementation(async (settings) => ({
      ...both,
      revision: both.revision + 1,
      settings,
    }))
    const iso = new Date(Date.now() - 60 * 60_000).toISOString()
    h.agyReset.mockResolvedValue({
      state: {
        kind: "available",
        latest_global: {
          id: "agy-1",
          kind: "reset_completed",
          reset_type: "global",
          model_scope: "gemini",
          announced_at: iso,
          completed_at: null,
          effective_at: null,
          text: "Original",
          translated_text: "Gemini quota refreshed.",
          detail_url: "https://agyreset.com/history/1",
        },
        latest_banked: null,
        next_scheduled: null,
      },
      fetched_at: iso,
      next_read_at: null,
      retry_at: null,
    })
    render(withIntl(<UsageLimitsPanel />))
    const callout = await screen.findByTestId(
      "antigravity-card-completed-reset"
    )
    expect(callout).toHaveTextContent("Gemini quota refreshed.")
    expect(
      within(callout).getByRole("link", { name: "Details" })
    ).toHaveAttribute("href", "https://agyreset.com/history/1")
    const tracker = within(screen.getByTestId("antigravity-reset-tracker"))
    expect(tracker.getByText("Gemini")).toBeInTheDocument()
    expect(
      tracker.getByText(en.UsageLimits.agyReset.recent)
    ).toBeInTheDocument()
    expect(tracker.queryByText("Latest banked reset")).toBeNull()
    expect(tracker.getByRole("link", { name: "agyreset.com" })).toHaveAttribute(
      "href",
      "https://agyreset.com/"
    )
    expect(screen.getByTestId("codex-reset-tracker")).not.toHaveTextContent(
      "Gemini quota refreshed."
    )
    await user.click(
      tracker.getByRole("button", { name: /Refresh public reset/ })
    )
    expect(h.agyReset).toHaveBeenCalledWith({ lang: "en", manual: true })
    expect(h.codexReset).not.toHaveBeenCalledWith({ lang: "en", manual: true })
    await user.click(screen.getByRole("button", { name: "Limit settings" }))
    await user.click(
      await screen.findByRole("switch", {
        name: en.UsageLimits.agyResetTrackerTitle,
      })
    )
    expect(h.save).toHaveBeenCalledWith({
      ...both.settings,
      agy_reset_tracker: false,
    })
    await waitFor(() =>
      expect(screen.queryByTestId("antigravity-reset-tracker")).toBeNull()
    )
    expect(screen.queryByTestId("antigravity-card-completed-reset")).toBeNull()
    expect(screen.getByTestId("codex-reset-tracker")).toBeInTheDocument()
  })

  it("saves independent Codex wake switches, daily time and after-reset mode", async () => {
    const user = userEvent.setup()
    const state = snapshot.reports[0].state
    if (state.kind !== "available") throw new Error("Expected limits")
    const both: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          codex_wake_status: "ready",
          state: {
            ...state,
            windows: [
              ...state.windows,
              {
                ...state.windows[0],
                id: "weekly",
                kind: "weekly",
                duration_mins: 10080,
              },
            ],
          },
        },
      ],
    }
    h.snapshot.mockResolvedValue(both)
    h.refresh.mockResolvedValue(both)
    h.save.mockImplementation(async (settings) => ({
      ...both,
      revision: both.revision + 1,
      settings,
    }))
    render(withIntl(<UsageLimitsPanel />))
    await user.click(
      await screen.findByRole("button", { name: "Limit settings" })
    )
    const t = en.UsageLimits.wake
    const dialog = within(await screen.findByRole("dialog"))
    expect(dialog.getByText(t.hint)).toBeInTheDocument()
    expect(dialog.getByText(/a•••@example.com/)).toBeInTheDocument()
    expect(dialog.queryByText(/alice@example.com/)).toBeNull()
    const five = dialog.getByRole("switch", { name: t.fiveHour })
    const weekly = dialog.getByRole("switch", { name: t.weekly })
    expect(five).not.toBeChecked()
    expect(weekly).not.toBeChecked()
    expect(dialog.queryByRole("radio")).toBeNull()

    await user.click(five)
    const daily = dialog.getByLabelText(t.daily, { selector: "input" })
    expect(daily).toHaveValue("07:00")
    fireEvent.change(daily, { target: { value: "06:35" } })
    await user.click(weekly)
    const rule = {
      report_id: "codex:1",
      five_hour: true,
      weekly: true,
      daily_at: "06:35",
    }
    await waitFor(() =>
      expect(h.save).toHaveBeenLastCalledWith({
        ...snapshot.settings,
        codex_wake: [rule],
      })
    )
    await user.click(dialog.getByRole("radio", { name: t.afterReset }))
    expect(dialog.queryByLabelText(t.daily, { selector: "input" })).toBeNull()
    expect(h.save).toHaveBeenLastCalledWith({
      ...snapshot.settings,
      codex_wake: [{ ...rule, daily_at: null }],
    })
    await user.click(five)
    expect(h.save).toHaveBeenLastCalledWith({
      ...snapshot.settings,
      codex_wake: [{ ...rule, five_hour: false, daily_at: null }],
    })
    await user.click(weekly)
    expect(h.save).toHaveBeenLastCalledWith({
      ...snapshot.settings,
      codex_wake: [],
    })
  })

  it("explains a blocked proxy without showing account or network secrets", async () => {
    const user = userEvent.setup()
    const failed: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          codex_wake_status: "failed",
          codex_wake_failure: "proxy",
        },
      ],
    }
    h.snapshot.mockResolvedValue(failed)
    h.refresh.mockResolvedValue(failed)
    render(withIntl(<UsageLimitsPanel />))
    await user.click(
      await screen.findByRole("button", { name: "Limit settings" })
    )
    const dialog = within(await screen.findByRole("dialog"))
    expect(
      dialog.getByText(en.UsageLimits.wake.failure.proxy)
    ).toBeInTheDocument()
    expect(dialog.queryByText(/alice@example.com/)).toBeNull()
  })

  it("prevents unsupported wake-ups and still lets a disconnected account opt out", async () => {
    const user = userEvent.setup()
    const rule = {
      report_id: "codex:2",
      five_hour: false,
      weekly: true,
      daily_at: null,
    }
    const disconnected: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [{ ...snapshot.reports[0], codex_wake_status: "ready" }],
      settings: { ...snapshot.settings, codex_wake: [rule] },
    }
    h.snapshot.mockResolvedValue(disconnected)
    h.refresh.mockResolvedValue(disconnected)
    h.save.mockImplementation(async (settings) => ({
      ...disconnected,
      revision: disconnected.revision + 1,
      settings,
    }))
    render(withIntl(<UsageLimitsPanel />))
    await user.click(
      await screen.findByRole("button", { name: "Limit settings" })
    )
    const t = en.UsageLimits.wake
    const live = within(
      await screen.findByRole("group", { name: /a•••@example.com/ })
    )
    const missing = within(
      screen
        .getByText(t.status.blocked)
        .closest('[role="group"]') as HTMLElement
    )
    expect(live.getByRole("switch", { name: t.weekly })).toBeDisabled()
    expect(missing.getByRole("switch", { name: t.fiveHour })).toBeDisabled()
    const weekly = missing.getByRole("switch", { name: t.weekly })
    expect(weekly).toBeChecked()
    await user.click(live.getByRole("switch", { name: t.fiveHour }))
    const next = {
      report_id: "codex:1",
      five_hour: true,
      weekly: false,
      daily_at: "07:00",
    }
    expect(h.save).toHaveBeenLastCalledWith({
      ...snapshot.settings,
      codex_wake: [rule, next],
    })
    await user.click(weekly)
    expect(h.save).toHaveBeenLastCalledWith({
      ...snapshot.settings,
      codex_wake: [next],
    })
  })

  it("allows only weekly wake-up on a weekly-only plan and rolls back a failed save", async () => {
    const user = userEvent.setup()
    const state = snapshot.reports[0].state
    if (state.kind !== "available") throw new Error("Expected limits")
    const pro: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          plan_label: "Pro",
          codex_wake_status: "ready",
          state: {
            ...state,
            windows: [
              {
                ...state.windows[0],
                id: "weekly",
                kind: "weekly",
                duration_mins: 10080,
              },
            ],
          },
        },
      ],
    }
    h.snapshot.mockResolvedValue(pro)
    h.refresh.mockResolvedValue(pro)
    h.save.mockRejectedValueOnce(new Error("Could not save"))
    render(withIntl(<UsageLimitsPanel />))
    await user.click(
      await screen.findByRole("button", { name: "Limit settings" })
    )
    const t = en.UsageLimits.wake
    const dialog = within(await screen.findByRole("dialog"))
    expect(dialog.getByText(t.unavailable)).toBeInTheDocument()
    expect(dialog.getByRole("switch", { name: t.fiveHour })).toBeDisabled()
    const weekly = dialog.getByRole("switch", { name: t.weekly })
    await user.click(weekly)
    await waitFor(() => expect(h.error).toHaveBeenCalledOnce())
    expect(weekly).not.toBeChecked()
  })

  it("hides the Codex public reset tracker when disabled in settings", async () => {
    const disabledTracker: UsageLimitsSnapshot = {
      ...snapshot,
      settings: { ...snapshot.settings, codex_reset_tracker: false },
    }
    h.snapshot.mockResolvedValue(disabledTracker)
    h.refresh.mockResolvedValue(disabledTracker)
    render(withIntl(<UsageLimitsPanel />))
    await screen.findByTestId("usage-limit-card")
    expect(screen.queryByTestId("codex-reset-tracker")).not.toBeInTheDocument()
    expect(
      screen.queryByTestId("codex-card-scheduled-reset")
    ).not.toBeInTheDocument()
    expect(h.codexReset).not.toHaveBeenCalled()
  })

  it("polls public reset status while open and skips ticks when hidden", async () => {
    vi.useFakeTimers()
    const visibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState"
    )
    let state: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    })
    try {
      render(withIntl(<UsageLimitsPanel />))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(h.codexReset).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(h.codexReset).toHaveBeenCalledTimes(2)

      state = "hidden"
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(h.codexReset).toHaveBeenCalledTimes(2)

      state = "visible"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await Promise.resolve()
      })
      expect(h.codexReset).toHaveBeenCalledTimes(3)
    } finally {
      if (visibility) {
        Object.defineProperty(document, "visibilityState", visibility)
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState })
          .visibilityState
      }
      vi.useRealTimers()
    }
  })
})

describe("UsageReportIcon", () => {
  it("shows a provider by its mark, and by a wallet only without one", () => {
    const wallet = (source: UsageReport["source"]) =>
      render(
        withIntl(
          <UsageReportIcon
            report={{ ...snapshot.reports[0], source, agents: ["opencode"] }}
          />
        )
      ).container.querySelector(".lucide-wallet")
    expect(wallet("deep_seek")).toBeNull()
    expect(wallet("zhipu")).toBeNull()
    expect(wallet("mini_max")).toBeNull()
    expect(wallet("open_router")).not.toBeNull()
  })
})

describe("UsageLimitsPanel with an extension's usage source", () => {
  /** One account of `acme.usage`'s source "acme", as the backend sends it. */
  const extensionReport: UsageReport = {
    ...snapshot.reports[0],
    id: "ext:acme.usage:acme#team",
    source: "extension",
    provider_name: "Acme AI (backend)",
    account_label: "team@acme.test",
    plan_label: null,
    agents: [],
    state: {
      kind: "available",
      windows: [
        {
          id: "ext:weekly",
          kind: "other",
          label: "Weekly quota",
          scope_label: null,
          used_percent: 42,
          resets_at: resetsAt,
          duration_mins: null,
          model_scope: [],
        },
      ],
      balances: [],
      reset_credits: null,
    },
    extension: { instance: "acme.usage", source: "acme" },
  }

  const acme: ExtensionContributions & { mounts: MountDeclarations } = {
    instance: "acme.usage",
    activation: "a1",
    revision: { kind: "installed", contentSha256: "0".repeat(64) },
    version: "1.0.0",
    title: { en: "Acme" },
    media: {},
    themes: [],
    terminalThemes: [],
    quickMessages: [],
    automationTemplates: [],
    commands: [],
    panels: [],
    statusBar: [],
    navBadges: [],
    mounts: {
      usageSources: [{ id: "acme", title: { en: "Acme AI", ja: "エーアイ" } }],
    },
  }

  const withExtension: UsageLimitsSnapshot = {
    ...snapshot,
    reports: [extensionReport],
    agents: [],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetExtensionsStore()
    useUsageLimitsStore.setState({ snapshot: null })
    useUsageViewPrefs.setState({ readout: "used" })
    h.snapshot.mockResolvedValue(withExtension)
    h.refresh.mockResolvedValue(withExtension)
  })

  it("names the source by its declaration and says which extension it is from", async () => {
    useExtensionsStore.setState({
      enabled: true,
      phase: "ready",
      extensions: new Map([["acme.usage", acme]]),
    })
    const user = userEvent.setup()
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    expect(
      within(card).getByRole("heading", { name: "Acme AI" })
    ).toBeInTheDocument()
    expect(within(card).getByText("From extension Acme")).toBeInTheDocument()
    expect(within(card).queryByText("Model provider")).not.toBeInTheDocument()
    // The extension's own label, as it is.
    expect(within(card).getByText("Weekly quota")).toBeInTheDocument()
    expect(within(card).getByText("42% used")).toBeInTheDocument()
    // A refresh names the account's report; the backend reads its source.
    await user.click(within(card).getByRole("button", { name: "Refresh" }))
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["ext:acme.usage:acme#team"],
        manual: true,
      })
    )
  })

  it("falls back to the backend's title while the store does not list the extension", async () => {
    render(withIntl(<UsageLimitsPanel />))
    const card = await screen.findByTestId("usage-limit-card")
    expect(
      within(card).getByRole("heading", { name: "Acme AI (backend)" })
    ).toBeInTheDocument()
    expect(within(card).queryByText(/From extension/)).not.toBeInTheDocument()
    expect(within(card).queryByText("Model provider")).not.toBeInTheDocument()
  })
})

describe("ComposerUsageLimits with the session's own report", () => {
  const antigravityBase: UsageReport = {
    ...snapshot.reports[0],
    id: "antigravity:1",
    source: "antigravity",
    account_label: "alice@gmail.com",
    plan_label: "Pro",
    agents: ["antigravity"],
    refresh: "manual",
    state: { kind: "not_fetched" },
  }

  function renderFor(
    disabled: UsageLimitsSnapshot["settings"]["disabled_agents"]
  ) {
    const seeded: UsageLimitsSnapshot = {
      ...snapshot,
      settings: { ...snapshot.settings, disabled_agents: disabled },
    }
    useUsageLimitsStore.setState({ snapshot: seeded })
    h.snapshot.mockResolvedValue(seeded)
    h.refresh.mockResolvedValue(seeded)
    render(
      withIntl(<ComposerUsageLimits agentType="codex" reportId="codex:1" />)
    )
  }

  function renderManual(report: UsageReport) {
    const seeded: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [report],
      agents: [
        {
          agent_type: "antigravity",
          status: { kind: "report", report_id: report.id },
        },
      ],
    }
    useUsageLimitsStore.setState({ snapshot: seeded })
    h.snapshot.mockResolvedValue(seeded)
    h.refresh.mockResolvedValue(seeded)
    const { unmount } = render(
      withIntl(
        <ComposerUsageLimits agentType="antigravity" reportId={report.id} />
      )
    )
    return { seeded, unmount }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetExtensionsStore()
    useUsageViewPrefs.setState({ readout: "used" })
  })

  it("shows the report the session draws on with a pacing tick and no pacing row", () => {
    renderFor([])
    const box = screen.getByTestId("composer-usage-limits")
    expect(box).toBeInTheDocument()
    expect(screen.getByTestId("usage-window-pace-marker")).toBeInTheDocument()
    expect(screen.queryByTestId("usage-window-pacing")).not.toBeInTheDocument()
    expect(h.refresh).toHaveBeenCalledWith({ ids: ["codex:1"] })
    expect(within(box).queryByRole("button")).toBeNull()
  })

  it("shows nothing for an agent whose reads are switched off", () => {
    renderFor(["codex"])
    expect(screen.queryByTestId("composer-usage-limits")).toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it("renders no refresh button for unavailable auto reports and hides not_fetched auto reports", async () => {
    const unavailableAuto: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [
        {
          ...snapshot.reports[0],
          state: {
            kind: "unavailable",
            problem: { kind: "failed", message: "timeout" },
            last: null,
          },
        },
      ],
    }
    useUsageLimitsStore.setState({ snapshot: unavailableAuto })
    h.snapshot.mockResolvedValue(unavailableAuto)
    h.refresh.mockResolvedValue(unavailableAuto)
    const { unmount } = render(
      withIntl(<ComposerUsageLimits agentType="codex" reportId="codex:1" />)
    )
    const box = screen.getByTestId("composer-usage-limits")
    expect(box).toHaveTextContent("Could not read the limits: timeout")
    expect(within(box).queryByRole("button")).toBeNull()
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({ ids: ["codex:1"] })
    )
    unmount()

    h.refresh.mockClear()
    const unfetchedAuto: UsageLimitsSnapshot = {
      ...snapshot,
      reports: [{ ...snapshot.reports[0], state: { kind: "not_fetched" } }],
    }
    useUsageLimitsStore.setState({ snapshot: unfetchedAuto })
    h.snapshot.mockResolvedValue(unfetchedAuto)
    h.refresh.mockResolvedValue(unfetchedAuto)
    render(
      withIntl(<ComposerUsageLimits agentType="codex" reportId="codex:1" />)
    )
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({ ids: ["codex:1"] })
    )
    expect(screen.queryByTestId("composer-usage-limits")).toBeNull()
  })

  it("renders not_fetched manual report with refresh button and skips mount auto-refresh", async () => {
    const user = userEvent.setup()
    renderManual(antigravityBase)
    const box = screen.getByTestId("composer-usage-limits")
    expect(
      within(box).getByText(en.UsageLimits.notFetchedManual)
    ).toBeInTheDocument()
    expect(h.refresh).not.toHaveBeenCalled()

    const button = within(box).getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })
    await user.click(button)
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["antigravity:1"],
        manual: true,
      })
    )
  })

  it("shows Checking and disabled spinning button for fetching and pending manual reports", async () => {
    const user = userEvent.setup()
    const { seeded } = renderManual(antigravityBase)
    const button = screen.getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })

    let resolveRefresh!: (value: UsageLimitsSnapshot) => void
    h.refresh.mockImplementationOnce(
      () =>
        new Promise<UsageLimitsSnapshot>((resolve) => {
          resolveRefresh = resolve
        })
    )
    await user.click(button)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(button.querySelector(".animate-spin")).not.toBeNull()
    expect(screen.getByText(en.UsageLimits.fetching)).toBeInTheDocument()

    resolveRefresh({
      ...seeded,
      revision: 2,
      reports: [{ ...antigravityBase, fetching: true }],
    })
    await waitFor(() =>
      expect(useUsageLimitsStore.getState().snapshot?.revision).toBe(2)
    )
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(button.querySelector(".animate-spin")).not.toBeNull()
    expect(screen.getByText(en.UsageLimits.fetching)).toBeInTheDocument()
  })

  it("shows header refresh button on available and unavailable manual reports", async () => {
    const user = userEvent.setup()
    const available: UsageReport = {
      ...antigravityBase,
      state: snapshot.reports[0].state,
    }
    const { unmount } = renderManual(available)
    const availBox = screen.getByTestId("composer-usage-limits")
    expect(within(availBox).getByText("92% used")).toBeInTheDocument()
    const availBtn = within(availBox).getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })
    await user.click(availBtn)
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["antigravity:1"],
        manual: true,
      })
    )
    unmount()

    h.refresh.mockClear()
    const unavailable: UsageReport = {
      ...antigravityBase,
      state: {
        kind: "unavailable",
        problem: { kind: "failed", message: "boom" },
        last: null,
      },
    }
    renderManual(unavailable)
    const unavailBox = screen.getByTestId("composer-usage-limits")
    expect(unavailBox).toHaveTextContent("Could not read the limits: boom")
    const unavailBtn = within(unavailBox).getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })
    await user.click(unavailBtn)
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["antigravity:1"],
        manual: true,
      })
    )
  })

  it("shows cooldown info and error toasts for manual refresh in ComposerUsageLimits", async () => {
    const user = userEvent.setup()
    const { seeded } = renderManual(antigravityBase)
    const button = screen.getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })

    h.refresh.mockResolvedValueOnce({
      ...seeded,
      revision: 2,
      reports: [
        {
          ...antigravityBase,
          next_read_at: new Date(Date.now() + 39_900).toISOString(),
        },
      ],
    })
    await user.click(button)
    await waitFor(() =>
      expect(h.info).toHaveBeenCalledWith(
        "Checked a moment ago. Refresh again in 40 s."
      )
    )
    await waitFor(() => expect(button).not.toBeDisabled())

    h.refresh.mockRejectedValueOnce(new Error("request failed"))
    await user.click(button)
    await waitFor(() => expect(h.error).toHaveBeenCalledWith("request failed"))
    await waitFor(() => expect(button).not.toBeDisabled())
  })
})
