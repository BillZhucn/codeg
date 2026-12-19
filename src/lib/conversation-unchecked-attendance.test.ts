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
})
