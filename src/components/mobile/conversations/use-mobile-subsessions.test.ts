import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  let changeHandler: ((change: unknown) => void) | null = null
  let reconnectHandler: (() => void) | null = null
  let connState: "connected" | "reconnecting" = "connected"
  const connListeners = new Set<() => void>()
  return {
    listChildConversations: vi.fn(),
    subscribe: vi.fn(async (_event: string, cb: (change: unknown) => void) => {
      changeHandler = cb
      return () => {
        if (changeHandler === cb) changeHandler = null
      }
    }),
    onTransportReconnect: vi.fn((cb: () => void) => {
      reconnectHandler = cb
      return () => {
        if (reconnectHandler === cb) reconnectHandler = null
      }
    }),
    emitChange: (change: unknown) => changeHandler?.(change),
    emitReconnect: () => reconnectHandler?.(),
    getConnState: () => connState,
    setConnState: (next: "connected" | "reconnecting") => {
      connState = next
      connListeners.forEach((cb) => cb())
    },
    subscribeConn: (cb: () => void) => {
      connListeners.add(cb)
      return () => connListeners.delete(cb)
    },
    reset: () => {
      changeHandler = null
      reconnectHandler = null
      connState = "connected"
      connListeners.clear()
    },
  }
})

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  listChildConversations: h.listChildConversations,
}))

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  subscribe: h.subscribe,
  onTransportReconnect: h.onTransportReconnect,
}))

vi.mock("@/lib/transport/web-connection-store", () => ({
  getWebConnectionSnapshot: h.getConnState,
  subscribeWebConnection: h.subscribeConn,
}))

import type { DbConversationSummary } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

import type { ConversationRowData } from "../rows/conversation-row"
import { useMobileSubsessions } from "./use-mobile-subsessions"

const STORAGE_KEY = "codeg:mobile-conversations-expanded"

