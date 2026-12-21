import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import {
  __retainedMessageQueueForTests,
  discardPersistedMessageQueue,
  discardRetainedMessageQueue,
  useMessageQueue,
} from "./use-message-queue"
import type { PromptDraft } from "@/lib/types"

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

  afterEach(() => {
    vi.restoreAllMocks()
    window.sessionStorage.removeItem("codeg:message-queue:owner-id")
    for (const key of usedStorageKeys) discardPersistedMessageQueue(key)
    usedStorageKeys.clear()
    for (const key of usedRetainKeys) discardRetainedMessageQueue(key)
    usedRetainKeys.clear()
  })

  it("persists enqueue, edit, and reorder and hydrates on a fresh mount without retainKey", () => {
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

    const raw = window.localStorage.getItem(
      `codeg:message-queue:v1:${storageKey}`
    )
    expect(raw).not.toBeNull()

    const second = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(second.result.current.queue)).toEqual(["B", "A edited"])
    expect(second.result.current.queue[0]?.modeId).toBe("plan")
    expect(second.result.current.queue[1]?.modeId).toBeNull()
    second.unmount()
  })

  it("strips server-only promptHandle before persisting to localStorage", () => {
    const storageKey = trackStorage("conv:persist-handle")
    const first = renderHook(() => useMessageQueue({ storageKey }))
    act(() => {
      first.result.current.enqueue(draft("held"), null, {
        promptHandle: "handle-secret-123" as never,
      })
    })
    first.unmount()

    const raw = window.localStorage.getItem(
      `codeg:message-queue:v1:${storageKey}`
    )
    expect(raw).not.toContain("handle-secret-123")
    expect(raw).not.toContain("promptHandle")

    const second = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(second.result.current.queue)).toEqual(["held"])
    expect(second.result.current.queue[0]?.promptHandle).toBeUndefined()
    second.unmount()
  })

  it("migrates persisted queue when storageKey switches from tab draft to conversation", () => {
    const draftKey = trackStorage("tab:draft-1")
    const convKey = trackStorage("conv:42")
    const view = renderHook(
      ({ storageKey }) => useMessageQueue({ storageKey }),
      { initialProps: { storageKey: draftKey } }
    )
    act(() => {
      view.result.current.enqueue(draft("hello"), "agent")
    })
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${draftKey}`)
    ).not.toBeNull()

    view.rerender({ storageKey: convKey })
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${draftKey}`)
    ).toBeNull()
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${convKey}`)
    ).not.toBeNull()
    view.unmount()

    const reopened = renderHook(() => useMessageQueue({ storageKey: convKey }))
    expect(texts(reopened.result.current.queue)).toEqual(["hello"])
    expect(reopened.result.current.queue[0]?.modeId).toBe("agent")
    reopened.unmount()
  })

  it("removes persisted storage when emptied or permanently unmounted", () => {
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
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${storageKey}`)
    ).not.toBeNull()

    act(() => {
      view.result.current.dequeue()
    })
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${storageKey}`)
    ).toBeNull()

    act(() => {
      view.result.current.enqueue(draft("gone-on-close"), null)
    })
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${storageKey}`)
    ).not.toBeNull()
    view.unmount()
    expect(
      window.localStorage.getItem(`codeg:message-queue:v1:${storageKey}`)
    ).toBeNull()

    const reopened = renderHook(() => useMessageQueue({ storageKey }))
    expect(reopened.result.current.queue).toEqual([])
    reopened.unmount()
  })

  it("falls back to persisting displayText when localStorage quota is exceeded", () => {
    const storageKey = trackStorage("conv:persist-quota")
    const originalSetItem = Storage.prototype.setItem
    let attempts = 0
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === `codeg:message-queue:v1:${storageKey}` && attempts === 0) {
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

  it("does not duplicate a persisted queue already owned by another live window and drops copies on storage claim", () => {
    const storageKey = trackStorage("conv:cross-window")
    const fullKey = `codeg:message-queue:v1:${storageKey}`
    window.sessionStorage.setItem("codeg:message-queue:owner-id", "win-b")
    window.localStorage.setItem(
      fullKey,
      JSON.stringify({
        v: 2,
        ownerId: "win-a",
        updatedAt: Date.now(),
        items: [{ id: "q1", draft: draft("from win-a"), modeId: null }],
      })
    )

    const otherWindow = renderHook(() => useMessageQueue({ storageKey }))
    expect(otherWindow.result.current.queue).toEqual([])
    otherWindow.unmount()

    // Once the other window releases ownership (e.g. reload/close), hydration claims it.
    window.localStorage.setItem(
      fullKey,
      JSON.stringify({
        v: 2,
        ownerId: null,
        updatedAt: Date.now(),
        items: [{ id: "q1", draft: draft("from win-a"), modeId: null }],
      })
    )
    const resumed = renderHook(() => useMessageQueue({ storageKey }))
    expect(texts(resumed.result.current.queue)).toEqual(["from win-a"])

    // If a lower-id window simultaneously claims the queue, this window drops its copy.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: fullKey,
          newValue: JSON.stringify({
            v: 2,
            ownerId: "win-a",
            updatedAt: Date.now(),
            items: [{ id: "q1", draft: draft("from win-a"), modeId: null }],
          }),
        })
      )
    })
    expect(resumed.result.current.queue).toEqual([])
    resumed.unmount()
    window.sessionStorage.removeItem("codeg:message-queue:owner-id")
  })

  it("does not delete another window's owned queue when a non-owning tab unmounts", () => {
    const storageKey = trackStorage("conv:shared-close")
    const retainKey = trackRetain("tab-non-owner")
    const fullKey = `codeg:message-queue:v1:${storageKey}`
    const payload = JSON.stringify({
      v: 2,
      ownerId: "win-a",
      updatedAt: Date.now(),
      items: [{ id: "q1", draft: draft("owned by win-a"), modeId: null }],
    })
    window.sessionStorage.setItem("codeg:message-queue:owner-id", "win-b")
    window.localStorage.setItem(fullKey, payload)

    const viewer = renderHook(() =>
      useMessageQueue({
        retainKey,
        storageKey,
        retainOnUnmount: () => false,
      })
    )
    expect(viewer.result.current.queue).toEqual([])
    viewer.unmount()

    expect(window.localStorage.getItem(fullKey)).toBe(payload)
  })
})
