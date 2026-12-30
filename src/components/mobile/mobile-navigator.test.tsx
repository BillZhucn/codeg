import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import * as workspaceContext from "@/contexts/workspace-context"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

import { MobileLayoutProvider, type MobileLayout } from "./mobile-layout"
import { MobileNavigatorProvider, useMobileNavigator } from "./mobile-navigator"

function wrapper({ children }: { children: ReactNode }) {
  return <MobileNavigatorProvider>{children}</MobileNavigatorProvider>
}

function laidOut(layout: MobileLayout) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MobileLayoutProvider layout={layout}>
        <MobileNavigatorProvider>{children}</MobileNavigatorProvider>
      </MobileLayoutProvider>
    )
  }
}

const address = () => `${window.location.pathname}${window.location.search}`

/** jsdom's `history.back()` traverses asynchronously and then fires
 *  `popstate`; wait for it. */
async function back(nav: { back: () => void }) {
  await act(async () => {
    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    nav.back()
    await popped
  })
}

/** Flush a macrotask + any chained history traversal (`history.go` in jsdom
 *  queues two `setTimeout(..., 0)` ticks). */
async function settleHistory(ticks = 4) {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  })
}

async function browserBack() {
  await act(async () => {
    window.history.back()
  })
  await settleHistory()
}

beforeEach(() => {
  resetAppWorkspaceStore()
  window.history.replaceState(null, "", "/mobile?tab=conversations")
})

