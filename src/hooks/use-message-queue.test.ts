import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import {
  __retainedMessageQueueForTests,
  discardPersistedMessageQueue,
  discardRetainedMessageQueue,
  useMessageQueue,
} from "./use-message-queue"
import { enterRelayShell, leaveRelayShell } from "@/lib/relay/testing"
import type { PromptDraft } from "@/lib/types"

const mockTransportState = vi.hoisted(() => ({
  remoteId: null as number | null,
  serverBaseUrl: "http://localhost:3000",
}))

vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => mockTransportState.remoteId,
  getServerBaseUrl: () => mockTransportState.serverBaseUrl,
}))

function draft(text: string): PromptDraft {
  return { blocks: [{ type: "text", text }], displayText: text }
}

function texts(q: { draft: PromptDraft }[]): string[] {
  return q.map((item) => item.draft.displayText)
}

describe("useMessageQueue bounce FIFO ordering", () => {
  it("prioritizes a clicked item using its latest draft and mode without dropping new items", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), "plan", { adoptSendTimeMode: true })
    })
    const target = result.current.queue[1]
    act(() => {
      result.current.updateItem(target.id, draft("edited B"))
      result.current.enqueue(draft("C"), "agent")
      result.current.moveToFront(target.id)
    })
    expect(texts(result.current.queue)).toEqual(["edited B", "A", "C"])
    expect(result.current.queue[0]).toMatchObject({
      id: target.id,
      modeId: "plan",
      adoptSendTimeMode: true,
    })
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent).toEqual({
      ...target,
      draft: draft("edited B"),
    })
  })

  it("keeps the edit of an item that was sent before it was saved", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), "plan")
      result.current.enqueue(draft("B"), null)
    })
    const { id } = result.current.queue[0]
    act(() => {
      result.current.startEditing(id)
      result.current.dequeue()
      result.current.updateItem(id, draft("edited A"))
    })
    expect(texts(result.current.queue)).toEqual(["B", "edited A"])
    expect(result.current.queue[1].modeId).toBe("plan")
  })

  it("does not resurrect a removed item when an insertion reply arrives late", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), null)
    })
    const target = result.current.queue[1]
    act(() => {
      result.current.remove(target.id)
      result.current.moveToFront(target.id)
    })
    expect(texts(result.current.queue)).toEqual(["A"])
  })

  it("requeueFront keeps a bounced head ahead of items behind it", () => {
    const { result } = renderHook(() => useMessageQueue())

    // Queue [A, B].
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    expect(texts(result.current.queue)).toEqual(["A", "B"])

    // The auto-flush dequeues the head (A) and sends it.
    let dequeued: ReturnType<typeof result.current.dequeue>
    act(() => {
      dequeued = result.current.dequeue()
    })
    expect(dequeued?.draft.displayText).toBe("A")
    expect(texts(result.current.queue)).toEqual(["B"])

    // A bounces (TurnBusyError) → re-queued at the FRONT, NOT the tail, so it
    // retries before B. (Re-enqueuing at the tail here would yield [B, A] and
    // send B before A — the FIFO regression this guards against.)
    act(() => result.current.requeueFront(draft("A"), null))
    expect(texts(result.current.queue)).toEqual(["A", "B"])

    // The next flush therefore dequeues A again, not B.
    act(() => {
      dequeued = result.current.dequeue()
    })
    expect(dequeued?.draft.displayText).toBe("A")
  })

  it("enqueue still appends to the tail (front vs tail are distinct)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("tail"), null))
    act(() => result.current.requeueFront(draft("front"), null))
    expect(texts(result.current.queue)).toEqual(["front", "A", "tail"])
  })

  it("getQueueLength reflects mutations SYNCHRONOUSLY (same tick, before re-render)", () => {
    const { result } = renderHook(() => useMessageQueue())
    // Multiple mutations within a single act() — getQueueLength must observe
    // each one immediately, without waiting for a React commit. This is what
    // the direct-send routing relies on: a draft re-queued by a same-tick
    // bounce must be visible before the next send decides whether to tail-route.
    act(() => {
      expect(result.current.getQueueLength()).toBe(0)
      result.current.enqueue(draft("A"), null)
      expect(result.current.getQueueLength()).toBe(1)
      result.current.requeueFront(draft("B"), null)
      expect(result.current.getQueueLength()).toBe(2)
      result.current.dequeue()
      expect(result.current.getQueueLength()).toBe(1)
    })
    // After commit the rendered queue matches the authoritative ref.
    expect(texts(result.current.queue)).toEqual(["A"])
    expect(result.current.getQueueLength()).toBe(1)
  })

  it("applies a valid reorder (a permutation of the live queue)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a, b] = result.current.queue
    act(() => result.current.reorder([b, a]))
    expect(texts(result.current.queue)).toEqual(["B", "A"])
  })

  it("ignores a STALE reorder whose id set no longer matches (no resurrect/drop)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const stale = [...result.current.queue].reverse() // snapshot of [A, B] → [B, A]
    // The queue changes (A dequeued) AFTER the drag snapshot was taken.
    act(() => result.current.dequeue())
    expect(texts(result.current.queue)).toEqual(["B"])
    // Applying the stale [B, A] order would resurrect A — it must be ignored.
    act(() => result.current.reorder(stale))
    expect(texts(result.current.queue)).toEqual(["B"])
  })

  it("ignores a reorder containing a duplicate id (would drop another item)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a] = result.current.queue
    // [A, A] matches length + membership but is NOT a permutation — applying it
    // would duplicate A and drop B. Must be ignored.
    act(() => result.current.reorder([a, a]))
    expect(texts(result.current.queue)).toEqual(["A", "B"])
  })

  it("reorders the AUTHORITATIVE items, not the caller's stale objects", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a, b] = result.current.queue
    // A is edited AFTER the drag snapshot [a, b] was captured.
    act(() => result.current.updateItem(a.id, draft("A-edited")))
    // The stale reorder carries the OLD `a` object (draft "A"); the commit must
    // use the authoritative edited A (by id), only applying the requested order.
    act(() => result.current.reorder([b, a]))
    expect(texts(result.current.queue)).toEqual(["B", "A-edited"])
  })
})

