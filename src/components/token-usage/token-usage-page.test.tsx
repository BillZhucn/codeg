import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import en from "@/i18n/messages/en.json"
import type { OpenCodeCatalogProvider, TokenUsageReport } from "@/lib/types"
import { TokenUsagePage } from "./token-usage-page"

const h = vi.hoisted(() => ({
  report: vi.fn(),
  facets: vi.fn(),
  sync: vi.fn(),
  status: vi.fn(),
  catalog: [] as OpenCodeCatalogProvider[],
  staleConversations: 0,
  handlers: new Map<string, (payload: unknown) => void>(),
  agents: [] as { agent_type: string; name: string; enabled: boolean }[],
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))
vi.mock("@/lib/api", () => ({
  tokenUsageReport: h.report,
  tokenUsageFacets: h.facets,
  tokenUsageStatus: h.status,
  tokenUsageSync: h.sync,
  opencodeProviderCatalog: async () => h.catalog,
}))
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({ agents: h.agents, fresh: true, refresh: vi.fn() }),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async (event: string, handler: (payload: unknown) => void) => {
    h.handlers.set(event, handler)
    return () => {
      if (h.handlers.get(event) === handler) h.handlers.delete(event)
    }
  },
}))
vi.mock("./charts", async () => ({
  ...(await vi.importActual<typeof import("./charts")>("./charts")),
  ActivityHeatmap: () => null,
  RingMeter: () => null,
  TrendChart: () => null,
}))

const report: TokenUsageReport = {
  range_start: null,
  range_end: null,
  bucket: "day",
  totals: {
    input_tokens: 100,
    output_tokens: 20,
    cache_creation_tokens: 10,
    cache_read_tokens: 70,
    total_tokens: 200,
    turn_count: 1,
    conversation_count: 3,
    duration_ms: 1000,
    active_days: 1,
  },
  previous_totals: null,
  series: [],
  by_folder: [],
  by_agent: [],
  by_model: [],
  heatmap: [],
  top_conversations: [],
  streak: { longest_days: 1, current_days: 1, current_ends_on: null },
  first_activity_at: null,
  last_activity_at: null,
  truncated: false,
}

function page() {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      <TokenUsagePage />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  h.staleConversations = 0
  h.status.mockImplementation(async () => ({
    total_conversations: 3,
    synced_conversations: 3,
    stale_conversations: h.staleConversations,
    fact_rows: 1,
    last_synced_at: null,
    running: false,
  }))
})

