/**
 * Self-healing of the runtime session for flaky / remote links:
 *
 * - A send that never went out (no connection by the time it got there) must
 *   not leave the session `awaiting_persist`: the queue's auto-flush is gated
 *   on it, and every later message would only ever queue.
 * - Removing a session must only unmap the agent session id it still owns: a
 *   remounted view keyed by the row id can claim the same id first.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/transport", async () =>
  (await import("@/lib/extensions/mock-transport")).mockTransportModule()
)

import { createMockTransport } from "@/lib/extensions/mock-transport"
import type { MessageTurn } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const CID = 7

function turn(id: string, text: string): MessageTurn {
  return {
    id,
    role: "user",
    blocks: [{ type: "text", text }],
    timestamp: "2026-12-12T09:00:00.000Z",
  }
}

function actions() {
  return useConversationRuntimeStore.getState().actions
}

function session(id = CID) {
  return useConversationRuntimeStore.getState().byConversationId.get(id)
}

beforeEach(() => {
  createMockTransport()
  resetConversationRuntimeStore()
})

afterEach(() => {
  resetConversationRuntimeStore()
})

describe("MARK_OPTIMISTIC_UNSENT", () => {
  it("settles awaiting_persist once the only optimistic turn never went out", () => {
    const sent = turn("t-1", "hello")
    actions().appendOptimisticTurn(CID, sent, sent.id)
    actions().setSyncState(CID, "awaiting_persist")

    actions().markOptimisticUnsent(CID, sent.id)

    expect(session()?.unsentOptimisticIds).toEqual([sent.id])
    expect(session()?.syncState).toBe("idle")
  })

  it("stays awaiting_persist while another optimistic turn is still in flight", () => {
    const first = turn("t-1", "first")
    const second = turn("t-2", "second")
    actions().appendOptimisticTurn(CID, first, first.id)
    actions().appendOptimisticTurn(CID, second, second.id)
    actions().setSyncState(CID, "awaiting_persist")

    actions().markOptimisticUnsent(CID, first.id)

    expect(session()?.syncState).toBe("awaiting_persist")

    actions().markOptimisticUnsent(CID, second.id)

    expect(session()?.syncState).toBe("idle")
  })

  it("does not record the same id twice", () => {
    const sent = turn("t-1", "hello")
    actions().appendOptimisticTurn(CID, sent, sent.id)

    actions().markOptimisticUnsent(CID, sent.id)
    actions().markOptimisticUnsent(CID, sent.id)

    expect(session()?.unsentOptimisticIds).toEqual([sent.id])
  })
})

describe("REMOVE_CONVERSATION external id index", () => {
  it("keeps the mapping a newer session claimed for the same agent session", () => {
    const VIRTUAL = -101
    const ROW = 55
    actions().setExternalId(VIRTUAL, "sess-1")
    // A view remounted on the row id claims the same agent session ...
    actions().setExternalId(ROW, "sess-1")
    // ... before the departing virtual session is released.
    actions().removeConversation(VIRTUAL)

    const index =
      useConversationRuntimeStore.getState().conversationIdByExternalId
    expect(index.get("sess-1")).toBe(ROW)
    expect(session(VIRTUAL)).toBeUndefined()
  })

  it("still unmaps an id the removed session owns", () => {
    actions().setExternalId(CID, "sess-2")

    actions().removeConversation(CID)

    const index =
      useConversationRuntimeStore.getState().conversationIdByExternalId
    expect(index.has("sess-2")).toBe(false)
  })
})