describe("useMessageQueue retained across remounts", () => {
  it("hands the queue to the view that replaces an unmounted one", () => {
    const key = "tab-retain-1"
    const first = renderHook(() =>
      useMessageQueue({ retainKey: key, retainOnUnmount: () => true })
    )
    act(() => {
      first.result.current.enqueue(draft("A"), null)
      first.result.current.enqueue(draft("B"), "plan")
    })
    // The 768px layout swap / a split reparent: the view unmounts, the tab
    // stays open.
    first.unmount()
    expect(texts(__retainedMessageQueueForTests(key) ?? [])).toEqual(["A", "B"])

    const second = renderHook(() =>
      useMessageQueue({ retainKey: key, retainOnUnmount: () => true })
    )
    expect(texts(second.result.current.queue)).toEqual(["A", "B"])
    expect(second.result.current.getQueueLength()).toBe(2)

    let sent: ReturnType<typeof second.result.current.dequeue>
    act(() => {
      sent = second.result.current.dequeue()
    })
    expect(sent?.draft.displayText).toBe("A")
    expect(texts(__retainedMessageQueueForTests(key) ?? [])).toEqual(["B"])
    second.unmount()
    discardRetainedMessageQueue(key)
  })

  it("drops the queue when its surface is gone for good", () => {
    const key = "tab-retain-2"
    const view = renderHook(() =>
      useMessageQueue({ retainKey: key, retainOnUnmount: () => false })
    )
    act(() => view.result.current.enqueue(draft("A"), null))
    view.unmount()

    expect(__retainedMessageQueueForTests(key)).toBeUndefined()
    const reopened = renderHook(() => useMessageQueue({ retainKey: key }))
    expect(reopened.result.current.queue).toEqual([])
    reopened.unmount()
  })

  it("keeps nothing for an emptied queue", () => {
    const key = "tab-retain-3"
    const view = renderHook(() =>
      useMessageQueue({ retainKey: key, retainOnUnmount: () => true })
    )
    act(() => view.result.current.enqueue(draft("A"), null))
    act(() => {
      view.result.current.dequeue()
    })
    expect(__retainedMessageQueueForTests(key)).toBeUndefined()
    view.unmount()
    expect(__retainedMessageQueueForTests(key)).toBeUndefined()
  })
})

