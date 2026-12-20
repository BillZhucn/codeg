import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getCurrentlyAttendedConversationIds } from "./conversation-unchecked-attendance"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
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
    useAskConversationDrawerStore.setState({
      target: null,
      discardArmed: false,
      creatingKey: null,
    })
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
    useAskConversationDrawerStore.setState({
      target: {
        contextKey: "ask-drawer-88",
        kind: "ask",
        parentConversationId: 10,
        conversationId: 88,
        agentType: "codex",
        folderId: 1,
        workingDir: "/repo",
        initialSend: null,
      },
    })

    expect(getCurrentlyAttendedConversationIds()).toEqual([88, 77])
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

  it("includes visible tiled members when tileByGroup is enabled while respecting scope and pane visibility", () => {
    const tabs = [makeTab(10, 1), makeTab(20, 1), makeTab(30, 2)]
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

    expect(getCurrentlyAttendedConversationIds()).toEqual([10, 20, 30])

    useFolderTabsStore.setState({ enabled: true, scope: 1 })
    expect(getCurrentlyAttendedConversationIds()).toEqual([10, 20])

    useConversationUncheckedStore.getState().setConversationPaneVisible(false)
    expect(getCurrentlyAttendedConversationIds()).toEqual([])
  })
})
