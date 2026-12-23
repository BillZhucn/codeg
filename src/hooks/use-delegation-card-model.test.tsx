import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DelegationBinding } from "@/contexts/delegation-context"
import {
  resetDelegatedConversationStatusStore,
  useDelegatedConversationStatusStore,
} from "@/stores/delegated-conversation-status-store"
import { useDelegationCardModel } from "./use-delegation-card-model"

let mockBinding: DelegationBinding | undefined

vi.mock("@/hooks/use-delegated-sub-session", () => ({
  useDelegatedSubSession: () => ({
    binding: mockBinding,
    detail: null,
    loading: false,
    error: null,
  }),
}))

vi.mock("@/contexts/acp-connections-context", async () => {
  const actual = await vi.importActual<
    typeof import("@/contexts/acp-connections-context")
  >("@/contexts/acp-connections-context")
  return {
    ...actual,
    useConnectionStore: () => ({
      subscribeKey: () => () => {},
      getConnection: () => undefined,
      getConnectPending: () => undefined,
      getConnectError: () => undefined,
      getActiveKey: () => null,
      subscribeActiveKey: () => () => {},
    }),
  }
})

describe("useDelegationCardModel live child status reconciliation", () => {
  beforeEach(() => {
    resetDelegatedConversationStatusStore()
    mockBinding = {
      parentConnectionId: "p1",
      parentToolUseId: "pt-1",
      childConnectionId: "c1",
      childConversationId: 370,
      agentType: "codex",
      status: "err",
      errorCode: "canceled",
      settledAtSeq: 0,
      task: "Analyze upstream",
      taskId: "t-1",
      assistantId: null,
      assistantName: null,
      botUid: null,
    }
  })

  it("flips a canceled delegation card to running and ok without stale canceled errorCode", () => {
    const { result } = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-1",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        state: "output-available",
      })
    )

    expect(result.current.status).toBe("err")
    expect(result.current.errorCode).toBe("canceled")

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(370, "in_progress")
    })
    expect(result.current.status).toBe("running")
    expect(result.current.errorCode).toBeUndefined()

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(370, "pending_review")
    })
    expect(result.current.status).toBe("ok")
    expect(result.current.errorCode).toBeUndefined()
  })

  it("preserves a genuine failure errorCode when the child row settles as pending_review", () => {
    mockBinding = {
      ...mockBinding!,
      errorCode: "agent_error",
    }
    const { result } = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-1",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        state: "output-available",
      })
    )

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(370, "pending_review")
    })
    expect(result.current.status).toBe("err")
    expect(result.current.errorCode).toBe("agent_error")
  })

  it("settles a metadata-only failed card to ok after observing in_progress then pending_review", () => {
    mockBinding = undefined
    const { result } = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-meta-only",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "failed",
            child_conversation_id: 372,
          },
        },
        state: "output-available",
      })
    )

    expect(result.current.status).toBe("err")

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(372, "in_progress")
    })
    expect(result.current.status).toBe("running")

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(372, "pending_review")
    })
    expect(result.current.status).toBe("ok")
    expect(result.current.errorCode).toBeUndefined()
  })

  it("does not let an earlier in_progress history mask a newly mounted agent_error meta card", () => {
    mockBinding = undefined
    // Simulate original turn running and settling as pending_review BEFORE the
    // parent session (with persisted agent_error meta) is opened.
    useDelegatedConversationStatusStore
      .getState()
      .observeStatus(373, "in_progress")
    useDelegatedConversationStatusStore
      .getState()
      .observeStatus(373, "pending_review")

    const { result } = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-prior-fail",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "failed",
            child_conversation_id: 373,
            error_code: "agent_error",
          },
        },
        state: "output-available",
      })
    )

    expect(result.current.status).toBe("err")
    expect(result.current.errorCode).toBe("agent_error")
  })

  it("ignores live in_progress status once a summary is detached to a non-delegate root row", () => {
    mockBinding = undefined
    const detachedSummary = {
      id: 374,
      folder_id: 1,
      title: "Converted standalone",
      title_locked: false,
      agent_type: "codex" as const,
      status: "in_progress",
      kind: "regular" as const,
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 1,
      child_count: 0,
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
      pinned_at: null,
      parent_id: null,
    }
    useDelegatedConversationStatusStore
      .getState()
      .observeSummary(detachedSummary)

    const completedCard = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-detached-completed",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "completed",
            child_conversation_id: 374,
          },
        },
        state: "output-available",
      })
    )
    expect(completedCard.result.current.status).toBe("ok")

    const detachedCard = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-detached-err",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "failed",
            error_code: "detached",
            child_conversation_id: 374,
          },
        },
        state: "output-available",
      })
    )
    expect(detachedCard.result.current.status).toBe("err")
    expect(detachedCard.result.current.errorCode).toBe("detached")
  })

  it("ignores subsequent status events for standalone ids not yet present in byId", () => {
    mockBinding = undefined
    act(() => {
      useDelegatedConversationStatusStore.getState().observeStandalone(376)
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(376, "in_progress")
    })

    const { result } = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-standalone-unknown",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "completed",
            child_conversation_id: 376,
          },
        },
        state: "output-available",
      })
    )
    expect(result.current.status).toBe("ok")
  })

  it("ignores status-only updates after restart when replayed meta carries detached: true", () => {
    mockBinding = undefined
    const okCard = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-replayed-detached-ok",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "completed",
            detached: true,
            child_conversation_id: 377,
          },
        },
        state: "output-available",
      })
    )
    const errCard = renderHook(() =>
      useDelegationCardModel({
        parentToolUseId: "pt-replayed-detached-err",
        input: JSON.stringify({
          agent_type: "codex",
          task: "Analyze upstream",
        }),
        meta: {
          "codeg.delegation": {
            status: "failed",
            detached: true,
            child_conversation_id: 378,
          },
        },
        state: "output-available",
      })
    )

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(377, "in_progress")
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(378, "in_progress")
    })
    expect(okCard.result.current.status).toBe("ok")
    expect(errCard.result.current.status).toBe("err")

    act(() => {
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(377, "cancelled")
      useDelegatedConversationStatusStore
        .getState()
        .observeStatus(378, "pending_review")
    })
    expect(okCard.result.current.status).toBe("ok")
    expect(errCard.result.current.status).toBe("err")
  })
})