describe("useMobileNavigator", () => {
  it("writes an entry parameter's place into the address on arrival, before its bridge takes the parameter", () => {
    window.history.replaceState({ kept: 1 }, "", "/mobile?pa=settings")
    const { result } = renderHook(useMobileNavigator, { wrapper })
    expect(address()).toBe("/mobile?tab=assistant&pa=settings")
    expect(window.history.state).toEqual({ kept: 1 })
    // The bridge takes `pa`; the place stays.
    act(() => {
      window.history.replaceState(
        window.history.state,
        "",
        "/mobile?tab=assistant"
      )
      window.dispatchEvent(new PopStateEvent("popstate"))
    })
    expect(result.current.location).toEqual({ tab: "assistant", view: null })
  })

  it("reads the place from the address", () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    expect(result.current.location).toEqual({
      tab: "conversations",
      view: null,
    })
  })

  it("pushes a screen and goes back to the root it came from", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "conv", id: 7 }))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    expect(result.current.location.view).toEqual({ v: "conv", id: 7 })
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
  })

  it("goes back in one tap after a drawer on the screen was closed without a back", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "conv", id: 7 }))
    // A drawer opened and closed with its own button: its history entry
    // stays behind (see `useHistoryBackDismiss`).
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
    drawer.unmount()
  })

  it("goes to the root in place from a screen opened cold", () => {
    window.history.replaceState(null, "", "/mobile?tab=settings&v=conv&id=7")
    const { result } = renderHook(useMobileNavigator, { wrapper })
    const length = window.history.length
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=settings")
    expect(window.history.length).toBe(length)
  })

  it("goes up a Settings page's levels one at a time when opened cold", () => {
    window.history.replaceState(
      null,
      "",
      "/mobile?tab=settings&v=settings&s=agents&sub=codex%2Fcodex%40work"
    )
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=settings&v=settings&s=agents&sub=codex")
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=settings&v=settings&s=agents")
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=settings")
  })

  it("leaves a Settings page at once where its levels are side by side", () => {
    window.history.replaceState(
      null,
      "",
      "/mobile?tab=settings&v=settings&s=agents&sub=codex"
    )
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=settings")
  })

  it("leaves nothing of a screen opened cold behind, its closed drawer's entry included", async () => {
    window.history.replaceState(null, "", "/mobile?tab=settings&v=conv&id=7")
    const { result } = renderHook(useMobileNavigator, { wrapper })
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    await back(result.current)
    expect(address()).toBe("/mobile?tab=settings")
    expect(result.current.location.view).toBeNull()
    // The entry the screen was on, not the one above it.
    expect(window.history.state).not.toHaveProperty("codegBackDismissDepth")
    drawer.unmount()
  })

  it("switches tabs without stacking them", () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    const length = window.history.length
    act(() => result.current.switchTab("conversations"))
    act(() => result.current.switchTab("settings"))
    expect(address()).toBe("/mobile?tab=settings")
    expect(window.history.length).toBe(length)
  })

  it("replaces the top screen", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    act(() => result.current.replace({ v: "conv", id: 9 }))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("goes back in one tap from a sent draft whose drawer was closed without a back", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    // The draft's drawer opened and closed with its ✕: its entry stays.
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    // The first message sent: the draft's place becomes the conversation's,
    // on the same entry — the leftover's marker with it.
    act(() => result.current.replace({ v: "conv", id: 9 }))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
    drawer.unmount()
  })

  it("pushes no entry for the place already shown", () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "conv", id: 7 }))
    const length = window.history.length
    act(() => result.current.push({ v: "conv", id: 7 }))
    expect(window.history.length).toBe(length)
  })

  it("returns to the initial page on native/browser history.back() after a sent draft had a closed drawer", async () => {
    window.history.replaceState(null, "", "/mobile?tab=tasks")
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    act(() => result.current.replace({ v: "conv", id: 9 }))
    expect(address()).toBe("/mobile?tab=tasks&v=conv&id=9")

    // Let the background unwind rewrite the draft's base entry so WebKit's
    // native swipe, Android's `webView.goBack()` and `history.back()` see no
    // leftover `v=new` entry underneath.
    await settleHistory()
    expect(address()).toBe("/mobile?tab=tasks&v=conv&id=9")

    await browserBack()
    expect(address()).toBe("/mobile?tab=tasks")
    expect(result.current.location).toEqual({ tab: "tasks", view: null })
    drawer.unmount()
  })

  it("defers a push issued while an unwind history.go is in flight so neither the push nor the base replace is lost", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    act(() => result.current.replace({ v: "conv", id: 9 }))

    // Advance one `setTimeout(..., 0)` tick so `scheduleUnwind` has called
    // `window.history.go(-1)`, while jsdom's second tick has not yet fired
    // `popstate`.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    act(() => result.current.push({ v: "conv", id: 10 }))

    // Let the in-flight unwind land, rewrite the base entry to `id=9`, and
    // apply the deferred push of `id=10`.
    await settleHistory()
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=10")

    // First back lands on `id=9` (never `v=new`); second back lands on root.
    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    drawer.unmount()
  })

  it("replays a push queued after a deferred back during an in-flight unwind", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    act(() => result.current.replace({ v: "conv", id: 9 }))

    // Let `scheduleUnwind` issue `window.history.go(-1)` without completing
    // `popstate` yet, then request `back()` followed by `push(id=10)`.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    act(() => {
      result.current.back()
      result.current.push({ v: "conv", id: 10 })
    })

    await settleHistory(8)
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=10")

    // Since `back()` popped `id=9` before `id=10` was pushed, going back from
    // `id=10` returns directly to the initial tab root.
    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    drawer.unmount()
  })

  it("preserves the pending base replace when a push arrives before the unwind timer fires", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    act(() => {
      result.current.replace({ v: "conv", id: 9 })
      result.current.push({ v: "conv", id: 10 })
    })
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=10")

    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    drawer.unmount()
  })

  it("rewrites the base entry when a draft binds while a drawer is still open", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const onDismiss = vi.fn()
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, onDismiss),
      { initialProps: { open: true } }
    )
    // Draft binds while the drawer is open.
    act(() => result.current.replace({ v: "conv", id: 9 }))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")

    // First browser back dismisses the open drawer and stays on `id=9` (not `v=new`).
    await browserBack()
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
    drawer.rerender({ open: false })

    // Next browser back returns directly to the initial tab root.
    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
    drawer.unmount()
  })

  it("unwinds once a drawer that was open during replace closes via its button", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    act(() => result.current.replace({ v: "conv", id: 9 }))
    drawer.rerender({ open: false })
    await settleHistory()
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")

    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    drawer.unmount()
  })

  it("steps over a closed drawer's dead entry on Android/browser history.back() from a conversation screen", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    act(() => result.current.replace({ v: "conv", id: 9 }))
    // User opens and closes a drawer on the newly created session via `✕`.
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })

    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
    drawer.unmount()
  })

  it("does not stack a second v=new entry when new conversation is requested again on a draft", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "new", folderId: null, chat: true }))
    expect(address()).toBe("/mobile?tab=conversations&v=new&chat=1")
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    expect(address()).toBe("/mobile?tab=conversations&v=new&folderId=3")
    act(() => result.current.replace({ v: "conv", id: 9 }))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")

    await browserBack()
    expect(address()).toBe("/mobile?tab=conversations")
    expect(result.current.location.view).toBeNull()
  })

  it("syncs replaced URLs through Next.js App Router's __NA history patch without losing __NA", () => {
    const origPush = window.history.pushState.bind(window.history)
    const origReplace = window.history.replaceState.bind(window.history)
    const syncedUrls: string[] = []
    const copyNextState = (data: Record<string, unknown> | null) => {
      const next = data ? { ...data } : {}
      const cur = window.history.state as Record<string, unknown> | null
      if (cur?.__NA) next.__NA = cur.__NA
      if (cur?.__PRIVATE_NEXTJS_INTERNALS_TREE) {
        next.__PRIVATE_NEXTJS_INTERNALS_TREE =
          cur.__PRIVATE_NEXTJS_INTERNALS_TREE
      }
      return next
    }
    origReplace(
      { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: "mobile" } },
      "",
      "/mobile?tab=conversations"
    )
    window.history.pushState = ((
      data: Record<string, unknown> | null,
      unused: string,
      url?: string | URL | null
    ) => {
      if (data?.__NA || data?._N) return origPush(data, unused, url)
      const merged = copyNextState(data)
      if (url) syncedUrls.push(String(url))
      return origPush(merged, unused, url)
    }) as History["pushState"]
    window.history.replaceState = ((
      data: Record<string, unknown> | null,
      unused: string,
      url?: string | URL | null
    ) => {
      if (data?.__NA || data?._N) return origReplace(data, unused, url)
      const merged = copyNextState(data)
      if (url) syncedUrls.push(String(url))
      return origReplace(merged, unused, url)
    }) as History["replaceState"]

    try {
      const { result } = renderHook(useMobileNavigator, { wrapper })
      act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
      act(() => result.current.replace({ v: "conv", id: 9 }))

      expect(syncedUrls).toEqual([
        "/mobile?tab=conversations&v=new&folderId=3",
        "/mobile?tab=conversations&v=conv&id=9",
      ])
      expect(window.history.state).toEqual({
        __NA: true,
        __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: "mobile" },
        codegMobileDepth: 1,
      })
    } finally {
      window.history.pushState = origPush
      window.history.replaceState = origReplace
    }
  })

  it("preserves __NA when a non-Next replaceState spy is installed", () => {
    window.history.replaceState(
      { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: "mobile" } },
      "",
      "/mobile?tab=conversations"
    )
    const spy = vi.spyOn(window.history, "replaceState")
    try {
      const { result } = renderHook(useMobileNavigator, { wrapper })
      act(() => result.current.replace({ v: "conv", id: 9 }))
      expect(address()).toBe("/mobile?tab=conversations&v=conv&id=9")
      expect(window.history.state).toMatchObject({
        __NA: true,
        __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: "mobile" },
        codegMobileDepth: 0,
      })
    } finally {
      spy.mockRestore()
    }
  })
})

