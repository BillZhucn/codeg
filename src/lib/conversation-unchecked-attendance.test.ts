import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  getCurrentlyAttendedConversationIds,
  observeCanvasSurfaceViewport,
  observeTiledGroupsViewport,
} from "./conversation-unchecked-attendance"
import { useAskConversationStore } from "@/stores/ask-conversation-store"
import {
  resetConversationUncheckedStore,
  useConversationUncheckedStore,
} from "@/stores/conversation-unchecked-store"
import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useTabStore, type TabItemInternal } from "@/stores/tab-store"
import { useWorkbenchRouteStore } from "@/stores/workbench-route-store"

function makeTab(conversationId: number, folderId = 1): TabItemInternal {
  return {
    id: `conv-${conversationId}`,
    kind: "conversation",
    folderId,
    conversationId,
    agentType: "codex",
    title: `conv-${conversationId}`,
    isPinned: false,
  }
}

describe("getCurrentlyAttendedConversationIds", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    resetConversationUncheckedStore()
    useWorkbenchRouteStore.setState({ route: "conversations" })
    useFolderTabsStore.setState({ enabled: false, scope: "global" })
    useAskConversationStore.getState().reset()
    useTabStore.setState({
      rawTabs: [makeTab(10)],
      tabs: [makeTab(10)],
      activeTabId: "conv-10",
      groupLayout: { type: "group", id: "g-main" },
      groupOf: {},
      groupSelection: {},
      tileByGroup: {},
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetConversationUncheckedStore()
  })

  it("includes activeTab when the conversation pane is visible", () => {
    useConversationUncheckedStore.getState().setConversationPaneVisible(true)
    expect(getCurrentlyAttendedConversationIds()).toEqual([10])
  })

  it("excludes activeTab when the conversation pane is hidden while keeping open ask surfaces", () => {
    useConversationUncheckedStore.getState().setConversationPaneVisible(false)
    useConversationUncheckedStore.setState({ dockedAskConversationId: 77 })
    const panel = useAskConversationStore.getState()
    panel.openExisting({
      kind: "ask",
      parentConversationId: 10,
      conversationId: 88,
      agentType: "codex",
      folderId: 1,
      workingDir: "/repo",
    })
    expect(getCurrentlyAttendedConversationIds()).toEqual([77])
    panel.setVisibleConversationId(88)
    expect(getCurrentlyAttendedConversationIds()).toEqual([88, 77])
    panel.setVisibleConversationId(null)
    expect(getCurrentlyAttendedConversationIds()).toEqual([77])
  })

  it("returns empty when route is not conversations or window lacks focus", () => {
    useWorkbenchRouteStore.setState({ route: "tasks" })
    expect(getCurrentlyAttendedConversationIds()).toEqual([])

    useWorkbenchRouteStore.setState({ route: "conversations" })
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    expect(getCurrentlyAttendedConversationIds()).toEqual([])
  })

  it("includes visible selected tabs across split groups while respecting folder scope and pane visibility", () => {
    const tabs = [
      makeTab(10, 1),
      makeTab(20, 1),
      makeTab(30, 1),
      makeTab(40, 2),
    ]
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "conv-10",
      groupLayout: {
        type: "split",
        id: "s-1",
        orientation: "horizontal",
        ratios: [0.5, 0.5],
        children: [
          { type: "group", id: "g-1" },
          { type: "group", id: "g-2" },
        ],
      },
      groupOf: {
        "conv-10": "g-1",
        "conv-20": "g-2",
        "conv-30": "g-2",
        "conv-40": "g-2",
      },
      groupSelection: {
        "g-1": "conv-10",
        "g-2": "conv-20",
      },
    })

    // Both split-group selections (10 and 20) are visible; unselected tab 30 is not.
    expect(getCurrentlyAttendedConversationIds()).toEqual([10, 20])

    // Out-of-scope selected tab 40 is excluded when folder tabs are scoped to folder 1.
    useFolderTabsStore.setState({ enabled: true, scope: 1 })
    useTabStore.setState({
      groupSelection: {
        "g-1": "conv-10",
        "g-2": "conv-40",
      },
    })
    expect(getCurrentlyAttendedConversationIds()).toEqual([10])

    // When the conversation pane is hidden, split-group selections are excluded too.
    useFolderTabsStore.setState({ enabled: false, scope: "global" })
    useConversationUncheckedStore.getState().setConversationPaneVisible(false)
    expect(getCurrentlyAttendedConversationIds()).toEqual([])
  })

  it("excludes unobserved excess tiles and updates attended tiles from viewport intersection on scroll", () => {
    const tabs = [makeTab(10, 1), makeTab(20, 1), makeTab(30, 1)]
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "conv-10",
      groupLayout: { type: "group", id: "g-main" },
      groupOf: {
        "conv-10": "g-main",
        "conv-20": "g-main",
        "conv-30": "g-main",
      },
      groupSelection: { "g-main": "conv-10" },
      tileByGroup: { "g-main": true },
    })

    // Without viewport intersection data, fall back to the selected tab only.
    expect(getCurrentlyAttendedConversationIds()).toEqual([10])

    const container = document.createElement("div")
    const shell = document.createElement("div")
    shell.dataset.convGroupShell = "g-main"
    container.appendChild(shell)
    const tile10 = document.createElement("div")
    const tile20 = document.createElement("div")
    const tile30 = document.createElement("div")
    shell.append(tile10, tile20, tile30)

    const rect = (left: number, right: number) =>
      ({
        left,
        right,
        top: 0,
        bottom: 600,
        width: right - left,
        height: 600,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect

    let scrollOffset = 0
    shell.getBoundingClientRect = () => rect(0, 800)
    tile10.getBoundingClientRect = () =>
      rect(0 - scrollOffset, 400 - scrollOffset)
    tile20.getBoundingClientRect = () =>
      rect(400 - scrollOffset, 800 - scrollOffset)
    tile30.getBoundingClientRect = () =>
      rect(800 - scrollOffset, 1200 - scrollOffset)

    const dispose = observeTiledGroupsViewport({
      containerEl: container,
      tileElements: new Map([
        ["conv-10", tile10],
        ["conv-20", tile20],
        ["conv-30", tile30],
      ]),
      tiledViewportKey: "g-main:conv-10,conv-20,conv-30",
    })

    expect(getCurrentlyAttendedConversationIds()).toEqual([10, 20])

    scrollOffset = 400
    shell.dispatchEvent(new Event("scroll"))
    expect(getCurrentlyAttendedConversationIds()).toEqual([20, 30])

    useConversationUncheckedStore.getState().setConversationPaneVisible(false)
    expect(getCurrentlyAttendedConversationIds()).toEqual([])

    dispose()
  })

  it("includes visible canvas drawer and on-screen canvas detail nodes while excluding offscreen nodes", () => {
    const canvasRoot = document.createElement("div")
    canvasRoot.className = "react-flow"
    const visibleNode = document.createElement("div")
    const offscreenNode = document.createElement("div")
    canvasRoot.append(visibleNode, offscreenNode)

    const rect = (left: number, right: number, top = 0, bottom = 500) =>
      ({
        left,
        right,
        top,
        bottom,
        width: right - left,
        height: bottom - top,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect

    canvasRoot.getBoundingClientRect = () => rect(0, 1000, 0, 800)
    visibleNode.getBoundingClientRect = () => rect(100, 500, 100, 500)
    offscreenNode.getBoundingClientRect = () => rect(1200, 1600, 100, 500)

    useWorkbenchRouteStore.setState({ route: "canvas" })
    useConversationUncheckedStore
      .getState()
      .setCanvasSurfaceConversation("canvas-drawer", 55)
    const disposeVisible = observeCanvasSurfaceViewport({
      surfaceKey: "canvas-detail-node:1",
      conversationId: 66,
      element: visibleNode,
    })
    const disposeOffscreen = observeCanvasSurfaceViewport({
      surfaceKey: "canvas-detail-node:2",
      conversationId: 77,
      element: offscreenNode,
    })

    expect(getCurrentlyAttendedConversationIds()).toEqual([55, 66])

    useWorkbenchRouteStore.setState({ route: "tasks" })
    expect(getCurrentlyAttendedConversationIds()).toEqual([])

    useWorkbenchRouteStore.setState({ route: "canvas" })
    disposeVisible()
    expect(getCurrentlyAttendedConversationIds()).toEqual([55])

    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    expect(getCurrentlyAttendedConversationIds()).toEqual([])

    disposeOffscreen()
  })
})
