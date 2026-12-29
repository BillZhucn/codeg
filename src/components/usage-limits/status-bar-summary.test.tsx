import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { resetAcpAgentsStore } from "@/hooks/use-acp-agents"
import en from "@/i18n/messages/en.json"
import type {
  PublicResetStatus,
  UsageLimitsSnapshot,
  UsageReport,
  UsageWindow,
} from "@/lib/types"
import { useUsageViewPrefs } from "@/lib/usage-limits/view-prefs"
import {
  useAgyResetStore,
  useCodexResetStore,
} from "@/stores/public-reset-store"
import { useUsageLimitsStore } from "@/stores/usage-limits-store"
import { isPendingScheduledReset, resetNoticeOf } from "./public-reset-tracker"
import { UsageLimitsStatusSummary } from "./status-bar-summary"

const h = vi.hoisted(() => ({
  snapshot: vi.fn(),
  refresh: vi.fn(),
  codexReset: vi.fn(),
  agyReset: vi.fn(),
  setRoute: vi.fn(),
  agents: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { info: h.info, error: h.error } }))

vi.mock("@/lib/api", () => ({
  usageLimitsSnapshot: h.snapshot,
  usageLimitsRefresh: h.refresh,
  usageLimitsCodexResetStatus: h.codexReset,
  usageLimitsAgyResetStatus: h.agyReset,
  acpListAgents: h.agents,
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
  onTransportReconnect: () => () => {},
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ routeId: "home", setRoute: h.setRoute }),
}))

function win(id: string, used: number): UsageWindow {
  return {
    id,
    kind: "session",
    label: "Session",
    scope_label: null,
    used_percent: used,
    resets_at: null,
    duration_mins: 300,
    model_scope: [],
  }
}

function report(
  id: string,
  source: UsageReport["source"],
  windows: UsageWindow[]
): UsageReport {
  return {
    id,
    source,
    provider_name: null,
    account_label: null,
    plan_label: null,
    agents: [],
    state: { kind: "available", windows, balances: [], reset_credits: null },
    checked_at: null,
    succeeded_at: null,
    live_at: null,
    refresh: "auto",
    retry_at: null,
    next_read_at: null,
    fetching: false,
    rejections: [],
  }
}

function snapshotWith(statusBar: boolean): UsageLimitsSnapshot {
  return {
    generation: "g",
    revision: 1,
    settings: {
      enabled: true,
      interval_mins: 10,
      disabled_agents: [],
      status_bar: statusBar,
      codex_reset_tracker: true,
      agy_reset_tracker: true,
    },
    reports: [
      report("codex:1", "codex", [win("five_hour", 92), win("weekly", 41)]),
      report("claude:1", "claude", [win("five_hour", 71)]),
      report("kimi:1", "kimi", [win("five_hour", 12)]),
    ],
    agents: [],
  }
}

function agyStatus(now: number) {
  const latest = {
    id: "agy",
    kind: "reset_completed",
    reset_type: "global",
    model_scope: "gemini",
    announced_at: new Date(now - 3600000).toISOString(),
    effective_at: null,
    completed_at: null,
    text: "Gemini refreshed",
    translated_text: null,
    author_name: null,
    author_handle: null,
    source_url: null,
    detail_url: null,
    schedule_state: null,
    schedule_constraint: null,
    schedule_timezone: null,
  }
  return {
    state: {
      kind: "available",
      latest_global: latest,
      latest_banked: null,
      next_scheduled: {
        ...latest,
        id: "sched",
        kind: "reset_scheduled",
        text: "Gemini reset planned",
        effective_at: new Date(now + 3600000).toISOString(),
        schedule_state: "pending",
      },
    },
    fetched_at: new Date(now).toISOString(),
    next_read_at: null,
    retry_at: null,
  } satisfies PublicResetStatus
}

function renderSummary() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <UsageLimitsStatusSummary />
    </NextIntlClientProvider>
  )
}

