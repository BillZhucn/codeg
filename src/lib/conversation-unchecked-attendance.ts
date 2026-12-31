import { leafIds } from "@/lib/tab-group-layout"
import { useAskConversationStore } from "@/stores/ask-conversation-store"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import {
  setUncheckedAttendancePredicate,
  useConversationUncheckedStore,
} from "@/stores/conversation-unchecked-store"
import { folderScope, useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useTabStore, type TabItemInternal } from "@/stores/tab-store"
import { useWorkbenchRouteStore } from "@/stores/workbench-route-store"

export function isWindowAttended(): boolean {
  if (typeof document === "undefined") return false
  return document.visibilityState === "visible" && document.hasFocus()
}

function resolveTabConversationId(tab: TabItemInternal): number | null {
  return (
    tab.conversationId ??
    (tab.runtimeConversationId != null
      ? (useConversationRuntimeStore
          .getState()
          .byConversationId.get(tab.runtimeConversationId)?.dbConversationId ??
        null)
      : null)
  )
}

function pushConversationId(ids: number[], convId: number | null): void {
  if (convId != null && convId > 0 && !ids.includes(convId)) {
    ids.push(convId)
  }
}

function rectsOverlap(
  a: DOMRectReadOnly,
  b: DOMRectReadOnly,
  minPx = 4
): boolean {
  return (
    Math.min(a.right, b.right) - Math.max(a.left, b.left) >= minPx &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) >= minPx
  )
}

function entryIsVisiblyIntersecting(entry: IntersectionObserverEntry): boolean {
  return (
    entry.isIntersecting &&
    (entry.intersectionRatio == null ||
      entry.intersectionRatio === 0 ||
      entry.intersectionRatio >= 0.05)
  )
}

export function getCurrentlyAttendedConversationIds(): number[] {
  if (!isWindowAttended()) return []
  const route = useWorkbenchRouteStore.getState().route
  const ids: number[] = []
  const {
    conversationPaneVisible,
    dockedAskConversationId,
    canvasVisibleBySurface,
    tiledGroupVisibleTabIds,
  } = useConversationUncheckedStore.getState()

  if (route === "canvas") {
    for (const convId of canvasVisibleBySurface.values()) {
      pushConversationId(ids, convId)
    }
    return ids
  }
  if (route !== null && route !== "conversations") return []

  const tabState = useTabStore.getState()
  const activeTabId = tabState.activeTabId
  if (conversationPaneVisible !== false) {
    const allTabs = tabState.tabs ?? tabState.rawTabs ?? []
    const folderTabs = useFolderTabsStore.getState()
    const inScopeTabs = allTabs.filter(
      (t) => !folderTabs.enabled || folderScope(t.folderId) === folderTabs.scope
    )
    const layout = tabState.groupLayout
    if (layout != null && inScopeTabs.length > 0) {
      const leaves = leafIds(layout)
      const leafSet = new Set(leaves)
      const firstLeaf = leaves[0]
      const groupOf = tabState.groupOf ?? {}
      const groupSelection = tabState.groupSelection ?? {}
      const tileByGroup = tabState.tileByGroup ?? {}
      const tabsByGroup = new Map<string, TabItemInternal[]>()
      for (const tab of inScopeTabs) {
        const assigned = groupOf[tab.id]
        const groupId =
          assigned != null && leafSet.has(assigned) ? assigned : firstLeaf
        const bucket = tabsByGroup.get(groupId)
        if (bucket) bucket.push(tab)
        else tabsByGroup.set(groupId, [tab])
      }
      for (const groupId of leaves) {
        const groupTabs = tabsByGroup.get(groupId)
        if (!groupTabs || groupTabs.length === 0) continue
        if (tileByGroup[groupId] && groupTabs.length > 1) {
          const observedVisible = tiledGroupVisibleTabIds.get(groupId)
          if (observedVisible !== undefined) {
            for (const tab of groupTabs) {
              if (observedVisible.has(tab.id)) {
                pushConversationId(ids, resolveTabConversationId(tab))
              }
            }
            continue
          }
        }
        const selectedId = groupSelection[groupId]
        const visibleTab =
          (selectedId != null
            ? groupTabs.find((t) => t.id === selectedId)
            : undefined) ??
          (activeTabId != null
            ? groupTabs.find((t) => t.id === activeTabId)
            : undefined)
        if (visibleTab) {
          pushConversationId(ids, resolveTabConversationId(visibleTab))
        }
      }
    } else if (activeTabId != null) {
      const activeTab = inScopeTabs.find((t) => t.id === activeTabId)
      if (activeTab) {
        pushConversationId(ids, resolveTabConversationId(activeTab))
      }
    }
  }

  // A collapsed or background panel keeps its editor and its selection.
  // Only the question or child actually on screen counts as attended.
  pushConversationId(
    ids,
    useAskConversationStore.getState().visibleConversationId
  )
  pushConversationId(ids, dockedAskConversationId)

  return ids
}