describe("the iOS app's swipe back", () => {
  /** Whether the page took it. */
  const swipe = () =>
    !window.dispatchEvent(new Event("codeg:native-back", { cancelable: true }))

  it("closes an open drawer, on a screen opened cold too", async () => {
    window.history.replaceState(null, "", "/mobile?tab=settings&v=conv&id=7")
    const { result } = renderHook(useMobileNavigator, { wrapper })
    const onDismiss = vi.fn()
    const drawer = renderHook(() => useHistoryBackDismiss(true, onDismiss))
    await back({ back: () => expect(swipe()).toBe(true) })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(result.current.location.view).toEqual({ v: "conv", id: 7 })
    drawer.unmount()
  })

  it("steps over what a closed drawer left", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "conv", id: 7 }))
    const drawer = renderHook(
      ({ open }: { open: boolean }) => useHistoryBackDismiss(open, () => {}),
      { initialProps: { open: true } }
    )
    drawer.rerender({ open: false })
    await back({ back: () => expect(swipe()).toBe(true) })
    expect(address()).toBe("/mobile?tab=conversations")
    drawer.unmount()
  })

  it("goes to the root from a screen opened cold, and stays on a root", () => {
    window.history.replaceState(null, "", "/mobile?tab=settings&v=conv&id=7")
    renderHook(useMobileNavigator, { wrapper })
    act(() => expect(swipe()).toBe(true))
    expect(address()).toBe("/mobile?tab=settings")
    act(() => expect(swipe()).toBe(true))
    expect(address()).toBe("/mobile?tab=settings")
  })
})