describe("UsageLimitsStatusSummary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.agyReset.mockResolvedValue(null)
    resetAcpAgentsStore()
    h.agents.mockResolvedValue([])
    h.codexReset.mockResolvedValue({
      state: {
        kind: "available",
        latest_global: null,
        latest_banked: null,
        next_scheduled: null,
      },
      fetched_at: null,
      next_read_at: null,
      retry_at: null,
    } satisfies PublicResetStatus)
    localStorage.clear()
    useUsageLimitsStore.setState({ snapshot: null })
    useCodexResetStore.setState({ status: null, lang: null, loading: false })
    useAgyResetStore.setState({ status: null, lang: null, loading: false })
    useUsageViewPrefs.setState({ readout: "used" })
  })

  it("lists the accounts in the agents' order; a click opens the bubble", async () => {
    h.snapshot.mockResolvedValue(snapshotWith(true))
    h.refresh.mockResolvedValue(snapshotWith(true))
    h.agents.mockResolvedValue(
      ["kimi_code", "claude_code", "codex"].map((agent_type, sort_order) => ({
        agent_type,
        name: agent_type,
        sort_order,
      }))
    )
    renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("usage-limits-summary-item")
          .map((item) => item.textContent?.match(/\d+%/)?.[0])
      ).toEqual(["12%", "71%", "92%"])
    )
    expect(summary).not.toHaveTextContent("Limits")
    // Showing counts as a look: due reads are asked for.
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())

    await userEvent.click(summary)
    expect(screen.getAllByTestId("usage-limits-summary-account")).toHaveLength(
      3
    )
    expect(h.setRoute).not.toHaveBeenCalled()

    await userEvent.click(
      screen.getByRole("button", { name: "Open the limits page" })
    )
    expect(h.setRoute).toHaveBeenCalledWith("usageLimits")
  })

  it("puts an extension's account after the agents' and names it by its source", async () => {
    const base = snapshotWith(true)
    const extension: UsageReport = {
      ...report("ext:acme.usage:acme#team", "extension", [
        { ...win("ext:weekly", 55), kind: "other", label: "Weekly quota" },
      ]),
      provider_name: "Acme AI",
      extension: { instance: "acme.usage", source: "acme" },
    }
    const withExtension = {
      ...base,
      // First in the answer; the bar still lists it after the agents'.
      reports: [extension, ...base.reports],
    }
    h.snapshot.mockResolvedValue(withExtension)
    h.refresh.mockResolvedValue(withExtension)
    h.agents.mockResolvedValue(
      ["kimi_code", "claude_code", "codex"].map((agent_type, sort_order) => ({
        agent_type,
        name: agent_type,
        sort_order,
      }))
    )
    renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("usage-limits-summary-item")
          .map((item) => item.textContent?.match(/\d+%/)?.[0])
      ).toEqual(["12%", "71%", "92%", "55%"])
    )

    await userEvent.click(summary)
    const accounts = screen.getAllByTestId("usage-limits-summary-account")
    expect(accounts).toHaveLength(4)
    expect(accounts[3]).toHaveTextContent("Acme AI")
    expect(accounts[3]).toHaveTextContent("Weekly quota")
  })

  it("says Limits without accounts, opens the page, and keeps looking for logins", async () => {
    const empty = { ...snapshotWith(true), reports: [] }
    h.snapshot.mockResolvedValue(empty)
    h.refresh.mockResolvedValue(empty)
    renderSummary()
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
    const summary = screen.getByTestId("usage-limits-status-summary")
    expect(summary).toHaveTextContent("Limits")

    await userEvent.click(summary)
    expect(h.setRoute).toHaveBeenCalledWith("usageLimits")
  })

  it("is gone, and asks for no reads, when switched off", async () => {
    h.snapshot.mockResolvedValue(snapshotWith(false))
    renderSummary()
    await waitFor(() =>
      expect(useUsageLimitsStore.getState().snapshot).not.toBeNull()
    )
    expect(
      screen.queryByTestId("usage-limits-status-summary")
    ).not.toBeInTheDocument()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it("keeps stale figures, shows 4 windows, and toggles readout/refresh", async () => {
    const base = snapshotWith(true)
    const agyReport: UsageReport = {
      ...report("antigravity:1", "antigravity", [
        { ...win("w1", 29), kind: "weekly", label: "Gemini 4 · Weekly" },
        { ...win("w2", 2), kind: "session", label: "Gemini 4 · 5-hour" },
        { ...win("w3", 10), kind: "weekly", label: "Claude · Weekly" },
        { ...win("w4", 0), kind: "session", label: "Claude · 5-hour" },
      ]),
      state: {
        kind: "unavailable",
        problem: { kind: "rate_limited", until: "2099-01-01T00:00:00Z" },
        last: {
          windows: [
            { ...win("w1", 29), kind: "weekly", label: "Gemini 4 · Weekly" },
            { ...win("w2", 2), kind: "session", label: "Gemini 4 · 5-hour" },
            { ...win("w3", 10), kind: "weekly", label: "Claude · Weekly" },
            { ...win("w4", 0), kind: "session", label: "Claude · 5-hour" },
          ],
          balances: [
            {
              id: "credits",
              label: "Credits",
              unit: { kind: "credits" },
              used: null,
              remaining: 55437,
              limit: null,
              topped_up: null,
              granted: null,
            },
          ],
          reset_credits: 1,
        },
      },
    }
    const snap = { ...base, reports: [...base.reports, agyReport] }
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() =>
      expect(screen.getAllByTestId("usage-limits-summary-item")).toHaveLength(4)
    )
    expect(summary).toHaveTextContent("AGY")

    await userEvent.click(summary)
    const accounts = screen.getAllByTestId("usage-limits-summary-account")
    expect(accounts[3]).toHaveTextContent("1 reset credit available")
    expect(accounts[3]).toHaveTextContent("Credits 55,437")
    expect(
      accounts[3].querySelectorAll('[data-testid="usage-window"]')
    ).toHaveLength(4)

    await userEvent.click(
      screen.getByTestId("usage-limits-summary-readout-toggle")
    )
    expect(useUsageViewPrefs.getState().readout).toBe("left")

    await userEvent.click(screen.getByTestId("usage-limits-summary-refresh"))
    expect(h.refresh).toHaveBeenCalledWith({ manual: true })
  })

  it("distinguishes 5h and 7d (all-week) windows in both bar and popover", async () => {
    const dualSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [
        report("codex:1", "codex", [
          win("five_hour", 12),
          {
            ...win("weekly", 41),
            kind: "weekly",
            label: "Weekly",
            duration_mins: 10080,
          },
        ]),
      ],
    }
    h.snapshot.mockResolvedValue(dualSnap)
    h.refresh.mockResolvedValue(dualSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    const items = await screen.findAllByTestId("usage-limits-summary-item")
    expect(items).toHaveLength(1)
    expect(items[0]).toHaveTextContent("5h")
    expect(items[0]).toHaveTextContent("12%")
    expect(items[0]).toHaveTextContent("7d")
    expect(items[0]).toHaveTextContent("41%")

    await userEvent.click(summary)
    const account = screen.getByTestId("usage-limits-summary-account")
    expect(account).toHaveTextContent("5h")
    expect(account).toHaveTextContent("All week")
  })

  it("keeps a compact single Gemini-focused AGY pill in the bar while grouping both pools in the popover", async () => {
    const agySplitSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [
        report("antigravity:1", "antigravity", [
          {
            ...win("agy:claude-gpt-5h", 9),
            kind: "session",
            label: "Claude and GPT · 5-hour",
            scope_label: "Claude and GPT",
            duration_mins: 300,
          },
          {
            ...win("agy:claude-gpt-weekly", 54),
            kind: "weekly",
            label: "Claude and GPT · Weekly",
            scope_label: "Claude and GPT",
            duration_mins: 10080,
          },
          {
            ...win("agy:gemini-5h", 18),
            kind: "session",
            label: "Gemini · 5-hour",
            scope_label: "Gemini",
            duration_mins: 300,
          },
          {
            ...win("agy:gemini-weekly", 31),
            kind: "weekly",
            label: "Gemini · Weekly",
            scope_label: "Gemini",
            duration_mins: 10080,
          },
        ]),
      ],
    }
    h.snapshot.mockResolvedValue(agySplitSnap)
    h.refresh.mockResolvedValue(agySplitSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    const items = await screen.findAllByTestId("usage-limits-summary-item")
    expect(items).toHaveLength(1)

    expect(items[0]).toHaveTextContent("AGY")
    expect(items[0]).toHaveTextContent("5h")
    expect(items[0]).toHaveTextContent("18%")
    expect(items[0]).toHaveTextContent("7d")
    expect(items[0]).toHaveTextContent("31%")
    expect(items[0]).not.toHaveTextContent("AGY·Gemini")
    expect(items[0]).not.toHaveTextContent("AGY·Claude/GPT")
    expect(items[0]).not.toHaveTextContent("54%")

    await userEvent.click(summary)
    const account = screen.getByTestId("usage-limits-summary-account")
    const rows = Array.from(
      account.querySelectorAll('[data-testid="usage-window"]')
    )
    expect(rows).toHaveLength(4)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("5 hours · Gemini"),
      expect.stringContaining("Weekly · Gemini"),
      expect.stringContaining("5 hours · Claude and GPT"),
      expect.stringContaining("Weekly · Claude and GPT"),
    ])
  })

  it("falls back to the first Antigravity pool when Gemini windows are absent", async () => {
    const agyFallbackSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [
        report("antigravity:1", "antigravity", [
          {
            ...win("agy:claude-gpt-5h", 9),
            kind: "session",
            label: "Claude and GPT · 5-hour",
            scope_label: "Claude and GPT",
            duration_mins: 300,
          },
          {
            ...win("agy:other-weekly", 22),
            kind: "weekly",
            label: "Other · Weekly",
            scope_label: "Other",
            duration_mins: 10080,
          },
        ]),
      ],
    }
    h.snapshot.mockResolvedValue(agyFallbackSnap)
    h.refresh.mockResolvedValue(agyFallbackSnap)
    renderSummary()

    const items = await screen.findAllByTestId("usage-limits-summary-item")
    expect(items).toHaveLength(1)
    expect(items[0]).toHaveTextContent("AGY")
    expect(items[0]).toHaveTextContent("5h")
    expect(items[0]).toHaveTextContent("9%")
  })

  it("prefers the newer live_at over an older succeeded_at on rate-limited Claude reports", async () => {
    const now = Date.now()
    const olderSucceeded = new Date(now - 20 * 60_000).toISOString()
    const newerLive = new Date(now - 2 * 60_000).toISOString()
    const claudeReport: UsageReport = {
      ...report("claude:1", "claude", []),
      succeeded_at: olderSucceeded,
      live_at: newerLive,
      state: {
        kind: "unavailable",
        problem: {
          kind: "rate_limited",
          until: new Date(now + 15 * 60_000).toISOString(),
        },
        last: {
          windows: [win("five_hour", 65)],
          balances: [],
          reset_credits: null,
        },
      },
    }
    const snap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [claudeReport],
    }
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await userEvent.click(summary)
    const account = screen.getByTestId("usage-limits-summary-account")
    expect(account).toHaveTextContent("Showing figures from 2 minutes ago.")
    expect(account).not.toHaveTextContent("20 minutes ago")
  })

  it("shows pacing reference ticks in status bar and popover and flips them with readout mode", async () => {
    const resetsAt = new Date(Date.now() + 225 * 60_000).toISOString()
    const timedSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [
        report("codex:1", "codex", [
          { ...win("five_hour", 40), resets_at: resetsAt },
          { ...win("weekly", 15), kind: "weekly", resets_at: null },
        ]),
      ],
    }
    h.snapshot.mockResolvedValue(timedSnap)
    h.refresh.mockResolvedValue(timedSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    const barMarkers = await screen.findAllByTestId("status-bar-pace-marker")
    expect(barMarkers).toHaveLength(1)
    expect(parseFloat(barMarkers[0].style.insetInlineStart)).toBeCloseTo(25, 0)
    expect(barMarkers[0].parentElement?.getAttribute("title")).toMatch(
      /Time elapsed: 25%/
    )

    await userEvent.click(summary)
    const popoverMarkers = screen.getAllByTestId("usage-window-pace-marker")
    expect(popoverMarkers).toHaveLength(1)
    expect(parseFloat(popoverMarkers[0].style.insetInlineStart)).toBeCloseTo(
      25,
      0
    )
    expect(popoverMarkers[0].getAttribute("title")).toMatch(/Time elapsed: 25%/)
    expect(screen.queryByTestId("usage-window-pacing")).not.toBeInTheDocument()

    await userEvent.click(
      screen.getByTestId("usage-limits-summary-readout-toggle")
    )
    expect(
      parseFloat(
        screen.getByTestId("status-bar-pace-marker").style.insetInlineStart
      )
    ).toBeCloseTo(75, 0)
    expect(
      parseFloat(
        screen.getByTestId("usage-window-pace-marker").style.insetInlineStart
      )
    ).toBeCloseTo(75, 0)
  })

  it("opens the popover for a sole unfetched manual account and refreshes it in place", async () => {
    const manual: UsageReport = {
      ...report("antigravity:1", "antigravity", []),
      agents: ["antigravity"],
      refresh: "manual",
      state: { kind: "not_fetched" },
    }
    const manualSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [manual],
    }
    h.snapshot.mockResolvedValue(manualSnap)
    h.refresh.mockResolvedValue(manualSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    expect(summary).toHaveTextContent("Limits")

    await userEvent.click(summary)
    expect(h.setRoute).not.toHaveBeenCalled()
    expect(
      screen.getByText(en.UsageLimits.notFetchedManual)
    ).toBeInTheDocument()
    const button = screen.getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })

    h.refresh.mockClear()
    await userEvent.click(button)
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["antigravity:1"],
        manual: true,
      })
    )
    // Popover stays open after clicking the refresh button.
    expect(
      screen.getByTestId("usage-limits-summary-account")
    ).toBeInTheDocument()
  })

  it("shows the refresh button only on manual accounts when mixed with auto accounts", async () => {
    const codex = report("codex:1", "codex", [win("five_hour", 40)])
    const manual: UsageReport = {
      ...report("antigravity:1", "antigravity", []),
      agents: ["antigravity"],
      refresh: "manual",
      state: { kind: "not_fetched" },
    }
    const mixed: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [codex, manual],
    }
    h.snapshot.mockResolvedValue(mixed)
    h.refresh.mockResolvedValue(mixed)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await userEvent.click(summary)
    const accounts = screen.getAllByTestId("usage-limits-summary-account")
    expect(accounts).toHaveLength(2)
    expect(within(accounts[0]).queryByRole("button")).toBeNull()
    expect(
      within(accounts[1]).getByRole("button", {
        name: en.UsageLimits.refreshManual,
      })
    ).toBeInTheDocument()
  })

  it("shows immediate pending feedback during refresh and respects snapshot fetching", async () => {
    const manual: UsageReport = {
      ...report("antigravity:1", "antigravity", []),
      agents: ["antigravity"],
      refresh: "manual",
      state: { kind: "not_fetched" },
    }
    const manualSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [manual],
    }
    h.snapshot.mockResolvedValue(manualSnap)
    h.refresh.mockResolvedValue(manualSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await userEvent.click(summary)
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
    await userEvent.click(button)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(button.querySelector(".animate-spin")).not.toBeNull()
    expect(screen.getByText(en.UsageLimits.fetching)).toBeInTheDocument()

    resolveRefresh({
      ...manualSnap,
      revision: 2,
      reports: [{ ...manual, fetching: true }],
    })
    await waitFor(() =>
      expect(useUsageLimitsStore.getState().snapshot?.revision).toBe(2)
    )
    // Remains busy because snapshot reports fetching: true.
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(button.querySelector(".animate-spin")).not.toBeNull()
    expect(screen.getByText(en.UsageLimits.fetching)).toBeInTheDocument()
  })

  it("shows cooldown info and error toasts and re-enables the button after failure", async () => {
    const manual: UsageReport = {
      ...report("antigravity:1", "antigravity", []),
      agents: ["antigravity"],
      refresh: "manual",
      state: { kind: "not_fetched" },
    }
    const manualSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [manual],
    }
    h.snapshot.mockResolvedValue(manualSnap)
    h.refresh.mockResolvedValue(manualSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await userEvent.click(summary)
    const button = screen.getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })

    h.refresh.mockResolvedValueOnce({
      ...manualSnap,
      revision: 2,
      reports: [
        {
          ...manual,
          next_read_at: new Date(Date.now() + 39_900).toISOString(),
        },
      ],
    })
    await userEvent.click(button)
    await waitFor(() =>
      expect(h.info).toHaveBeenCalledWith(
        "Checked a moment ago. Refresh again in 40 s."
      )
    )
    await waitFor(() => expect(button).not.toBeDisabled())

    h.refresh.mockRejectedValueOnce(new Error("boom"))
    await userEvent.click(button)
    await waitFor(() => expect(h.error).toHaveBeenCalledWith("boom"))
    await waitFor(() => expect(button).not.toBeDisabled())
  })

  it("renders problem text and keeps the refresh button available for unavailable manual reports", async () => {
    const manual: UsageReport = {
      ...report("antigravity:1", "antigravity", []),
      agents: ["antigravity"],
      refresh: "manual",
      state: {
        kind: "unavailable",
        problem: { kind: "failed", message: "network down" },
        last: null,
      },
    }
    const manualSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [manual],
    }
    h.snapshot.mockResolvedValue(manualSnap)
    h.refresh.mockResolvedValue(manualSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await userEvent.click(summary)
    expect(
      screen.getByText("Could not read the limits: network down")
    ).toBeInTheDocument()
    const button = screen.getByRole("button", {
      name: en.UsageLimits.refreshManual,
    })
    expect(button).not.toBeDisabled()
    h.refresh.mockClear()
    await userEvent.click(button)
    await waitFor(() =>
      expect(h.refresh).toHaveBeenCalledWith({
        ids: ["antigravity:1"],
        manual: true,
      })
    )
  })

  it("shows pending Codex public reset in both the bottom bar and popover, and refreshes it on manual refresh", async () => {
    const now = Date.now()
    const weeklyResetsAt = new Date(now + 5 * 24 * 60 * 60_000).toISOString()
    const scheduledAt = new Date(now + 150 * 60_000).toISOString()
    const codexSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [
        report("codex:1", "codex", [
          {
            ...win("weekly", 77),
            kind: "weekly",
            label: "Weekly",
            duration_mins: 10080,
            resets_at: weeklyResetsAt,
          },
        ]),
        report("claude:1", "claude", [win("five_hour", 30)]),
      ],
    }
    const pendingStatus: PublicResetStatus = {
      state: {
        kind: "available",
        latest_global: null,
        latest_banked: null,
        next_scheduled: {
          id: "sched-1",
          kind: "reset_scheduled",
          reset_type: "global",
          announced_at: new Date(now - 30 * 60_000).toISOString(),
          effective_at: scheduledAt,
          schedule_start_at: scheduledAt,
          schedule_end_at: scheduledAt,
          schedule_precision: "datetime",
          completed_at: null,
          text: "Second reset landing by 4pm PST.",
          translated_text: null,
          author_name: "Tibo",
          author_handle: "thsottiaux",
          source_url: "https://x.com/thsottiaux/status/1",
          detail_url: "https://didcodexreset.com/history/1",
          schedule_state: "pending",
          schedule_constraint: "deadline",
          schedule_timezone: "PST",
        },
      },
      fetched_at: new Date(now).toISOString(),
      next_read_at: new Date(now + 60_000).toISOString(),
      retry_at: null,
    }
    h.snapshot.mockResolvedValue(codexSnap)
    h.refresh.mockResolvedValue(codexSnap)
    h.codexReset.mockResolvedValue(pendingStatus)

    renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    const badge = await screen.findByTestId("status-bar-codex-scheduled-reset")
    expect(badge).toHaveTextContent(/Public reset 2h(29|30)m/)
    expect(badge.getAttribute("title")).toContain("Before weekly reset")
    expect(badge.getAttribute("title")).toContain(
      "Second reset landing by 4pm PST."
    )
    expect(h.codexReset).toHaveBeenCalledWith({ lang: "en", manual: false })

    // Only attached to the Codex pill, not Claude.
    const items = screen.getAllByTestId("usage-limits-summary-item")
    expect(items).toHaveLength(2)
    expect(
      within(items[0]).getByTestId("status-bar-codex-scheduled-reset")
    ).toBeInTheDocument()
    expect(
      within(items[1]).queryByTestId("status-bar-codex-scheduled-reset")
    ).not.toBeInTheDocument()

    await userEvent.click(summary)
    const accounts = screen.getAllByTestId("usage-limits-summary-account")
    const callout = within(accounts[0]).getByTestId(
      "status-bar-codex-scheduled-reset-callout"
    )
    expect(callout).toHaveTextContent("Public reset scheduled")
    expect(callout).toHaveTextContent("Before weekly reset")
    expect(callout).toHaveTextContent("Second reset landing by 4pm PST.")
    expect(
      within(callout).getByRole("link", { name: "Details" })
    ).toHaveAttribute("href", "https://didcodexreset.com/history/1")
    expect(
      within(accounts[1]).queryByTestId(
        "status-bar-codex-scheduled-reset-callout"
      )
    ).not.toBeInTheDocument()

    h.codexReset.mockClear()
    await userEvent.click(screen.getByTestId("usage-limits-summary-refresh"))
    await waitFor(() =>
      expect(h.codexReset).toHaveBeenCalledWith({ lang: "en", manual: true })
    )
  })

  it("keeps an active date window until its exclusive end, even if effective_at has passed", async () => {
    const now = Date.now()
    const start = new Date(now - 12 * 60 * 60_000).toISOString()
    const end = now + 12 * 60 * 60_000
    const scheduled = {
      id: "date-window",
      kind: "reset_scheduled",
      reset_type: "global",
      announced_at: null,
      effective_at: start,
      schedule_start_at: start,
      schedule_end_at: new Date(end).toISOString(),
      schedule_precision: "date",
      completed_at: null,
      text: "Another reset tomorrow.",
      translated_text: null,
      author_name: null,
      author_handle: null,
      source_url: null,
      detail_url: null,
      schedule_state: "pending",
      schedule_constraint: null,
      schedule_timezone: null,
    }
    expect(isPendingScheduledReset(scheduled, end - 1)).toBe(true)
    expect(isPendingScheduledReset(scheduled, end)).toBe(false)
    const weekly = {
      ...win("weekly", 40),
      kind: "weekly" as const,
      resets_at: new Date(now + 60 * 60_000).toISOString(),
    }
    const snapshot = {
      ...snapshotWith(true),
      reports: [report("codex:1", "codex", [weekly])],
    }
    h.snapshot.mockResolvedValue(snapshot)
    h.refresh.mockResolvedValue(snapshot)
    h.codexReset.mockResolvedValue({
      state: {
        kind: "available",
        latest_global: null,
        latest_banked: null,
        next_scheduled: scheduled,
      },
      fetched_at: null,
      next_read_at: null,
      retry_at: null,
    } satisfies PublicResetStatus)
    renderSummary()
    const badge = await screen.findByTestId("status-bar-codex-scheduled-reset")
    expect(badge).toHaveTextContent("Public reset now–12h")
    const local = new Intl.DateTimeFormat("en", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
    const range = `Expected ${local.format(Date.parse(start))} – ${local.format(end - 60_000)}`
    expect(badge.title).toContain(range)
    expect(badge.title).not.toContain("Before weekly reset")
    await userEvent.click(screen.getByTestId("usage-limits-status-summary"))
    const callout = screen.getByTestId(
      "status-bar-codex-scheduled-reset-callout"
    )
    expect(callout.textContent).toContain(range)
    expect(callout).toHaveTextContent("now – in 12 h 0 min")
  })

  it("prioritizes AGY schedules, compares only the Gemini clock and keeps Codex separate", async () => {
    const now = Date.now()
    const snap = snapshotWith(true)
    snap.reports.push(
      report("antigravity:1", "antigravity", [
        {
          ...win("claude", 30),
          kind: "weekly",
          scope_label: "Claude and GPT",
          resets_at: new Date(now + 86400000).toISOString(),
        },
        {
          ...win("gemini", 10),
          kind: "weekly",
          scope_label: "Gemini",
          resets_at: new Date(now + 600000).toISOString(),
        },
      ])
    )
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    h.agyReset.mockResolvedValue(agyStatus(now))
    renderSummary()
    const badge = await screen.findByTestId(
      "status-bar-antigravity-scheduled-reset"
    )
    expect(badge).toHaveTextContent("Gemini · Public reset")
    expect(badge.title).not.toContain("Before weekly reset")
    expect(screen.queryByTestId("status-bar-codex-scheduled-reset")).toBeNull()
    await userEvent.click(screen.getByTestId("usage-limits-status-summary"))
    const callout = screen.getByTestId(
      "status-bar-antigravity-scheduled-reset-callout"
    )
    expect(callout).toHaveTextContent("Gemini reset planned")
    expect(
      within(callout).getByRole("link", { name: "Details" })
    ).toHaveAttribute("href", "https://agyreset.com/")
    await userEvent.click(screen.getByTestId("usage-limits-summary-refresh"))
    expect(h.agyReset).toHaveBeenCalledWith({ lang: "en", manual: true })
  })

  it("shows a recent AGY announcement without requiring a pre-announced schedule", async () => {
    const snap = snapshotWith(true)
    snap.reports = [report("agy", "antigravity", [])]
    const status = agyStatus(Date.now())
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    h.agyReset.mockResolvedValue({
      ...status,
      state: { ...status.state, next_scheduled: null },
    })
    renderSummary()
    expect(
      await screen.findByTestId("status-bar-antigravity-completed-reset")
    ).toHaveTextContent("Gemini · Reset announced")
    expect(h.codexReset).not.toHaveBeenCalled()
  })

  it("keeps open windows, rejects expired or fulfilled schedules and expires AGY notices after 24h", () => {
    const now = Date.now()
    const status = agyStatus(now)
    const day = 86400000
    const open = {
      ...status,
      state: {
        ...status.state,
        next_scheduled: {
          ...status.state.next_scheduled,
          effective_at: new Date(now - 3600000).toISOString(),
          schedule_end_at: new Date(now + 3600000).toISOString(),
        },
      },
    }
    expect(resetNoticeOf("codex", open, now)?.mode).toBe("scheduled")
    expect(resetNoticeOf("antigravity", open, now + 3600000)?.mode).toBe(
      "completed"
    )
    expect(resetNoticeOf("antigravity", open, now + day - 3600000)).toBeNull()
    expect(resetNoticeOf("codex", open, now + 3600000)).toBeNull()
    open.state.next_scheduled.schedule_state = "fulfilled"
    expect(resetNoticeOf("antigravity", open, now)?.mode).toBe("completed")
  })

  it("does not request AGY status with its tracker disabled", async () => {
    const snap = snapshotWith(true)
    snap.reports.push(report("agy", "antigravity", [win("weekly", 30)]))
    snap.settings.agy_reset_tracker = false
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    renderSummary()
    await waitFor(() => expect(h.codexReset).toHaveBeenCalled())
    expect(h.agyReset).not.toHaveBeenCalled()
  })

  it("omits Codex public reset UI from both bar and popover when no schedule is pending", async () => {
    const codexSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [report("codex:1", "codex", [win("five_hour", 40)])],
    }
    h.snapshot.mockResolvedValue(codexSnap)
    h.refresh.mockResolvedValue(codexSnap)
    renderSummary()

    const summary = await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() => expect(h.codexReset).toHaveBeenCalled())
    expect(
      screen.queryByTestId("status-bar-codex-scheduled-reset")
    ).not.toBeInTheDocument()

    await userEvent.click(summary)
    expect(
      screen.queryByTestId("status-bar-codex-scheduled-reset-callout")
    ).not.toBeInTheDocument()
  })

  it("does not fetch or render Codex public reset when the tracker setting is disabled or Codex is absent", async () => {
    const now = Date.now()
    useCodexResetStore.setState({
      status: {
        state: {
          kind: "available",
          latest_global: null,
          latest_banked: null,
          next_scheduled: {
            id: "sched-cached",
            kind: "reset_scheduled",
            reset_type: "global",
            announced_at: null,
            effective_at: new Date(now + 60 * 60_000).toISOString(),
            completed_at: null,
            text: "Cached pending reset.",
            translated_text: null,
            author_name: null,
            author_handle: null,
            source_url: null,
            detail_url: null,
            schedule_state: "pending",
            schedule_constraint: null,
            schedule_timezone: null,
          },
        },
        fetched_at: new Date(now).toISOString(),
        next_read_at: null,
        retry_at: null,
      },
      lang: "en",
      loading: false,
    })
    const disabledSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      settings: {
        ...snapshotWith(true).settings,
        codex_reset_tracker: false,
      },
      reports: [report("codex:1", "codex", [win("five_hour", 40)])],
    }
    h.snapshot.mockResolvedValue(disabledSnap)
    h.refresh.mockResolvedValue(disabledSnap)

    const { unmount } = renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
    expect(h.codexReset).not.toHaveBeenCalled()
    expect(
      screen.queryByTestId("status-bar-codex-scheduled-reset")
    ).not.toBeInTheDocument()
    await userEvent.click(summary)
    expect(
      screen.queryByTestId("status-bar-codex-scheduled-reset-callout")
    ).not.toBeInTheDocument()
    unmount()

    const noCodexSnap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [report("claude:1", "claude", [win("five_hour", 40)])],
    }
    useUsageLimitsStore.setState({ snapshot: null })
    h.snapshot.mockResolvedValue(noCodexSnap)
    h.refresh.mockResolvedValue(noCodexSnap)
    renderSummary()
    await screen.findByTestId("usage-limits-status-summary")
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
    expect(h.codexReset).not.toHaveBeenCalled()
  })

  it("still shows a pending Codex reset pill and callout when Codex has no quota figures yet", async () => {
    const now = Date.now()
    const unavailableCodex: UsageReport = {
      ...report("codex:1", "codex", []),
      state: {
        kind: "unavailable",
        problem: { kind: "failed", message: "timeout" },
        last: null,
      },
    }
    const snap: UsageLimitsSnapshot = {
      ...snapshotWith(true),
      reports: [unavailableCodex],
    }
    h.snapshot.mockResolvedValue(snap)
    h.refresh.mockResolvedValue(snap)
    h.codexReset.mockResolvedValue({
      state: {
        kind: "available",
        latest_global: null,
        latest_banked: null,
        next_scheduled: {
          id: "sched-no-time",
          kind: "reset_scheduled",
          reset_type: "global",
          announced_at: null,
          effective_at: null,
          completed_at: null,
          text: "Reset scheduled soon.",
          translated_text: null,
          author_name: null,
          author_handle: null,
          source_url: null,
          detail_url: null,
          schedule_state: "pending",
          schedule_constraint: null,
          schedule_timezone: null,
        },
      },
      fetched_at: new Date(now).toISOString(),
      next_read_at: null,
      retry_at: null,
    } satisfies PublicResetStatus)

    renderSummary()
    const summary = await screen.findByTestId("usage-limits-status-summary")
    const badge = await screen.findByTestId("status-bar-codex-scheduled-reset")
    expect(badge).toHaveTextContent("Public reset")

    await userEvent.click(summary)
    expect(
      screen.getByTestId("status-bar-codex-scheduled-reset-callout")
    ).toHaveTextContent("Reset scheduled soon.")
  })
})