describe("Token Usage agent filter", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.agents = [
      { agent_type: "claude_code", name: "Claude Code", enabled: true },
      { agent_type: "codex", name: "Codex CLI", enabled: true },
      {
        agent_type: "custom:claude-code-2",
        name: "Claude Code 2",
        enabled: true,
      },
      {
        agent_type: "custom:claude-code-3",
        name: "Review account",
        enabled: true,
      },
      {
        agent_type: "custom:unused-disabled",
        name: "Disabled account",
        enabled: false,
      },
    ]
    h.report.mockResolvedValue(report)
    // Registered accounts without usage, and deleted registrations with
    // history, must both remain reachable in the same filter.
    h.facets.mockResolvedValue({
      folders: [],
      agents: ["claude_code", "custom:retired-reviewer"],
      models: [],
      data_start: null,
      data_end: null,
    })
  })

  it("includes configured custom accounts and submits their exact IDs", async () => {
    const user = userEvent.setup()
    render(page())
    await waitFor(() => expect(h.report).toHaveBeenCalled())
    await user.click(
      await screen.findByRole("button", {
        name: en.TokenUsage.agentFilter,
        expanded: false,
      })
    )
    const menu = within(screen.getByRole("dialog"))
    expect(menu.getByRole("button", { name: "Codex" })).toBeTruthy()
    expect(menu.getByRole("button", { name: "Claude Code 2" })).toBeTruthy()
    expect(menu.getByRole("button", { name: "Retired Reviewer" })).toBeTruthy()
    expect(menu.queryByRole("button", { name: "Disabled account" })).toBeNull()
    await user.click(menu.getByRole("button", { name: "Review account" }))
    await waitFor(() =>
      expect(h.report).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentTypes: ["custom:claude-code-3"] })
      )
    )
    expect(h.facets).toHaveBeenCalledTimes(1)
    expect(h.status).toHaveBeenCalledTimes(1)
  })

  it("does not show a previous filter's totals or let a late reply replace a newer one", async () => {
    const user = userEvent.setup()
    render(page())
    await user.click(
      await screen.findByRole("button", {
        name: en.TokenUsage.agentFilter,
        expanded: false,
      })
    )
    const menu = within(screen.getByRole("dialog"))
    let resolveFirst!: (value: TokenUsageReport) => void
    h.report.mockReturnValueOnce(
      new Promise((resolve) => (resolveFirst = resolve))
    )
    await user.click(menu.getByRole("button", { name: "Review account" }))
    expect(screen.queryByText(en.TokenUsage.tileTotal)).not.toBeInTheDocument()

    h.report.mockResolvedValueOnce({
      ...report,
      totals: { ...report.totals, total_tokens: 731 },
    })
    await user.click(menu.getByRole("button", { name: "Codex" }))
    expect(await screen.findByText("731")).toBeInTheDocument()
    await act(async () => resolveFirst(report))
    expect(screen.getByText("731")).toBeInTheDocument()
    expect(h.facets).toHaveBeenCalledTimes(1)
    expect(h.status).toHaveBeenCalledTimes(1)
  })

  it("updates custom names while open and keeps a selection after its registration disappears", async () => {
    const user = userEvent.setup()
    const view = render(page())
    await user.click(
      await screen.findByRole("button", {
        name: en.TokenUsage.agentFilter,
        expanded: false,
      })
    )
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Review account",
      })
    )
    await waitFor(() =>
      expect(h.report).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentTypes: ["custom:claude-code-3"] })
      )
    )
    h.agents = h.agents.map((agent) =>
      agent.agent_type === "custom:claude-code-3"
        ? { ...agent, name: "Renamed account" }
        : agent
    )
    view.rerender(page())
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Renamed account",
      })
    ).toHaveAttribute("aria-pressed", "true")
    h.agents = h.agents.filter(
      (agent) => agent.agent_type !== "custom:claude-code-3"
    )
    view.rerender(page())
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Claude Code 3",
      })
    ).toHaveAttribute("aria-pressed", "true")
  })

  it("refreshes the rendered agent breakdown after a registration is renamed", async () => {
    h.report.mockResolvedValue({
      ...report,
      by_agent: [
        {
          ...report.totals,
          key: "custom:claude-code-3",
          label: "custom:claude-code-3",
        },
      ],
    })
    const user = userEvent.setup()
    const view = render(page())
    await user.click(
      await screen.findByRole("button", { name: en.TokenUsage.byAgentTitle })
    )
    expect(await screen.findByText("Review account")).toBeInTheDocument()

    h.agents = h.agents.map((agent) =>
      agent.agent_type === "custom:claude-code-3"
        ? { ...agent, name: "Renamed reviewer" }
        : agent
    )
    view.rerender(page())
    expect(screen.getByText("Renamed reviewer")).toBeInTheDocument()
    expect(screen.queryByText("Review account")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Renamed reviewer/ }))
    await waitFor(() =>
      expect(h.report).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentTypes: ["custom:claude-code-3"] })
      )
    )
  })
})

