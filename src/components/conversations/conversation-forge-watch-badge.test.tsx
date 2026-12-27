import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"

import enMessages from "@/i18n/messages/en.json"
import type { ForgeWatchChangedPayload, ForgeWatchSummary } from "@/lib/types"
import { FORGE_WATCH_CHANGED_EVENT } from "@/lib/types"

const listSessionForgeWatches = vi.fn<() => Promise<ForgeWatchSummary[]>>()
const cancelSessionForgeWatch = vi.fn<(id: string) => Promise<boolean>>()
const handlers = new Map<string, (payload: unknown) => void>()
const reconnectHandlers = new Set<() => void>()

vi.mock("@/lib/api", () => ({
  listSessionForgeWatches: () => listSessionForgeWatches(),
  cancelSessionForgeWatch: (id: string) => cancelSessionForgeWatch(id),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(() => handlers.delete(event))
  }),
  onTransportReconnect: vi.fn((handler: () => void) => {
    reconnectHandlers.add(handler)
    return () => {
      reconnectHandlers.delete(handler)
    }
  }),
}))

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

import { ConversationForgeWatchBadge } from "./conversation-forge-watch-badge"
import {
  hasActiveForgeWatch,
  resetForgeWatchStore,
  useForgeWatchStore,
} from "@/stores/forge-watch-store"

function makeWatch(
  overrides: Partial<ForgeWatchSummary> = {}
): ForgeWatchSummary {
  return {
    watch_id: "fw_1",
    conversation_id: 42,
    kind: "pull_request",
    provider: "github",
    server_host: "github.com",
    owner_repo: "BillZhucn/codeg",
    number_or_run_id: 80,
    url: "https://github.com/BillZhucn/codeg/pull/80",
    title: "Add forge watch",
    state: "watching",
    phase: "waiting_checks",
    checks_summary: "1/2 checks passed, 1 running",
    note: "merge when green",
    include_bot_comments: true,
    last_error: null,
    created_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T00:00:00Z",
    ...overrides,
  }
}

function renderBadge(conversationId: number | null = 42) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ConversationForgeWatchBadge conversationId={conversationId} />
    </NextIntlClientProvider>
  )
}

describe("ConversationForgeWatchBadge", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    handlers.clear()
    reconnectHandlers.clear()
    resetForgeWatchStore()
    listSessionForgeWatches.mockResolvedValue([])
    cancelSessionForgeWatch.mockResolvedValue(true)
  })

  it("renders nothing when conversationId is null or no active watches exist", async () => {
    const { container, rerender } = renderBadge(null)
    expect(container.firstChild).toBeNull()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ConversationForgeWatchBadge conversationId={42} />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(listSessionForgeWatches).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })

  it("renders a single PR watch badge and shows details in popover", async () => {
    listSessionForgeWatches.mockResolvedValue([
      makeWatch({ last_error: "rate limited" }),
    ])
    renderBadge(42)

    const trigger = await screen.findByRole("button", { name: "PR #80" })
    fireEvent.click(trigger)

    expect(await screen.findByText("BillZhucn/codeg#80")).toBeInTheDocument()
    const title = screen.getByText("Active watches for this session")
    expect(title).not.toHaveClass("mb-1.5")
    const popoverContent = title.closest("[data-slot='popover-content']")
    expect(popoverContent).toHaveClass("gap-1.5")
    expect(popoverContent).not.toHaveClass("gap-4")
    expect(screen.getByText(/merge when green/)).toBeInTheDocument()
    expect(screen.getByText(/rate limited/)).toBeInTheDocument()
  })

  it("renders a single Action watch badge and multiple watch count badge", async () => {
    listSessionForgeWatches.mockResolvedValue([
      makeWatch({
        watch_id: "fw_run",
        kind: "workflow_run",
        number_or_run_id: 1234,
        phase: "in_progress",
      }),
    ])
    const { unmount } = renderBadge(42)
    expect(
      await screen.findByRole("button", { name: "Run #1234" })
    ).toBeInTheDocument()
    unmount()

    listSessionForgeWatches.mockResolvedValue([
      makeWatch({ watch_id: "fw_1", number_or_run_id: 80 }),
      makeWatch({
        watch_id: "fw_2",
        kind: "workflow_run",
        number_or_run_id: 1234,
      }),
    ])
    renderBadge(42)
    expect(
      await screen.findByRole("button", { name: "2 watches" })
    ).toBeInTheDocument()
  })

  it("stops a watch optimistically and restores on failure", async () => {
    listSessionForgeWatches.mockResolvedValue([makeWatch()])
    renderBadge(42)

    fireEvent.click(await screen.findByRole("button", { name: "PR #80" }))
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Stop watching BillZhucn/codeg#80",
      })
    )

    await waitFor(() =>
      expect(cancelSessionForgeWatch).toHaveBeenCalledWith("fw_1")
    )
    expect(screen.queryByRole("button", { name: "PR #80" })).toBeNull()
    expect(hasActiveForgeWatch(42)).toBe(false)

    // Error rollback test
    listSessionForgeWatches.mockResolvedValue([makeWatch({ watch_id: "fw_2" })])
    cancelSessionForgeWatch.mockRejectedValueOnce(new Error("boom"))
    renderBadge(99)
    fireEvent.click(await screen.findByRole("button", { name: "PR #80" }))
    expect(hasActiveForgeWatch(99)).toBe(true)
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Stop watching BillZhucn/codeg#80",
      })
    )
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(
      await screen.findByRole("button", { name: "PR #80" })
    ).toBeInTheDocument()
    expect(hasActiveForgeWatch(99)).toBe(true)
  })

  it("updates live on forge-watch://changed events", async () => {
    renderBadge(42)
    await waitFor(() =>
      expect(handlers.has(FORGE_WATCH_CHANGED_EVENT)).toBe(true)
    )

    const emit = handlers.get(FORGE_WATCH_CHANGED_EVENT)
    act(() => {
      emit?.({
        conversation_id: 42,
        watches: [makeWatch({ number_or_run_id: 99 })],
      } satisfies ForgeWatchChangedPayload)
    })

    expect(
      await screen.findByRole("button", { name: "PR #99" })
    ).toBeInTheDocument()

    act(() => {
      emit?.({
        conversation_id: 77,
        watches: [makeWatch({ conversation_id: 77, number_or_run_id: 100 })],
      } satisfies ForgeWatchChangedPayload)
    })
    expect(screen.queryByRole("button", { name: "PR #100" })).toBeNull()
  })

  it("does not enable notification suppression when forge watch is disabled in settings", async () => {
    useForgeWatchStore.getState().setEnabled(false)
    listSessionForgeWatches.mockResolvedValue([makeWatch()])
    renderBadge(42)

    expect(
      await screen.findByRole("button", { name: "PR #80" })
    ).toBeInTheDocument()
    expect(hasActiveForgeWatch(42)).toBe(false)

    act(() => {
      useForgeWatchStore.getState().setEnabled(true)
    })
    expect(hasActiveForgeWatch(42)).toBe(true)
  })

  it("refreshes watches and reconciles store on transport reconnect", async () => {
    listSessionForgeWatches.mockResolvedValueOnce([makeWatch()])
    renderBadge(42)

    expect(
      await screen.findByRole("button", { name: "PR #80" })
    ).toBeInTheDocument()
    expect(hasActiveForgeWatch(42)).toBe(true)

    listSessionForgeWatches.mockResolvedValueOnce([])
    act(() => {
      for (const cb of reconnectHandlers) cb()
    })

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "PR #80" })).toBeNull()
    )
    expect(hasActiveForgeWatch(42)).toBe(false)
  })
})
