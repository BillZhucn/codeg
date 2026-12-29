import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"

import { useSearchJump } from "./use-search-jump"
import {
  requestSearchJump,
  useSearchJumpStore,
} from "@/stores/search-jump-store"
import type { MessageScrollContextValue } from "./message-scroll-context"
import type { MessageTurn, SearchTurnMatch } from "@/lib/types"

vi.mock("sonner", () => ({ toast: { info: vi.fn() } }))

const match: SearchTurnMatch = {
  turn_id: "same",
  turn_index: 3,
  role: "assistant",
  quality: 2,
  excerpt: "test",
}
function options() {
  const scrollToIndex = vi.fn()
  return {
    conversationId: -1,
    dbId: 11,
    ready: true,
    offset: 0,
    scrollApiRef: {
      current: { scrollToIndex } as unknown as MessageScrollContextValue,
    },
    loadOlderTurnsThrough: vi.fn(async () => true),
    items: [
      {
        key: "user",
        sourceTurns: [{ role: "user", id: "same" }] as MessageTurn[],
      },
      {
        key: "reply",
        sourceTurns: [
          { role: "assistant", id: "first" },
          { role: "assistant", id: "local", source_turn_id: "same" },
        ] as MessageTurn[],
      },
    ],
  }
}
afterEach(() => {
  requestSearchJump(0, undefined, "")
  vi.clearAllMocks()
})

describe("search result navigation", () => {
  it("waits for the target tab, loads the absolute turn, and highlights a merged assistant row", async () => {
    const opts = options()
    requestSearchJump(11, match, "missing")
    const { result, rerender } = renderHook((props) => useSearchJump(props), {
      initialProps: { ...opts, ready: false, offset: 40 },
    })
    expect(opts.loadOlderTurnsThrough).not.toHaveBeenCalled()
    rerender({ ...opts, offset: 40 })
    expect(opts.loadOlderTurnsThrough).toHaveBeenCalledWith(-1, 3)
    expect(opts.scrollApiRef.current.scrollToIndex).not.toHaveBeenCalled()
    rerender(opts)
    await waitFor(() => expect(result.current).toBe("reply"))
    expect(opts.scrollApiRef.current.scrollToIndex).toHaveBeenCalledWith(1, {
      align: "start",
      smooth: false,
    })
    expect(useSearchJumpStore.getState().target).toBeNull()
  })
  it("does not jump in a different tab or guess when the original turn is gone", async () => {
    const opts = options()
    requestSearchJump(22, match, "gone")
    const { rerender } = renderHook((props) => useSearchJump(props), {
      initialProps: opts,
    })
    expect(useSearchJumpStore.getState().target?.conversationId).toBe(22)
    rerender({ ...opts, dbId: 22, items: opts.items.slice(0, 1) })
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("gone"))
    expect(opts.scrollApiRef.current.scrollToIndex).not.toHaveBeenCalled()
  })
  it("ignores an obsolete paging failure after a newer selection", async () => {
    const opts = options()
    let resolve!: (ok: boolean) => void
    opts.loadOlderTurnsThrough.mockImplementation(
      () =>
        new Promise<boolean>((r) => {
          resolve = r
        })
    )
    requestSearchJump(11, match, "obsolete")
    renderHook(() => useSearchJump({ ...opts, offset: 40 }))
    await act(async () => {
      requestSearchJump(22, match, "new")
      resolve(false)
    })
    expect(useSearchJumpStore.getState().target?.conversationId).toBe(22)
    expect(toast.info).not.toHaveBeenCalled()
  })
})
