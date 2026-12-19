import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { AntigravityTeamworkBoard } from "@/lib/types"
import { useAntigravityTeamworkBoard } from "./use-antigravity-teamwork-board"

const { mockGetTeamworkBoard } = vi.hoisted(() => ({
  mockGetTeamworkBoard:
    vi.fn<
      (
        sessionId: string,
        includeDocs?: boolean
      ) => Promise<AntigravityTeamworkBoard | null>
    >(),
}))

vi.mock("@/lib/api", () => ({
  getAntigravityTeamworkBoard: (sessionId: string, includeDocs?: boolean) =>
    mockGetTeamworkBoard(sessionId, includeDocs),
}))

function activeBoard(): AntigravityTeamworkBoard {
  return {
    runs: [
      {
        sentinel_id: "10000002-0000-4000-8000-000000000002",
        title: "Sample App Design Proposal",
        mission: "Analyze repos and draft proposal",
        phase: "running",
        route: "General (teamwork_orchestrator)",
        verdict: null,
        created_at: "2026-12-19T10:02:43Z",
        updated_at: "2026-12-19T10:20:00Z",
        delivered_files: [],
        members: [
          {
            conversation_id: "10000002-0000-4000-8000-000000000002",
            parent_conversation_id: "10000001-0000-4000-8000-000000000001",
            tier: "sentinel",
            agent_name: "teamwork",
            role: "Sentinel",
            status: "waiting",
            status_detail: null,
            milestone: null,
            owned_files: null,
            step_count: 26,
            last_modified_time: "2026-12-19T10:20:00Z",
          },
          {
            conversation_id: "10000005-0000-4000-8000-000000000005",
            parent_conversation_id: "10000004-0000-4000-8000-000000000004",
            tier: "peer",
            agent_name: "teamwork_spec_miner",
            role: "Spec Miner",
            status: "working",
            status_detail: "In Progress",
            milestone: null,
            owned_files: "SPEC.md",
            step_count: 42,
            last_modified_time: "2026-12-19T10:20:00Z",
          },
        ],
        documents: [],
      },
    ],
  }
}

beforeEach(() => {
  mockGetTeamworkBoard.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("useAntigravityTeamworkBoard", () => {
  it("keeps polling while a teamwork run is active and passes includeDocs", async () => {
    vi.useFakeTimers()
    mockGetTeamworkBoard.mockResolvedValue(activeBoard())

    const { result } = renderHook(() =>
      useAntigravityTeamworkBoard({
        sessionId: "10000001-0000-4000-8000-000000000001",
        active: true,
        includeDocs: true,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetTeamworkBoard).toHaveBeenCalledWith(
      "10000001-0000-4000-8000-000000000001",
      true
    )
    expect(result.current.board?.runs[0]?.members).toHaveLength(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100)
    })
    expect(mockGetTeamworkBoard.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it("formats AppCommandError objects cleanly via toErrorMessage", async () => {
    mockGetTeamworkBoard.mockRejectedValueOnce({
      code: "io_error",
      message: "teamwork state unreadable",
    })

    const { result } = renderHook(() =>
      useAntigravityTeamworkBoard({
        sessionId: "sess-err",
        active: true,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(result.current.error).toBe("teamwork state unreadable")
  })

  it("keeps polling when tracking a fallback memberConversationId before board files appear on disk", async () => {
    vi.useFakeTimers()
    mockGetTeamworkBoard
      .mockResolvedValueOnce(null)
      .mockResolvedValue(activeBoard())

    const { result } = renderHook(() =>
      useAntigravityTeamworkBoard({
        sessionId: "10000001-0000-4000-8000-000000000001",
        active: true,
        liveHint: false,
        memberConversationId: "10000002-0000-4000-8000-000000000002",
      })
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.board).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100)
    })
    expect(mockGetTeamworkBoard.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(result.current.board?.runs[0]?.sentinel_id).toBe(
      "10000002-0000-4000-8000-000000000002"
    )
  })

  it("does not keep polling an absent board when awaitUnmatchedMember is false", async () => {
    vi.useFakeTimers()
    mockGetTeamworkBoard.mockResolvedValue(null)

    const { result } = renderHook(() =>
      useAntigravityTeamworkBoard({
        sessionId: "99999999-9999-4999-8999-999999999999",
        active: true,
        liveHint: false,
        memberConversationId: "99999999-9999-4999-8999-999999999999",
        awaitUnmatchedMember: false,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.board).toBeNull()
    expect(mockGetTeamworkBoard).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000)
    })
    expect(mockGetTeamworkBoard).toHaveBeenCalledTimes(1)
  })
})
