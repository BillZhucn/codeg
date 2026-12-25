import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import type { LayoutNode as TabGroupLayout } from "@/lib/tab-group-layout"
import {
  resetSessionViewModeStore,
  useSessionViewModeStore,
} from "@/stores/session-view-mode-store"

const h = vi.hoisted(() => ({
  view: {
    mode: "fusion" as "conversation" | "fusion",
    activePane: "conversation" as "conversation" | "files",
    filesMaximized: false,
    conversationMaximized: false,
  },
  isMobile: false,
  tabsFollowFolder: false,
  activeFolder: { id: 1, name: "repo", path: "/repo" } as {
    id: number
    name: string
    path: string
  } | null,
  allFolders: [{ id: 1, name: "repo", path: "/repo", kind: "regular" }] as {
    id: number
    name: string
    path: string
    kind: string
  }[],
  tabs: [] as TabItemData[],
  activeTabId: "tab-1" as string | null,
  groupOf: {} as Record<string, string>,
  groupLayout: { type: "group", id: "g-1" } as TabGroupLayout,
  groupSelection: {} as Record<string, string>,
  toggleConversationMaximized: vi.fn(),
  fileTabs: [] as unknown[],
  allFileTabs: undefined as unknown[] | undefined,
  activeFileTabId: null as string | null,
  previewFileTabIds: new Set<string>(),
  switchFileTab: vi.fn(),
  closeFileTab: vi.fn(),
  closeAllFileTabs: vi.fn(),
  closeFileTabsByIds: vi.fn(),
  activateFilePane: vi.fn(),
  openNewConversationTab: vi.fn(),
  openChatModeTab: vi.fn(),
  openConversations: vi.fn(),
  switchTab: vi.fn(),
  closeTab: vi.fn(),
  dissolveGroup: vi.fn(),
  unsplitAll: vi.fn(),
  toggleGroupOrientation: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  updateConversationTitle: vi.fn(),
  deleteConversation: vi.fn(),
  updateConversationStatus: vi.fn(),
  updateConversationPinned: vi.fn(),
  listConversationTags: vi.fn(async () => []),
  listSessionForgeWatches: vi.fn(async () => []),
  cancelSessionForgeWatch: vi.fn(async () => true),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => h.view,
  useWorkspaceActions: () => ({
    toggleConversationMaximized: h.toggleConversationMaximized,
  }),
  useOptionalWorkspaceFileTabs: () => ({
    fileTabs: h.fileTabs,
    allFileTabs: h.allFileTabs,
    activeFileTabId: h.activeFileTabId,
    previewFileTabIds: h.previewFileTabIds,
  }),
  useOptionalWorkspaceActions: () => ({
    switchFileTab: h.switchFileTab,
    closeFileTab: h.closeFileTab,
    closeAllFileTabs: h.closeAllFileTabs,
    closeFileTabsByIds: h.closeFileTabsByIds,
    activateFilePane: h.activateFilePane,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => h.isMobile }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: h.activeFolder }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: h.openConversations }),
  useOptionalWorkbenchRoute: () => ({ openConversations: h.openConversations }),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const getSnapshot = () => ({
    allFolders: h.allFolders,
    conversations: [],
    updateConversationLocal: vi.fn(),
    refreshConversations: vi.fn(),
  })
  const useStore = <T,>(selector: (s: ReturnType<typeof getSnapshot>) => T) =>
    selector(getSnapshot())
  useStore.getState = getSnapshot
  return { useAppWorkspaceStore: useStore }
})
vi.mock("@/stores/folder-tabs-store", () => ({
  useFolderTabsStore: <T,>(selector: (s: { enabled: boolean }) => T) =>
    selector({ enabled: h.tabsFollowFolder }),
}))
vi.mock("@/stores/tab-store", async () => {
  const { firstLeafId } = await import("@/lib/tab-group-layout")
  const getSnapshot = () => ({
    activeTabId: h.activeTabId,
    tabs: h.tabs,
    rawTabs: h.tabs,
    groupOf: h.groupOf,
    groupLayout: h.groupLayout,
    groupSelection: h.groupSelection,
    childSummaries: new Map(),
    openTab: vi.fn(),
    switchTab: h.switchTab,
  })
  const useTabStore = <T,>(
    selector: (s: ReturnType<typeof getSnapshot>) => T
  ) => selector(getSnapshot())
  useTabStore.getState = getSnapshot
  return {
    useTabStore,
    useVisibleConversationTabs: () => h.tabs,
    useVisibleConversationLayout: () => h.groupLayout,
    groupOfTab: (
      groupOf: Record<string, string>,
      layout: TabGroupLayout,
      tabId: string
    ) => groupOf[tabId] ?? firstLeafId(layout),
  }
})
vi.mock("@/stores/conversation-runtime-store", () => ({
  getRuntimeSession: () => null,
}))
vi.mock("@/contexts/tab-context", () => {
  const getSnapshot = () => ({
    activeTabId: h.activeTabId,
    tabs: h.tabs,
    groupOf: h.groupOf,
    groupLayout: h.groupLayout,
    groupSelection: h.groupSelection,
  })
  const useTabStore = <T,>(
    selector: (s: ReturnType<typeof getSnapshot>) => T
  ) => selector(getSnapshot())
  useTabStore.getState = getSnapshot
  return {
    useTabActions: () => ({
      closeTab: h.closeTab,
      openNewConversationTab: h.openNewConversationTab,
      openChatModeTab: h.openChatModeTab,
      switchTab: h.switchTab,
      dissolveGroup: h.dissolveGroup,
      unsplitAll: h.unsplitAll,
      toggleGroupOrientation: h.toggleGroupOrientation,
    }),
    useTabStore,
  }
})
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationHeaderFolderPicker: () => (
    <span data-testid="folder-picker">repo</span>
  ),
}))
vi.mock("@/components/conversations/session-details-dialog", () => ({
  SessionDetailsDialog: () => null,
}))

