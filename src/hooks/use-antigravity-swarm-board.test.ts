import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { AntigravitySwarmBoard } from "@/lib/types"
import { useAntigravitySwarmBoard } from "./use-antigravity-swarm-board"

const { mockGetBoard } = vi.hoisted(() => ({
  mockGetBoard:
    vi.fn<
      (
        sessionId: string,
        postsLimit?: number
      ) => Promise<AntigravitySwarmBoard | null>
    >(),
}))

vi.mock("@/lib/api", () => ({
  getAntigravitySwarmBoard: (sessionId: string, postsLimit?: number) =>
    mockGetBoard(sessionId, postsLimit),
}))

function boardWithWorkingMember(): AntigravitySwarmBoard {
  return {
    swarm_id: "sw-1",
    title: "Live Swarm",
    created_at: null,
    backend: "file",
    members: [
      {
        name: "worker-a",
        conversation_id: "22222222-2222-2222-2222-222222222222",
        role: "worker",
        added_by: "coordinator",
        status: "working",
        phase: "RUNNING",
        desired_state: "RUNNING",
        wake_mode: "working",
        model: "gemini-4-neon",
        workspace_mode: "share",
        killed: false,
        last_read_seq: 1,
        wait_since: null,
      },
    ],
    plan: null,
    posts: [],
    total_posts: 0,
  }
}

beforeEach(() => {
  mockGetBoard.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("useAntigravitySwarmBoard", () => {
  it("keeps the in-flight liveHint fetch when liveHint returns false before resolving", async () => {
    vi.useFakeTimers()
    let resolveSecond!: (value: AntigravitySwarmBoard | null) => void
    const secondPromise = new Promise<AntigravitySwarmBoard | null>((res) => {
      resolveSecond = res
    })

    mockGetBoard
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(secondPromise)
      .mockResolvedValue(boardWithWorkingMember())

    const { result, rerender } = renderHook(
      ({ liveHint }: { liveHint: boolean }) =>
        useAntigravitySwarmBoard({
          sessionId: "sess-1",
          active: true,
          liveHint,
          postsLimit: 0,
        }),
      { initialProps: { liveHint: false } }
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.board).toBeNull()

    rerender({ liveHint: true })
    expect(mockGetBoard).toHaveBeenCalledTimes(2)

    rerender({ liveHint: false })

    await act(async () => {
      resolveSecond(boardWithWorkingMember())
      await secondPromise
    })

    expect(result.current.board?.members).toHaveLength(1)
    expect(result.current.board?.members[0]?.status).toBe("working")

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100)
    })
    expect(mockGetBoard.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it("formats plain object AppCommandError values via toErrorMessage instead of [object Object]", async () => {
    mockGetBoard.mockRejectedValueOnce({
      code: "io_error",
      message: "board read failed",
    })

    const { result } = renderHook(() =>
      useAntigravitySwarmBoard({
        sessionId: "sess-obj-err",
        active: true,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(result.current.error).toBe("board read failed")
  })
})