function makeSummary(
  id: number,
  patch: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `Conv ${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "pending_review",
    kind: "delegate",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 1,
    child_count: 0,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    pinned_at: null,
    parent_id: 1,
    ...patch,
  }
}

function makeRootRow(
  id: number,
  patch: Partial<ConversationRowData> = {}
): ConversationRowData {
  return {
    id,
    folderId: 1,
    agentType: "codex",
    title: `Root ${id}`,
    isChat: false,
    branch: null,
    state: { kind: "idle" },
    unread: false,
    at: null,
    turnEndedAt: null,
    pinned: false,
    completed: false,
    parentId: null,
    kind: "regular",
    childCount: 1,
    activeChildCount: 0,
    waitingChildId: null,
    waitingBlock: null,
    assistantId: null,
    assistantName: null,
    botUid: null,
    ...patch,
  }
}

describe("useMobileSubsessions", () => {
  beforeEach(() => {
    window.localStorage.clear()
    resetAppWorkspaceStore()
    h.reset()
    h.listChildConversations.mockReset()
    h.subscribe.mockClear()
    h.onTransportReconnect.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("lazily fetches children on expand, caches them, persists, and collapses cleanly", async () => {
    const child = makeSummary(11, { parent_id: 1 })
    h.listChildConversations.mockResolvedValue([child])
    const roots = [makeRootRow(1)]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    act(() => result.current.toggleExpand(1))
    await waitFor(() =>
      expect(result.current.childrenByParent.get(1)).toEqual([child])
    )
    expect(h.listChildConversations).toHaveBeenCalledTimes(1)
    expect(h.listChildConversations).toHaveBeenCalledWith(1)
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual([1])

    // Collapse then expand again reuses cached children.
    act(() => result.current.toggleExpand(1))
    expect(result.current.expandedIds.has(1)).toBe(false)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
    act(() => result.current.toggleExpand(1))
    expect(h.listChildConversations).toHaveBeenCalledTimes(1)
  })

  it("syncs real-time child upsert, status, detach, and delete events", async () => {
    const child1 = makeSummary(11, { parent_id: 1, status: "pending_review" })
    const child2 = makeSummary(12, {
      parent_id: 1,
      created_at: "2026-12-11T00:00:00Z",
    })
    h.listChildConversations.mockResolvedValue([child1])
    const roots = [makeRootRow(1)]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    act(() => result.current.toggleExpand(1))
    await waitFor(() =>
      expect(result.current.childrenByParent.get(1)).toEqual([child1])
    )

    act(() => h.emitChange({ kind: "upsert", summary: child2 }))
    expect(result.current.childrenByParent.get(1)?.map((c) => c.id)).toEqual([
      12, 11,
    ])

    act(() => h.emitChange({ kind: "status", id: 11, status: "in_progress" }))
    expect(
      result.current.childrenByParent.get(1)?.find((c) => c.id === 11)?.status
    ).toBe("in_progress")

    // Detach (parent_id becomes null) removes it from parent's list.
    act(() =>
      h.emitChange({
        kind: "upsert",
        summary: { ...child2, parent_id: null, kind: "regular" },
      })
    )
    expect(result.current.childrenByParent.get(1)?.map((c) => c.id)).toEqual([
      11,
    ])

    act(() => h.emitChange({ kind: "deleted", id: 11 }))
    expect(result.current.childrenByParent.get(1)).toEqual([])
  })

  it("surfaces failure after auto-retries exhaust and retries manually", async () => {
    vi.useFakeTimers()
    h.listChildConversations.mockRejectedValue(new Error("boom"))
    const roots = [makeRootRow(1)]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    act(() => result.current.toggleExpand(1))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    // Retry 1 after 1500ms, retry 2 after 3000ms.
    await act(async () => {
      vi.advanceTimersByTime(1500)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(3000)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.failedParentIds.has(1)).toBe(true)

    const recovered = makeSummary(11, { parent_id: 1 })
    h.listChildConversations.mockResolvedValueOnce([recovered])
    act(() => result.current.retryLoad(1))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.failedParentIds.has(1)).toBe(false)
    expect(result.current.childrenByParent.get(1)).toEqual([recovered])
  })

  it("clears cache and reloads expanded parents on reconnect", async () => {
    const first = makeSummary(11, { parent_id: 1, title: "Old" })
    const second = makeSummary(11, { parent_id: 1, title: "Fresh" })
    h.listChildConversations
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second])
    const roots = [makeRootRow(1)]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    act(() => result.current.toggleExpand(1))
    await waitFor(() =>
      expect(result.current.childrenByParent.get(1)?.[0].title).toBe("Old")
    )

    act(() => h.emitReconnect())
    await waitFor(() =>
      expect(result.current.childrenByParent.get(1)?.[0].title).toBe("Fresh")
    )
    expect(h.listChildConversations).toHaveBeenCalledTimes(2)
  })

  it("auto-expands the ancestor chain for selectedId once without overriding manual collapse", async () => {
    const child = makeSummary(11, { parent_id: 1, child_count: 1 })
    const grandchild = makeSummary(111, { parent_id: 11, child_count: 0 })
    useAppWorkspaceStore.setState({
      conversations: [makeSummary(1, { parent_id: null, child_count: 1 })],
      parentByConversationId: new Map([
        [11, 1],
        [111, 11],
      ]),
    })
    h.listChildConversations.mockImplementation(async (parentId: number) =>
      parentId === 1 ? [child] : parentId === 11 ? [grandchild] : []
    )
    const roots = [makeRootRow(1)]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: 111 })
    )

    await waitFor(() => {
      expect(result.current.expandedIds.has(1)).toBe(true)
      expect(result.current.expandedIds.has(11)).toBe(true)
      expect(result.current.childrenByParent.get(11)).toEqual([grandchild])
    })

    // Collapsing afterwards must stick while selectedId remains unchanged.
    act(() => result.current.toggleExpand(1))
    expect(result.current.expandedIds.has(1)).toBe(false)
  })

  it("auto-fetches collapsed parents with running children without persisting manual expansion", async () => {
    const runningChild = makeSummary(11, {
      parent_id: 1,
      kind: "ask",
      status: "in_progress",
      child_count: 1,
      running_child_count: 1,
    })
    const settledSibling = makeSummary(12, {
      parent_id: 1,
      kind: "delegate",
      status: "pending_review",
      child_count: 1,
      running_child_count: 0,
    })
    const runningGrandchild = makeSummary(111, {
      parent_id: 11,
      kind: "delegate",
      status: "in_progress",
    })
    // Even if the settled sibling was previously manually expanded, it is
    // hidden while root 1 is collapsed and must not be fetched.
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([12]))
    h.listChildConversations.mockImplementation(async (parentId: number) => {
      if (parentId === 1) return [runningChild, settledSibling]
      if (parentId === 11) return [runningGrandchild]
      return []
    })
    const roots = [makeRootRow(1, { childCount: 2, activeChildCount: 1 })]

    const { result } = renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    await waitFor(() => {
      expect(result.current.childrenByParent.get(1)).toEqual([
        runningChild,
        settledSibling,
      ])
      expect(result.current.childrenByParent.get(11)).toEqual([
        runningGrandchild,
      ])
    })
    expect(h.listChildConversations).toHaveBeenCalledWith(1)
    expect(h.listChildConversations).toHaveBeenCalledWith(11)
    expect(h.listChildConversations).not.toHaveBeenCalledWith(12)
    expect(result.current.expandedIds.has(1)).toBe(false)
    expect(result.current.expandedIds.has(11)).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual([12])
  })

  it("does not auto-fetch collapsed active roots while inbox live is false", async () => {
    const roots = [makeRootRow(1, { childCount: 1, activeChildCount: 1 })]
    renderHook(() =>
      useMobileSubsessions({
        visibleRoots: roots,
        selectedId: null,
        live: false,
      })
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(h.listChildConversations).not.toHaveBeenCalled()
  })

  it("resolves ancestor metadata for a nested waiting grandchild", async () => {
    const ensureSpy = vi.fn()
    useAppWorkspaceStore.setState({
      ensureConversationParentKnown: ensureSpy,
    })
    const middle = makeSummary(11, {
      parent_id: 1,
      status: "pending_review",
      child_count: 1,
      running_child_count: 0,
    })
    h.listChildConversations.mockResolvedValue([middle])
    const roots = [
      makeRootRow(1, {
        childCount: 1,
        activeChildCount: 1,
        waitingChildId: 111,
        waitingBlock: { kind: "permission", since: 1000 },
      }),
    ]

    renderHook(() =>
      useMobileSubsessions({ visibleRoots: roots, selectedId: null })
    )

    await waitFor(() => {
      expect(ensureSpy).toHaveBeenCalledWith(111)
    })
  })
})
