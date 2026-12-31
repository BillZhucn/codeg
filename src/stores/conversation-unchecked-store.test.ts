import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const backend = vi.hoisted(() => ({
  id: null as number | null,
  address: "",
  relay: false,
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => backend.id,
  getServerBaseUrl: () => backend.address,
}))
vi.mock("@/lib/relay/embedded", () => ({
  isRelayEmbedded: () => backend.relay,
}))
import {
  followStoredUncheckedResults,
  getUncheckedStatusMutationSeq,
  resetConversationUncheckedStore,
  setUncheckedAttendancePredicate,
  setUnknownConversationResolver,
  uncheckedStorageKey,
  useConversationUncheckedStore,
} from "./conversation-unchecked-store"
import type { DbConversationSummary } from "@/lib/types"

function makeSummary(
  id: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "pending_review",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-12-19T10:00:00.000Z",
    updated_at: "2026-12-19T10:00:00.000Z",
    pinned_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  backend.id = null
  backend.address = ""
  backend.relay = false
  localStorage.clear()
  resetConversationUncheckedStore({ clearPredicate: true })
})

afterEach(() => {
  localStorage.clear()
  resetConversationUncheckedStore({ clearPredicate: true, clearResolver: true })
})

describe("conversation-unchecked-store", () => {
  it("marks in_progress -> pending_review and in_progress -> cancelled as unchecked when unattended", () => {
    const store = useConversationUncheckedStore.getState()
    store.observeConversationUpsert(makeSummary(1, { status: "in_progress" }))
    store.observeConversationUpsert(makeSummary(2, { status: "in_progress" }))

    store.observeStatusTransition(1, "pending_review")
    store.observeStatusTransition(2, "cancelled")

    const ids = useConversationUncheckedStore.getState().uncheckedIds
    expect(ids.has(1)).toBe(true)
    expect(ids.has(2)).toBe(true)
    expect(
      JSON.parse(localStorage.getItem(uncheckedStorageKey()) ?? "[]")
    ).toEqual([1, 2])
  })

  it("does not mark finished runs when the conversation is actively attended", () => {
    const attended = new Set([10])
    setUncheckedAttendancePredicate((id) => attended.has(id))

    const store = useConversationUncheckedStore.getState()
    store.observeConversationUpsert(makeSummary(10, { status: "in_progress" }))
    store.observeStatusTransition(10, "pending_review")

    expect(useConversationUncheckedStore.getState().uncheckedIds.size).toBe(0)
  })

  it("ignores delegate, personal, and loop kinds and cold-start settled snapshot rows", () => {
    const store = useConversationUncheckedStore.getState()
    store.observeSnapshot([
      makeSummary(1, { status: "pending_review", kind: "regular" }),
      makeSummary(2, { status: "in_progress", kind: "delegate" }),
      makeSummary(3, { status: "in_progress", kind: "personal" }),
      makeSummary(4, { status: "in_progress", kind: "loop" }),
      makeSummary(5, { status: "in_progress", kind: "ask" }),
    ])

    store.observeStatusTransition(2, "pending_review")
    store.observeStatusTransition(3, "pending_review")
    store.observeStatusTransition(4, "pending_review")
    store.observeStatusTransition(5, "pending_review")

    const ids = useConversationUncheckedStore.getState().uncheckedIds
    expect(Array.from(ids)).toEqual([5])
  })

  it("marks reconnect snapshot transitions where a previously running session settled", () => {
    const store = useConversationUncheckedStore.getState()
    store.observeSnapshot([
      makeSummary(20, { status: "in_progress", kind: "regular" }),
    ])
    store.observeSnapshot([
      makeSummary(20, { status: "pending_review", kind: "regular" }),
      makeSummary(21, { status: "pending_review", kind: "regular" }),
    ])

    expect(
      Array.from(useConversationUncheckedStore.getState().uncheckedIds)
    ).toEqual([20])
  })

  it("does not prune absent child ids on root-only snapshots", () => {
    const store = useConversationUncheckedStore.getState()
    store.observeConversationUpsert(
      makeSummary(99, { status: "in_progress", kind: "ask", parent_id: 1 })
    )
    store.observeStatusTransition(99, "pending_review")
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(99)).toBe(
      true
    )

    store.observeSnapshot([makeSummary(1, { status: "pending_review" })])
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(99)).toBe(
      true
    )
  })

  it("clears unchecked state on markChecked, restart, completed, manual status change, and removal", () => {
    const store = useConversationUncheckedStore.getState()
    for (const id of [1, 2, 3, 4, 5]) {
      store.observeConversationUpsert(
        makeSummary(id, { status: "in_progress" })
      )
      store.observeStatusTransition(id, "pending_review")
    }

    store.markChecked(1)
    store.observeStatusTransition(2, "in_progress")
    store.observeStatusTransition(3, "completed")
    store.markManualStatusChange(4, "pending_review")
    store.observeStatusTransition(4, "pending_review", {
      previousStatus: "in_progress",
    })
    store.observeConversationRemoved(5)

    expect(useConversationUncheckedStore.getState().uncheckedIds.size).toBe(0)
  })

  it("ignores backend echo after manual status change from in_progress", () => {
    const store = useConversationUncheckedStore.getState()
    store.observeConversationUpsert(makeSummary(7, { status: "in_progress" }))
    store.markManualStatusChange(7, "cancelled")
    store.observeStatusTransition(7, "cancelled")

    expect(useConversationUncheckedStore.getState().uncheckedIds.has(7)).toBe(
      false
    )
  })

  it("keeps checked results apart when the same remote ID changes address", () => {
    expect(uncheckedStorageKey()).toBe("workspace:unchecked-results:v1:local")
    backend.id = 7
    backend.address = "https://example.test/one"
    const key = uncheckedStorageKey()
    localStorage.setItem("workspace:unchecked-results:v1:remote-7", "[10]")
    localStorage.setItem(key, "[11]")
    backend.address = "https://example.test/two"
    expect(uncheckedStorageKey()).not.toBe(key)
    const store = useConversationUncheckedStore.getState()
    store.hydrate()
    followStoredUncheckedResults(
      new StorageEvent("storage", { key, newValue: "[12]" })
    )
    expect(useConversationUncheckedStore.getState().uncheckedIds.size).toBe(0)
    backend.address = "https://example.test/one"
    store.hydrate()
    expect([...useConversationUncheckedStore.getState().uncheckedIds]).toEqual([
      11,
    ])
    expect(
      localStorage.getItem("workspace:unchecked-results:v1:remote-7")
    ).toBe("[10]")
  })

  it.each([
    "not a URL",
    "https://account:secret@example.test",
    "https://example.test?token=secret",
    "https://example.test/#secret",
  ])("keeps unverified remote endpoints in memory only (%s)", (address) => {
    backend.id = 7
    backend.address = address
    expect(uncheckedStorageKey()).toBe("")
    const store = useConversationUncheckedStore.getState()
    store.observeConversationUpsert(makeSummary(8, { status: "in_progress" }))
    store.observeStatusTransition(8, "pending_review")
    expect([...useConversationUncheckedStore.getState().uncheckedIds]).toEqual([
      8,
    ])
    expect(localStorage.length).toBe(0)
  })

  it("keeps embedded relay results in memory without touching a shared origin", () => {
    backend.relay = true
    const local = "workspace:unchecked-results:v1:local"
    localStorage.setItem(local, "[77]")
    const store = useConversationUncheckedStore.getState()
    store.hydrate()
    expect([...useConversationUncheckedStore.getState().uncheckedIds]).toEqual(
      []
    )
    store.observeConversationUpsert(makeSummary(11, { status: "in_progress" }))
    store.observeStatusTransition(11, "pending_review")
    followStoredUncheckedResults(
      new StorageEvent("storage", { key: local, newValue: "[88]" })
    )
    expect([...useConversationUncheckedStore.getState().uncheckedIds]).toEqual([
      11,
    ])
    store.markChecked(11)
    expect(localStorage.length).toBe(1)
    expect(localStorage.getItem(local)).toBe("[77]")
  })

  it("hydrates from localStorage and syncs via StorageEvent", () => {
    const key = uncheckedStorageKey()
    localStorage.setItem(key, JSON.stringify([11, 22, -5, "bad", 11]))
    useConversationUncheckedStore.getState().hydrate()

    expect(
      Array.from(useConversationUncheckedStore.getState().uncheckedIds)
    ).toEqual([11, 22])

    followStoredUncheckedResults(
      new StorageEvent("storage", {
        key,
        newValue: JSON.stringify([33]),
      })
    )
    expect(
      Array.from(useConversationUncheckedStore.getState().uncheckedIds)
    ).toEqual([33])

    // Ignore unrelated storage keys.
    const before = useConversationUncheckedStore.getState().uncheckedIds
    followStoredUncheckedResults(
      new StorageEvent("storage", {
        key: "other-key",
        newValue: JSON.stringify([99]),
      })
    )
    expect(useConversationUncheckedStore.getState().uncheckedIds).toBe(before)
  })

  it("ignores stale snapshot statuses for ids mutated after snapshotSeq", () => {
    const store = useConversationUncheckedStore.getState()
    const snapshotSeq = getUncheckedStatusMutationSeq()

    // Live child run finishes while a snapshot request is in flight.
    store.observeConversationUpsert(
      makeSummary(77, { status: "in_progress", kind: "ask", parent_id: 1 })
    )
    store.observeStatusTransition(77, "pending_review")
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(77)).toBe(
      true
    )

    // The older snapshot still reports 77 as in_progress; it must not clear 77.
    store.observeSnapshot(
      [
        makeSummary(77, { status: "in_progress", kind: "ask", parent_id: 1 }),
        makeSummary(78, { status: "in_progress", kind: "ask", parent_id: 1 }),
      ],
      { snapshotSeq }
    )
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(77)).toBe(
      true
    )

    // A later transition on 78 (which had no live mutation) still works.
    store.observeStatusTransition(78, "pending_review")
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(78)).toBe(
      true
    )
  })

  it("retains unknown-kind finished transitions until metadata resolves", () => {
    const requested: number[] = []
    setUnknownConversationResolver((id) => requested.push(id))

    const store = useConversationUncheckedStore.getState()
    // Simulate cross-client status events for unexpanded children:
    // 201 = ask (should mark unchecked), 202 = delegate (drop), 203 = absent
    // (drop), 204 = ask checked before metadata arrives (must stay cleared),
    // 205 = ask resolved via observeSnapshot with an older snapshotSeq.
    for (const id of [201, 202, 203, 204]) {
      store.observeStatusTransition(id, "in_progress")
      store.observeStatusTransition(id, "pending_review")
    }
    const seqBefore205Snapshot = getUncheckedStatusMutationSeq()
    store.observeStatusTransition(205, "in_progress")
    store.observeStatusTransition(205, "pending_review")

    expect(requested).toEqual([
      201, 201, 202, 202, 203, 203, 204, 204, 205, 205,
    ])
    expect(useConversationUncheckedStore.getState().uncheckedIds.size).toBe(0)

    store.markChecked(204)

    store.observeConversationKinds(
      [
        makeSummary(201, { kind: "ask", parent_id: 1 }),
        makeSummary(202, { kind: "delegate", parent_id: 1 }),
        makeSummary(204, { kind: "ask", parent_id: 1 }),
      ],
      [203]
    )
    store.observeSnapshot(
      [makeSummary(205, { status: "in_progress", kind: "ask", parent_id: 1 })],
      { snapshotSeq: seqBefore205Snapshot }
    )

    expect(
      Array.from(useConversationUncheckedStore.getState().uncheckedIds)
    ).toEqual([201, 205])
  })
})