describe("the search in the place of the list", () => {
  it("is opened from the list and goes back to it", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.openSearch())
    expect(address()).toBe("/mobile?tab=conversations&search=1")
    // There already: no second entry.
    const length = window.history.length
    act(() => result.current.openSearch())
    expect(window.history.length).toBe(length)
    await back({ back: () => result.current.closeSearch() })
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("is what a conversation opened from it goes back to", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.openSearch())
    act(() => result.current.push({ v: "conv", id: 7 }))
    expect(address()).toBe("/mobile?tab=conversations&search=1&v=conv&id=7")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations&search=1")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("is one level of its own when the address is opened cold", () => {
    window.history.replaceState(
      null,
      "",
      "/mobile?tab=conversations&search=1&v=conv&id=7"
    )
    const { result } = renderHook(useMobileNavigator, { wrapper })
    const length = window.history.length
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=conversations&search=1")
    // The iOS app's swipe back takes it too.
    act(() => {
      window.dispatchEvent(new Event("codeg:native-back", { cancelable: true }))
    })
    expect(address()).toBe("/mobile?tab=conversations")
    expect(window.history.length).toBe(length)
  })

  it("goes with a tab chosen from it, its own included", () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.openSearch())
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations")
    act(() => result.current.openSearch())
    act(() => result.current.switchTab("settings"))
    expect(address()).toBe("/mobile?tab=settings")
  })

  it("leaves the conversation beside it, side by side", async () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.openSearch())
    expect(address()).toBe("/mobile?tab=conversations&search=1&v=conv&id=7")
    await back({ back: () => result.current.closeSearch() })
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    act(() => result.current.openSearch())
    await back({ back: () => result.current.switchTab("conversations") })
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    // Opened and closed twice, it left no entry a back would show nothing for.
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("keeps a push made while the search entry is unwinding", async () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.openSearch())
    act(() => {
      result.current.closeSearch()
      result.current.push({ v: "conv", id: 42 })
    })
    await settleHistory()
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=42")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("does not come back empty once it was closed", async () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.openSearch())
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.closeSearch())
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    await back(result.current)
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("opens beside a conversation another tab's address has", () => {
    window.history.replaceState(null, "", "/mobile?tab=settings&v=conv&id=7")
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("split"),
    })
    act(() => result.current.openSearch())
    expect(address()).toBe("/mobile?tab=conversations&search=1&v=conv&id=7")
  })

  it("stays when the conversation beside it is deleted", async () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.openSearch())
    act(() => useAppWorkspaceStore.getState().applyConversationRemove(7))
    act(() => result.current.back())
    expect(address()).toBe("/mobile?tab=conversations&search=1")
    // Closed, it does not bring back the deleted one from the entry below.
    await back({ back: () => result.current.closeSearch() })
    expect(address()).toBe("/mobile?tab=conversations")
  })
})