export function observeTiledGroupsViewport(params: {
  containerEl: HTMLElement | null
  tileElements: ReadonlyMap<string, HTMLElement | null>
  tiledViewportKey: string
}): () => void {
  const { containerEl, tileElements, tiledViewportKey } = params
  const activeGroups = new Map<string, string[]>()
  if (tiledViewportKey) {
    for (const segment of tiledViewportKey.split("|")) {
      const colonIdx = segment.indexOf(":")
      if (colonIdx <= 0) continue
      const groupId = segment.slice(0, colonIdx)
      const tabIds = segment
        .slice(colonIdx + 1)
        .split(",")
        .filter(Boolean)
      if (tabIds.length > 1) {
        activeGroups.set(groupId, tabIds)
      }
    }
  }

  const store = useConversationUncheckedStore.getState()
  for (const existingGroupId of Array.from(
    store.tiledGroupVisibleTabIds.keys()
  )) {
    if (!activeGroups.has(existingGroupId)) {
      store.clearTiledGroupVisibleTabIds(existingGroupId)
    }
  }

  if (activeGroups.size === 0 || !containerEl) return () => {}

  const shells = Array.from(
    containerEl.querySelectorAll<HTMLElement>("[data-conv-group-shell]")
  )
  const cleanups: Array<() => void> = []

  for (const [groupId, tabIds] of activeGroups) {
    const shellEl =
      shells.find((el) => el.dataset.convGroupShell === groupId) ?? null
    if (!shellEl) continue

    const measureFromRects = (): ReadonlySet<string> | null => {
      const shellRect = shellEl.getBoundingClientRect()
      if (shellRect.width <= 0 || shellRect.height <= 0) return null
      const visible = new Set<string>()
      for (const tabId of tabIds) {
        const el = tileElements.get(tabId)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          rectsOverlap(rect, shellRect, 4)
        ) {
          visible.add(tabId)
        }
      }
      return visible
    }

    const syncFromRects = () => {
      const measured = measureFromRects()
      if (measured !== null) {
        useConversationUncheckedStore
          .getState()
          .setTiledGroupVisibleTabIds(groupId, measured)
      }
    }

    syncFromRects()

    const onScroll = () => {
      syncFromRects()
    }
    shellEl.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(syncFromRects)
      resizeObserver.observe(shellEl)
    }

    let intersectionObserver: IntersectionObserver | null = null
    if (typeof IntersectionObserver === "function") {
      const elementToTabId = new Map<Element, string>()
      const ioVisible = new Set<string>()
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          const measured = measureFromRects()
          if (measured !== null) {
            useConversationUncheckedStore
              .getState()
              .setTiledGroupVisibleTabIds(groupId, measured)
            return
          }
          for (const entry of entries) {
            const tabId = elementToTabId.get(entry.target)
            if (!tabId) continue
            if (entryIsVisiblyIntersecting(entry)) ioVisible.add(tabId)
            else ioVisible.delete(tabId)
          }
          useConversationUncheckedStore
            .getState()
            .setTiledGroupVisibleTabIds(groupId, new Set(ioVisible))
        },
        { root: shellEl, threshold: [0, 0.05] }
      )
      for (const tabId of tabIds) {
        const el = tileElements.get(tabId)
        if (!el) continue
        elementToTabId.set(el, tabId)
        intersectionObserver.observe(el)
      }
    }

    cleanups.push(() => {
      shellEl.removeEventListener("scroll", onScroll, { capture: true })
      resizeObserver?.disconnect()
      intersectionObserver?.disconnect()
    })
  }

  return () => {
    for (const cleanup of cleanups) cleanup()
  }
}

export function observeCanvasSurfaceViewport(params: {
  surfaceKey: string
  conversationId: number
  element: HTMLElement | null
}): () => void {
  const { surfaceKey, conversationId, element } = params
  if (!surfaceKey || conversationId <= 0) return () => {}

  const root = element?.closest(".react-flow") ?? null
  const measureCanvasRect = (): boolean | null => {
    if (!element || !root) return null
    const rootRect = root.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    if (
      rootRect.width <= 0 ||
      rootRect.height <= 0 ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return null
    }
    return rectsOverlap(rect, rootRect, 4)
  }

  const initial = measureCanvasRect()
  if (initial !== null) {
    useConversationUncheckedStore
      .getState()
      .setCanvasSurfaceConversation(surfaceKey, initial ? conversationId : null)
  }

  let observer: IntersectionObserver | null = null
  if (!element || typeof IntersectionObserver !== "function") {
    if (initial === null) {
      useConversationUncheckedStore
        .getState()
        .setCanvasSurfaceConversation(surfaceKey, conversationId)
    }
  } else {
    observer = new IntersectionObserver(
      (entries) => {
        const lastEntry = entries[entries.length - 1]
        if (!lastEntry) return
        const measured = measureCanvasRect()
        const visible =
          measured !== null ? measured : entryIsVisiblyIntersecting(lastEntry)
        useConversationUncheckedStore
          .getState()
          .setCanvasSurfaceConversation(
            surfaceKey,
            visible ? conversationId : null
          )
      },
      { root, threshold: [0, 0.05] }
    )
    observer.observe(element)
  }

  return () => {
    observer?.disconnect()
    useConversationUncheckedStore
      .getState()
      .setCanvasSurfaceConversation(surfaceKey, null)
  }
}

export function installUncheckedAttendancePredicate(): void {
  setUncheckedAttendancePredicate((id) =>
    getCurrentlyAttendedConversationIds().includes(id)
  )
}

installUncheckedAttendancePredicate()