describe("Token Usage time range", () => {
  const syncResult = {
    sync_id: "local",
    scanned: 1,
    synced: 1,
    skipped: 0,
    failed: 0,
    lost: 0,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    h.handlers.clear()
    h.agents = []
    h.staleConversations = 0
    h.report.mockResolvedValue(report)
    h.facets.mockResolvedValue({
      folders: [],
      agents: [],
      models: [],
      data_start: null,
      data_end: null,
    })
    // Only the clock is faked — timers stay real so testing-library's
    // polling and the mocked promises run normally.
    vi.useFakeTimers({ toFake: ["Date"] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("renders the report before slow facets and status", async () => {
    h.facets.mockReturnValueOnce(new Promise(() => {}))
    h.status.mockReturnValueOnce(new Promise(() => {}))
    render(page())
    expect(await screen.findByText(en.TokenUsage.tileTotal)).toBeInTheDocument()
    expect(h.sync).not.toHaveBeenCalled()
  })

  it("keeps the report and recovers metadata after a failed facets request", async () => {
    h.facets.mockRejectedValueOnce(new Error("facets failed"))
    render(page())
    expect(await screen.findByText(/facets failed/)).toBeInTheDocument()
    expect(screen.getByText(en.TokenUsage.tileTotal)).toBeInTheDocument()

    await act(async () => {
      h.handlers.get("conversations://bulk-changed")!({})
    })
    expect(screen.queryByText(/facets failed/)).not.toBeInTheDocument()
    expect(h.facets).toHaveBeenCalledTimes(2)
    expect(h.status).toHaveBeenCalledTimes(2)
    expect(h.report).toHaveBeenCalledTimes(2)
  })

  it("refreshes on command completion and ignores its delayed broadcast only", async () => {
    h.staleConversations = 1
    h.sync.mockResolvedValueOnce(syncResult)
    render(page())
    await waitFor(() => expect(h.report).toHaveBeenCalledTimes(2))

    const progress = h.handlers.get("token-usage-sync://progress")!
    act(() => progress({ done: 1, total: 2, current_title: "late progress" }))
    expect(screen.getByText("late progress")).toBeInTheDocument()
    await act(async () => {
      progress({ result: syncResult })
    })
    expect(screen.queryByText("late progress")).not.toBeInTheDocument()
    expect(h.report).toHaveBeenCalledTimes(2)
    expect(h.facets).toHaveBeenCalledTimes(2)
    expect(h.status).toHaveBeenCalledTimes(2)

    await act(async () => {
      progress({ result: { ...syncResult, sync_id: "other-window" } })
    })
    expect(h.report).toHaveBeenCalledTimes(3)
    expect(h.facets).toHaveBeenCalledTimes(3)
    expect(h.status).toHaveBeenCalledTimes(3)
    expect(h.sync).toHaveBeenCalledTimes(1)
  })

  it("silently catches up after import without retrying failed rows", async () => {
    render(page())
    await waitFor(() => expect(h.report).toHaveBeenCalledTimes(1))
    h.staleConversations = 1
    h.sync.mockResolvedValueOnce({ ...syncResult, failed: 1 })
    await act(async () => {
      h.handlers.get("conversations://bulk-changed")!({})
    })
    await waitFor(() => expect(h.report).toHaveBeenCalledTimes(3))
    expect(h.sync).toHaveBeenCalledExactlyOnceWith("background")
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("reloads available facts once when a sync command fails", async () => {
    h.staleConversations = 1
    h.sync.mockRejectedValueOnce(new Error("sync failed"))
    render(page())
    await waitFor(() => expect(h.report).toHaveBeenCalledTimes(2))
    expect(toast.error).not.toHaveBeenCalled()
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(h.facets).toHaveBeenCalledTimes(2)
    expect(h.status).toHaveBeenCalledTimes(2)
  })

  it("opens on the last 24 hours, charted by the hour", async () => {
    vi.setSystemTime(new Date(2026, 7, 3, 13, 20))
    render(page())
    await waitFor(() =>
      expect(h.report).toHaveBeenLastCalledWith(
        expect.objectContaining({
          start: new Date(2026, 7, 2, 14).toISOString(),
          end: new Date(2026, 7, 3, 14).toISOString(),
          bucket: "hour",
        })
      )
    )
  })

  it("keeps the advanced window when a sync finishes after the hour rolls", async () => {
    // A sync broadcast that lands past the hour must move the window — and the
    // sync command resolving afterwards must not pull it back.
    h.staleConversations = 1
    let finishSync!: (r: typeof syncResult) => void
    h.sync.mockImplementation(
      () => new Promise((resolve) => (finishSync = resolve))
    )
    vi.setSystemTime(new Date(2026, 7, 3, 13, 59))
    render(page())
    // The page auto-syncs because the status reports stale conversations.
    await waitFor(() => expect(h.sync).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(h.handlers.has("token-usage-sync://progress")).toBe(true)
    )

    vi.setSystemTime(new Date(2026, 7, 3, 14, 1))
    act(() => {
      h.handlers.get("token-usage-sync://progress")!({
        done: 1,
        total: 1,
        current_title: null,
        result: syncResult,
      })
    })
    const advanced = expect.objectContaining({
      end: new Date(2026, 7, 3, 15).toISOString(),
    })
    await waitFor(() => expect(h.report).toHaveBeenLastCalledWith(advanced))

    await act(async () => {
      finishSync(syncResult)
    })
    await waitFor(() => expect(h.sync).toHaveBeenCalledTimes(1))
    expect(h.report).toHaveBeenCalledTimes(2)
    expect(h.facets).toHaveBeenCalledTimes(2)
    expect(h.status).toHaveBeenCalledTimes(2)
    // Every request issued after the clock moved targets the new window.
    const calls: string[] = h.report.mock.calls.map((c) => c[0].end)
    const last = calls[calls.length - 1]
    expect(last).toBe(new Date(2026, 7, 3, 15).toISOString())
    expect(calls).not.toContain(undefined)
    const afterAdvance = calls.slice(
      calls.indexOf(new Date(2026, 7, 3, 15).toISOString())
    )
    expect(afterAdvance.every((e) => e === last)).toBe(true)
  })
})

describe("Token Usage API list estimate", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.handlers.clear()
    h.staleConversations = 0
    h.agents = [
      { agent_type: "antigravity", name: "Antigravity", enabled: true },
    ]
    h.catalog = [
      {
        id: "google",
        name: "Google",
        npm: null,
        env: [],
        doc: null,
        auth_kind: "api",
        models: [
          {
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            reasoning: true,
            tool_call: true,
            context: 1_000_000,
            cost_in: 3,
            cost_out: 15,
            cost_cache_read: 0.15,
            cost_cache_write: null,
          },
        ],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        npm: null,
        env: [],
        doc: null,
        auth_kind: "api",
        models: [
          {
            id: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            reasoning: true,
            tool_call: true,
            context: 1_000_000,
            cost_in: 4,
            cost_out: 20,
            cost_cache_read: 0.2,
            cost_cache_write: 5,
          },
        ],
      },
    ]
    h.facets.mockResolvedValue({
      folders: [],
      agents: ["antigravity"],
      models: ["gemini-4-neon-xhigh", "claude-opus-5-5-medium"],
      data_start: null,
      data_end: null,
    })
    h.report.mockResolvedValue({
      ...report,
      totals: {
        ...report.totals,
        input_tokens: 2_000_000,
        output_tokens: 200_000,
        cache_creation_tokens: 0,
        cache_read_tokens: 10_000_000,
        total_tokens: 12_200_000,
        conversation_count: 2,
      },
      by_model: [
        {
          key: "gemini-4-neon-xhigh",
          label: "gemini-4-neon-xhigh",
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_creation_tokens: 0,
          cache_read_tokens: 10_000_000,
          total_tokens: 11_100_000,
          turn_count: 5,
          conversation_count: 1,
        },
        {
          key: "claude-opus-5-5-medium",
          label: "claude-opus-5-5-medium",
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 1_100_000,
          turn_count: 2,
          conversation_count: 1,
        },
      ],
    })
  })

  afterEach(() => {
    h.catalog = []
  })

  it("prices Antigravity effort-suffixed models in both hero and breakdown", async () => {
    const user = userEvent.setup()
    render(page())
    // gemini-4-neon: $3 + $1.50 + $1.50 = $6.00; claude-opus-5-5: $4 + $2 = $6.00 -> $12.00 total
    expect(await screen.findByText("≈ $12.00 API list")).toBeInTheDocument()

    await user.click(
      screen.getByRole("button", { name: en.TokenUsage.byModelTitle })
    )
    expect(screen.getByText("gemini-4-neon-xhigh")).toBeInTheDocument()
    expect(screen.getByText("claude-opus-5-5-medium")).toBeInTheDocument()
    expect(screen.getAllByText(/≈ \$6\.00 API list/)).toHaveLength(2)
  })
})

describe("Token Usage first-run empty state", () => {
  it("withholds the toolbar while status is still pending for a zero-token report", async () => {
    vi.clearAllMocks()
    h.agents = []
    h.facets.mockResolvedValue({
      folders: [],
      agents: [],
      models: [],
      data_start: null,
      data_end: null,
    })
    h.report.mockResolvedValue({
      ...report,
      totals: {
        ...report.totals,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
        turn_count: 0,
        conversation_count: 0,
        active_days: 0,
      },
    })
    let resolveStatus: ((value: unknown) => void) | null = null
    h.status.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve
        })
    )

    render(page())
    await waitFor(() => expect(h.report).toHaveBeenCalled())
    expect(
      screen.queryByRole("button", { name: en.TokenUsage.moreActions })
    ).toBeNull()

    await act(async () => {
      resolveStatus?.({
        total_conversations: 0,
        synced_conversations: 0,
        stale_conversations: 0,
        fact_rows: 0,
        last_synced_at: null,
        running: false,
      })
    })
    expect(
      await screen.findByText(en.TokenUsage.emptyTitle)
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: en.TokenUsage.moreActions })
    ).toBeNull()
  })
})