describe("useMobileNavigator, side by side", () => {
  it("brings back what a tab showed last when switched back to", () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("split"),
    })
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.switchTab("settings"))
    expect(address()).toBe("/mobile?tab=settings")
    act(() => result.current.push({ v: "page", route: "forge", ext: null }))
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    act(() => result.current.switchTab("settings"))
    expect(address()).toBe("/mobile?tab=settings&v=page&route=forge")
  })

  it("brings back the Settings page a tab showed last, drill-down and all", () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.switchTab("settings"))
    act(() =>
      result.current.push({ v: "settings", section: "agents", sub: null })
    )
    act(() =>
      result.current.push({
        v: "settings",
        section: "agents",
        sub: "claude_code",
      })
    )
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations")
    act(() => result.current.switchTab("settings"))
    expect(address()).toBe(
      "/mobile?tab=settings&v=settings&s=agents&sub=claude_code"
    )
    expect(result.current.location.view).toEqual({
      v: "settings",
      section: "agents",
      sub: "claude_code",
    })
  })

  it("leaves the tab shown as it is — the screen's own, whatever the address's", () => {
    window.history.replaceState(null, "", "/mobile?tab=tasks&v=conv&id=7")
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("wide"),
    })
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=tasks&v=conv&id=7")
  })

  it("does not bring back a draft, the task settings or a deleted conversation", () => {
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("split"),
    })
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.push({ v: "new", folderId: 3, chat: false }))
    act(() => result.current.switchTab("assistant"))
    // The conversation before the draft is what the tab had last.
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
    act(() => result.current.switchTab("tasks"))
    act(() => result.current.push({ v: "task-settings", folderId: "global" }))
    act(() => useAppWorkspaceStore.getState().applyConversationRemove(7))
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("goes to the tasks' page from their settings", () => {
    window.history.replaceState(
      null,
      "",
      "/mobile?tab=tasks&v=task-settings&folderId=global"
    )
    const { result } = renderHook(useMobileNavigator, {
      wrapper: laidOut("split"),
    })
    act(() => result.current.switchTab("tasks"))
    expect(address()).toBe("/mobile?tab=tasks")
  })

  it("keeps a phone's tabs bare", () => {
    const { result } = renderHook(useMobileNavigator, { wrapper })
    act(() => result.current.push({ v: "conv", id: 7 }))
    act(() => result.current.switchTab("settings"))
    act(() => result.current.switchTab("conversations"))
    expect(address()).toBe("/mobile?tab=conversations")
  })

  it("reveals the conversation pane when the row already shown is tapped again", () => {
    const activateConversationPane = vi.fn()
    const spy = vi
      .spyOn(workspaceContext, "useOptionalWorkspaceActions")
      .mockReturnValue({
        activateConversationPane,
      } as unknown as workspaceContext.WorkspaceActionsValue)
    try {
      const { result } = renderHook(useMobileNavigator, {
        wrapper: laidOut("split"),
      })
      act(() => result.current.push({ v: "conv", id: 7 }))
      expect(activateConversationPane).not.toHaveBeenCalled()
      act(() => result.current.push({ v: "conv", id: 7 }))
      expect(address()).toBe("/mobile?tab=conversations&v=conv&id=7")
      expect(activateConversationPane).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