import { FocusSessionTopBar } from "./focus-session-top-bar"

function makeTab(overrides: Partial<TabItemData> = {}): TabItemData {
  return {
    id: "tab-1",
    kind: "conversation",
    conversationId: 42,
    agentType: "codex",
    title: "Refactor auth pipeline",
    status: "in_progress",
    folderId: 1,
    workingDir: "/repo",
    isPinned: false,
    ...overrides,
  }
}

function renderTopBar(maximizeControl = true, groupId?: string) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FocusSessionTopBar groupId={groupId} maximizeControl={maximizeControl} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  resetSessionViewModeStore()
  vi.clearAllMocks()
  h.view = {
    mode: "fusion",
    activePane: "conversation",
    filesMaximized: false,
    conversationMaximized: false,
  }
  h.isMobile = false
  h.fileTabs = []
  h.allFileTabs = undefined
  h.activeFileTabId = null
  h.previewFileTabIds = new Set()
  h.tabsFollowFolder = false
  h.activeFolder = { id: 1, name: "repo", path: "/repo" }
  h.allFolders = [{ id: 1, name: "repo", path: "/repo", kind: "regular" }]
  h.tabs = [makeTab()]
  h.activeTabId = "tab-1"
  h.groupOf = {}
  h.groupLayout = { type: "group", id: "g-1" }
  h.groupSelection = {}
})