describe("useMessageQueue localStorage persistence", () => {
  const usedStorageKeys = new Set<string>()
  const usedRetainKeys = new Set<string>()

  function trackStorage(key: string): string {
    usedStorageKeys.add(key)
    return key
  }

  function trackRetain(key: string): string {
    usedRetainKeys.add(key)
    return key
  }

  const WIN_TEST = "00000000-0000-4000-8000-000000000001"
  const WIN_A = "11111111-1111-4111-8111-111111111111"
  const WIN_B = "22222222-2222-4222-8222-222222222222"

  function ownerKey(
    storageKey: string,
    ownerId = WIN_TEST,
    backendScope = "local"
  ): string {
    return `codeg:message-queue:v1:${backendScope}:${storageKey}::${ownerId}`
  }

  function setWindowOwner(ownerId: string): void {
    window.name = `codeg-terminal-page:${ownerId}`
  }

  afterEach(() => {
    vi.restoreAllMocks()
    mockTransportState.remoteId = null
    mockTransportState.serverBaseUrl = "http://localhost:3000"
    window.name = ""
    window.sessionStorage.clear()
    for (const key of usedStorageKeys) discardPersistedMessageQueue(key)
    usedStorageKeys.clear()
    const leftoverKeys: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (key?.startsWith("codeg:message-queue:v1:")) leftoverKeys.push(key)
    }
    for (const key of leftoverKeys) window.localStorage.removeItem(key)
    for (const key of usedRetainKeys) discardRetainedMessageQueue(key)
    usedRetainKeys.clear()
  })

  it("persists enqueue, edit, and reorder and hydrates on a fresh mount without retainKey", () => {
    setWindowOwner(WIN_TEST)
    const storageKey = trackStorage("conv:persist-1")
    const first = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      first.result.current.enqueue(draft("A"), null)
      first.result.current.enqueue(draft("B"), "plan")
    })
    const [a, b] = first.result.current.queue
    act(() => {
      first.result.current.updateItem(a.id, draft("A edited"))
      first.result.current.reorder([b, a])
    })
    first.unmount()

    const raw = window.localStorage.getItem(ownerKey(storageKey))
    expect(raw).not.toBeNull()

    const second = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(second.result.current.queue)).toEqual(["B", "A edited"])
    expect(second.result.current.queue[0]?.modeId).toBe("plan")
    expect(second.result.current.queue[1]?.modeId).toBeNull()
    second.unmount()
  })

  it("strips server-only promptHandle before persisting to localStorage", () => {
    setWindowOwner(WIN_TEST)
    const storageKey = trackStorage("conv:persist-handle")
    const first = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      first.result.current.enqueue(draft("held"), null, {
        promptHandle: "handle-secret-123" as never,
      })
    })
    first.unmount()

    const raw = window.localStorage.getItem(ownerKey(storageKey))
    expect(raw).not.toContain("handle-secret-123")
    expect(raw).not.toContain("promptHandle")

    const second = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(second.result.current.queue)).toEqual(["held"])
    expect(second.result.current.queue[0]?.promptHandle).toBeUndefined()
    second.unmount()
  })

  it("migrates persisted queue when storageKey switches from tab draft to conversation", () => {
    setWindowOwner(WIN_TEST)
    const draftKey = trackStorage("tab:draft-1")
    const convKey = trackStorage("conv:42")
    const view = renderHook(
      ({ storageKey }) => useMessageQueue({ storageKey }),
      { initialProps: { storageKey: draftKey } }
    )
    act(() => {
      view.result.current.enqueue(draft("hello"), "agent")
    })
    expect(window.localStorage.getItem(ownerKey(draftKey))).not.toBeNull()

    view.rerender({ storageKey: convKey })
    expect(window.localStorage.getItem(ownerKey(draftKey))).toBeNull()
    expect(window.localStorage.getItem(ownerKey(convKey))).not.toBeNull()
    view.unmount()

    const reopened = renderHook(() => useMessageQueue({ storageKey: convKey }))
    expect(texts(reopened.result.current.queue)).toEqual(["hello"])
    expect(reopened.result.current.queue[0]?.modeId).toBe("agent")
    reopened.unmount()
  })

  it("removes persisted storage when emptied or permanently unmounted", () => {
    setWindowOwner(WIN_TEST)
    const storageKey = trackStorage("conv:persist-clear")
    const retainKey = trackRetain("tab-persist-clear")
    const view = renderHook(() =>
      useMessageQueue({
        retainKey,
        storageKey,
        retainOnUnmount: () => false,
      })
    )
    act(() => {
      view.result.current.enqueue(draft("temp"), null)
    })
    expect(window.localStorage.getItem(ownerKey(storageKey))).not.toBeNull()

    act(() => {
      view.result.current.dequeue()
    })
    expect(window.localStorage.getItem(ownerKey(storageKey))).toBeNull()

    act(() => {
      view.result.current.enqueue(draft("gone-on-close"), null)
    })
    expect(window.localStorage.getItem(ownerKey(storageKey))).not.toBeNull()
    view.unmount()
    expect(window.localStorage.getItem(ownerKey(storageKey))).toBeNull()

    const reopened = renderHook(() => useMessageQueue({ storageKey }))
    expect(reopened.result.current.queue).toEqual([])
    reopened.unmount()
  })

  it("falls back to persisting displayText when localStorage quota is exceeded", () => {
    setWindowOwner(WIN_TEST)
    const storageKey = trackStorage("conv:persist-quota")
    const originalSetItem = Storage.prototype.setItem
    let attempts = 0
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === ownerKey(storageKey) && attempts === 0) {
        attempts += 1
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      }
      return originalSetItem.call(this, key, value)
    })

    const richDraft: PromptDraft = {
      blocks: [
        { type: "text", text: "look at this" },
        {
          type: "image",
          data: "a".repeat(100),
          mimeType: "image/png",
        } as unknown as PromptDraft["blocks"][number],
      ],
      displayText: "look at this",
    }

    const first = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      first.result.current.enqueue(richDraft, null)
    })
    first.unmount()

    const second = renderHook(() => useMessageQueue({ storageKey }))
    expect(second.result.current.queue).toHaveLength(1)
    expect(second.result.current.queue[0]?.draft).toEqual({
      blocks: [{ type: "text", text: "look at this" }],
      displayText: "look at this",
    })
    second.unmount()
  })

  it("isolates live queues per window so enqueue, empty, and close never affect another window", () => {
    const storageKey = trackStorage("conv:multi-live")
    const keyA = ownerKey(storageKey, WIN_A)
    const keyB = ownerKey(storageKey, WIN_B)

    setWindowOwner(WIN_A)
    const winA = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      winA.result.current.enqueue(draft("from win-a"), null)
    })
    const snapshotA = window.localStorage.getItem(keyA)
    expect(snapshotA).not.toBeNull()

    // Window B opens the same conversation, gets its own empty bucket, enqueues,
    // empties, and permanently closes — Window A's key and in-memory queue stay intact.
    setWindowOwner(WIN_B)
    const winB = renderHook(() =>
      useMessageQueue({
        retainKey: trackRetain("tab-win-b"),
        storageKey,
        retainOnUnmount: () => false,
      })
    )
    expect(winB.result.current.queue).toEqual([])
    act(() => {
      winB.result.current.enqueue(draft("from win-b"), null)
    })
    expect(window.localStorage.getItem(keyB)).not.toBeNull()
    expect(window.localStorage.getItem(keyA)).toBe(snapshotA)

    act(() => {
      winB.result.current.dequeue()
    })
    winB.unmount()
    expect(window.localStorage.getItem(keyB)).toBeNull()
    expect(window.localStorage.getItem(keyA)).toBe(snapshotA)

    // Even if Window A receives Window B's storage removal event, A keeps its queue.
    setWindowOwner(WIN_A)
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: keyB,
          newValue: null,
        })
      )
    })
    expect(texts(winA.result.current.queue)).toEqual(["from win-a"])
    winA.unmount()
  })

  it("recovers released sibling queues and breaks simultaneous recovery ties by ownerId", () => {
    const storageKey = trackStorage("conv:cross-window-recover")
    const keyA = ownerKey(storageKey, WIN_A)
    const keyB = ownerKey(storageKey, WIN_B)
    window.localStorage.setItem(
      keyA,
      JSON.stringify({
        v: 2,
        ownerId: null,
        updatedAt: Date.now(),
        items: [{ id: "q1", draft: draft("from win-a"), modeId: null }],
      })
    )

    setWindowOwner(WIN_B)
    const winB = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(winB.result.current.queue)).toEqual(["from win-a"])
    expect(window.localStorage.getItem(keyA)).toBeNull()
    expect(window.localStorage.getItem(keyB)).not.toBeNull()

    // Window B also enqueues its own unique item.
    act(() => {
      winB.result.current.enqueue(draft("local win-b"), null)
    })

    // A lower-id window simultaneously recovers q1 -> B drops only q1.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: keyA,
          newValue: JSON.stringify({
            v: 2,
            ownerId: WIN_A,
            updatedAt: Date.now(),
            items: [{ id: "q1", draft: draft("from win-a"), modeId: null }],
          }),
        })
      )
    })
    expect(texts(winB.result.current.queue)).toEqual(["local win-b"])
    winB.unmount()
  })

  it("removes the losing window's persisted bucket when recovery drops its last item", () => {
    const storageKey = trackStorage("conv:cross-window-empty")
    const keyA = ownerKey(storageKey, WIN_A)
    const keyB = ownerKey(storageKey, WIN_B)
    window.localStorage.setItem(
      keyA,
      JSON.stringify({
        v: 2,
        ownerId: null,
        updatedAt: Date.now(),
        items: [{ id: "q-only", draft: draft("only item"), modeId: null }],
      })
    )

    setWindowOwner(WIN_B)
    const winB = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(winB.result.current.queue)).toEqual(["only item"])
    expect(window.localStorage.getItem(keyB)).not.toBeNull()

    // Lower-id winner claims the sole item -> B's bucket must be deleted.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: keyA,
          newValue: JSON.stringify({
            v: 2,
            ownerId: WIN_A,
            updatedAt: Date.now(),
            items: [{ id: "q-only", draft: draft("only item"), modeId: null }],
          }),
        })
      )
    })
    expect(winB.result.current.queue).toEqual([])
    expect(window.localStorage.getItem(keyB)).toBeNull()
    winB.unmount()

    const reloadedB = renderHook(() => useMessageQueue({ storageKey }))
    expect(reloadedB.result.current.queue).toEqual([])
    reloadedB.unmount()
  })

  it("renews ownership lease while queued messages wait behind a long turn", () => {
    vi.useFakeTimers()
    try {
      const storageKey = trackStorage("conv:long-turn")
      const keyA = ownerKey(storageKey, WIN_A)

      setWindowOwner(WIN_A)
      const winA = renderHook(() => useMessageQueue({ storageKey }))
      act(() => {
        winA.result.current.enqueue(draft("waiting behind long turn"), null)
      })
      expect(window.localStorage.getItem(keyA)).not.toBeNull()

      // Advance past the 5-minute lease while win-a stays mounted and active.
      act(() => {
        vi.advanceTimersByTime(6 * 60_000)
      })

      setWindowOwner(WIN_B)
      const winB = renderHook(() => useMessageQueue({ storageKey }))
      expect(winB.result.current.queue).toEqual([])
      expect(window.localStorage.getItem(keyA)).not.toBeNull()
      winB.unmount()
      winA.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("assigns a distinct owner when a duplicated tab opens with blank window.name even if sessionStorage was cloned", () => {
    const storageKey = trackStorage("conv:cloned-tab")
    const keyA = ownerKey(storageKey, WIN_A)

    setWindowOwner(WIN_A)
    window.sessionStorage.setItem("cloned-marker", WIN_A)
    const winA = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      winA.result.current.enqueue(draft("from win-a"), null)
    })
    const snapshotA = window.localStorage.getItem(keyA)
    expect(snapshotA).not.toBeNull()

    // Duplicated tab inherits sessionStorage, but starts with blank window.name.
    window.name = ""
    const cloned = renderHook(() => useMessageQueue({ storageKey }))
    expect(window.name).toMatch(/^codeg-terminal-page:/)
    expect(window.name).not.toBe(`codeg-terminal-page:${WIN_A}`)
    expect(cloned.result.current.queue).toEqual([])
    expect(window.localStorage.getItem(keyA)).toBe(snapshotA)
    cloned.unmount()
    winA.unmount()
  })

  it("isolates persisted queues by backend identity across local, remote connections, and repointed URLs", () => {
    const storageKey = trackStorage("conv:42")
    const legacyKey = `codeg:message-queue:v1:${storageKey}`
    const released = (text: string) =>
      JSON.stringify({
        v: 2,
        ownerId: null,
        updatedAt: Date.now(),
        items: [{ id: `id-${text}`, draft: draft(text), modeId: null }],
      })

    // Seed a legacy unscoped key and a released local bucket.
    window.localStorage.setItem(legacyKey, released("legacy-local"))
    window.localStorage.setItem(
      ownerKey(storageKey, WIN_A, "local"),
      released("local-msg")
    )

    // Remote connection 1 must ignore both legacy and local keys.
    mockTransportState.remoteId = 1
    mockTransportState.serverBaseUrl = "https://one.example.com"
    setWindowOwner(WIN_B)
    const remote1 = renderHook(() => useMessageQueue({ storageKey }))
    expect(remote1.result.current.queue).toEqual([])
    act(() => {
      remote1.result.current.enqueue(draft("remote-1"), null)
    })
    remote1.unmount()

    // Remote connection 2 must not recover remote 1's released queue.
    const scope1 = `remote-1:${encodeURIComponent("https://one.example.com")}`
    const key1 = ownerKey(storageKey, WIN_B, scope1)
    window.localStorage.setItem(key1, released("remote-1-released"))
    mockTransportState.remoteId = 2
    mockTransportState.serverBaseUrl = "https://two.example.com"
    setWindowOwner(WIN_A)
    const remote2 = renderHook(() => useMessageQueue({ storageKey }))
    expect(remote2.result.current.queue).toEqual([])
    remote2.unmount()

    // Repointed remote connection 1 (different baseUrl) must not recover old URL's queue.
    mockTransportState.remoteId = 1
    mockTransportState.serverBaseUrl = "https://repointed.example.com"
    const remote1Repointed = renderHook(() => useMessageQueue({ storageKey }))
    expect(remote1Repointed.result.current.queue).toEqual([])
    remote1Repointed.unmount()

    // Original remote connection 1 recovers its own released queue.
    mockTransportState.remoteId = 1
    mockTransportState.serverBaseUrl = "https://one.example.com"
    const remote1Recovered = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(remote1Recovered.result.current.queue)).toEqual([
      "remote-1-released",
    ])
    remote1Recovered.unmount()

    // Local still recovers both its released bucket and legacy key.
    mockTransportState.remoteId = null
    mockTransportState.serverBaseUrl = "http://localhost:3000"
    const localRecovered = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(localRecovered.result.current.queue)).toEqual([
      "local-msg",
      "legacy-local",
    ])
    localRecovered.unmount()
  })

  it("preserves retained queues across remount when persistence fails, while still dropping reclaimed persisted queues", () => {
    setWindowOwner(WIN_TEST)
    const storageKey = trackStorage("conv:quota-retain")
    const retainKey = trackRetain("tab-quota-retain")

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError")
    })

    const first = renderHook(() =>
      useMessageQueue({
        retainKey,
        storageKey,
        retainOnUnmount: () => true,
      })
    )
    act(() => {
      first.result.current.enqueue(draft("survives quota"), null)
    })
    expect(window.localStorage.getItem(ownerKey(storageKey))).toBeNull()
    first.unmount()

    const remounted = renderHook(() =>
      useMessageQueue({
        retainKey,
        storageKey,
        retainOnUnmount: () => true,
      })
    )
    expect(texts(remounted.result.current.queue)).toEqual(["survives quota"])
    remounted.unmount()

    // Contrast: once persistence succeeds, deleting the bucket externally
    // while unmounted means another window reclaimed it, so remount drops it.
    vi.restoreAllMocks()
    const storageKey2 = trackStorage("conv:reclaimed-retain")
    const retainKey2 = trackRetain("tab-reclaimed-retain")
    const second = renderHook(() =>
      useMessageQueue({
        retainKey: retainKey2,
        storageKey: storageKey2,
        retainOnUnmount: () => true,
      })
    )
    act(() => {
      second.result.current.enqueue(draft("claimed elsewhere"), null)
    })
    expect(window.localStorage.getItem(ownerKey(storageKey2))).not.toBeNull()
    second.unmount()

    window.localStorage.removeItem(ownerKey(storageKey2))
    const remounted2 = renderHook(() =>
      useMessageQueue({
        retainKey: retainKey2,
        storageKey: storageKey2,
        retainOnUnmount: () => true,
      })
    )
    expect(remounted2.result.current.queue).toEqual([])
    remounted2.unmount()
  })

  it("skips localStorage persistence and recovery in relay-embedded frames while keeping in-memory retention", () => {
    const storageKey = trackStorage("conv:42")
    const retainKey = trackRetain("tab-relay-memory")
    const legacyKey = `codeg:message-queue:v1:${storageKey}`
    const localKey = ownerKey(storageKey, WIN_A, "local")
    const released = (text: string) =>
      JSON.stringify({
        v: 2,
        ownerId: null,
        updatedAt: Date.now(),
        items: [{ id: `id-${text}`, draft: draft(text), modeId: null }],
      })

    window.localStorage.setItem(legacyKey, released("legacy-local"))
    window.localStorage.setItem(localKey, released("local-msg"))
    const keysBefore = window.localStorage.length

    enterRelayShell(null)
    try {
      const mounted = renderHook(() =>
        useMessageQueue({
          retainKey,
          storageKey,
          retainOnUnmount: () => true,
        })
      )
      expect(mounted.result.current.queue).toEqual([])
      expect(window.localStorage.getItem(legacyKey)).not.toBeNull()
      expect(window.localStorage.getItem(localKey)).not.toBeNull()

      act(() => {
        mounted.result.current.enqueue(draft("relay-in-memory"), null)
      })
      expect(window.localStorage.length).toBe(keysBefore)
      mounted.unmount()

      const remounted = renderHook(() =>
        useMessageQueue({
          retainKey,
          storageKey,
          retainOnUnmount: () => false,
        })
      )
      expect(texts(remounted.result.current.queue)).toEqual(["relay-in-memory"])
      expect(window.localStorage.length).toBe(keysBefore)
      remounted.unmount()

      const fresh = renderHook(() => useMessageQueue({ storageKey }))
      expect(fresh.result.current.queue).toEqual([])
      fresh.unmount()
    } finally {
      leaveRelayShell()
    }
  })
})