describe("FocusSessionTopBar", () => {
  it("renders the hoisted session header with drag regions and action controls", () => {
    const { container } = renderTopBar(true)

    expect(screen.getByText("Refactor auth pipeline")).toBeTruthy()
    expect(screen.getByTestId("folder-picker")).toBeTruthy()
    expect(
      container.querySelectorAll("[data-tauri-drag-region]").length
    ).toBeGreaterThan(0)
    expect(
      screen.getByRole("button", { name: "New Conversation" })
    ).toBeTruthy()
    expect(screen.getByRole("button", { name: "Show tab bar" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Maximize" })).toBeTruthy()
  })

  it("switches to multi-tab mode when clicking Show tab bar", () => {
    renderTopBar()
    expect(useSessionViewModeStore.getState().mode).toBe("focus")

    fireEvent.click(screen.getByRole("button", { name: "Show tab bar" }))
    expect(useSessionViewModeStore.getState().mode).toBe("tabs")
  })

  it("opens a new conversation in the active tab folder or chat mode", () => {
    renderTopBar()
    fireEvent.click(screen.getByRole("button", { name: "New Conversation" }))
    expect(h.openConversations).toHaveBeenCalledTimes(1)
    expect(h.openNewConversationTab).toHaveBeenCalledWith(1, "/repo", {
      inheritFromActive: true,
    })

    h.openChatModeTab.mockClear()
    h.tabs = [makeTab({ isChat: true, folderId: 9, workingDir: "/tmp/chat" })]
    h.allFolders = [{ id: 9, name: "Chat", path: "/tmp/chat", kind: "chat" }]
    renderTopBar()
    fireEvent.click(
      screen.getAllByRole("button", { name: "New Conversation" })[1]
    )
    expect(h.openChatModeTab).toHaveBeenCalledTimes(1)
  })

  it("keeps a drag spacer and Show tab bar action when no tab is active", () => {
    h.tabs = []
    h.activeTabId = null
    const { container } = renderTopBar(false)

    expect(container.querySelector("[data-tauri-drag-region]")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Show tab bar" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Maximize" })).toBeNull()
  })

  it("supports split panes consistently in Focus Session mode", () => {
    h.tabs = [
      makeTab({ id: "tab-1", title: "Primary session" }),
      makeTab({ id: "tab-2", conversationId: 43, title: "Side ask session" }),
    ]
    h.activeTabId = "tab-1"
    h.groupOf = { "tab-1": "g-1", "tab-2": "g-2" }
    h.groupSelection = { "g-1": "tab-1", "g-2": "tab-2" }
    h.groupLayout = {
      type: "split",
      id: "split-1",
      orientation: "horizontal",
      ratios: [0.5, 0.5],
      children: [
        { type: "group", id: "g-1" },
        { type: "group", id: "g-2" },
      ],
    }

    renderTopBar(false, "g-2")

    // Tracks group g-2's selected tab, not the global active tab.
    expect(screen.getByText("Side ask session")).toBeTruthy()
    expect(screen.queryByText("Primary session")).toBeNull()
    // Switch-to-tab-bar icon renders only on the top-right group (maximizeControl).
    expect(screen.queryByRole("button", { name: "Show tab bar" })).toBeNull()

    // New conversation targets the split group.
    fireEvent.click(screen.getByRole("button", { name: "New Conversation" }))
    expect(h.openNewConversationTab).toHaveBeenCalledWith(1, "/repo", {
      inheritFromActive: true,
      targetGroup: "g-2",
    })

    // Pointer down switches focus to this group's selected tab.
    fireEvent.pointerDown(screen.getByText("Side ask session"))
    expect(h.switchTab).toHaveBeenCalledWith("tab-2")

    // Close button closes the sole conversation in the split group.
    fireEvent.click(screen.getByRole("button", { name: "Close Conversation" }))
    expect(h.closeTab).toHaveBeenCalledWith("tab-2")
  })

  it("dissolves a split group on close when the group holds multiple tabs", () => {
    h.tabs = [
      makeTab({ id: "tab-1", title: "Primary session" }),
      makeTab({ id: "tab-2", conversationId: 43, title: "Side A" }),
      makeTab({ id: "tab-3", conversationId: 44, title: "Side B" }),
    ]
    h.activeTabId = "tab-1"
    h.groupOf = { "tab-1": "g-1", "tab-2": "g-2", "tab-3": "g-2" }
    h.groupSelection = { "g-1": "tab-1", "g-2": "tab-2" }
    h.groupLayout = {
      type: "split",
      id: "split-1",
      orientation: "horizontal",
      ratios: [0.5, 0.5],
      children: [
        { type: "group", id: "g-1" },
        { type: "group", id: "g-2" },
      ],
    }

    renderTopBar(true, "g-2")
    expect(screen.getByRole("button", { name: "Show tab bar" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Maximize" })).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Unsplit" }))
    expect(h.dissolveGroup).toHaveBeenCalledWith("g-2")
  })

  it("shows open-files popover in conversation mode and when maximized with background tabs", () => {
    h.view = {
      mode: "conversation",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    h.allFileTabs = [
      {
        id: "file:/repo/bg.ts",
        kind: "file",
        folderId: 1,
        title: "bg.ts",
        description: "/repo/bg.ts",
        path: "/repo/bg.ts",
        language: "typescript",
        content: "",
        loading: false,
      },
    ]

    const convView = renderTopBar(true)
    expect(screen.getByTestId("file-tabs-group-trigger")).toHaveTextContent("1")
    convView.unmount()

    h.view = {
      mode: "fusion",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: true,
    }
    const maxView = renderTopBar(true)
    expect(screen.getByTestId("file-tabs-group-trigger")).toHaveTextContent("1")
    maxView.unmount()

    h.view = {
      mode: "fusion",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    const fusionView = renderTopBar(true)
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
    fusionView.unmount()

    h.view = {
      mode: "conversation",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    h.isMobile = true
    const mobileView = renderTopBar(true)
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
    mobileView.unmount()

    h.isMobile = false
    renderTopBar(false, "g-2")
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
  })
})
