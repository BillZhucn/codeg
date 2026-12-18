import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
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
  toggleConversationMaximized: vi.fn(),
  openNewConversationTab: vi.fn(),
  openChatModeTab: vi.fn(),
  openConversations: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  updateConversationTitle: vi.fn(),
  deleteConversation: vi.fn(),
  updateConversationStatus: vi.fn(),
  updateConversationPinned: vi.fn(),
  listConversationTags: vi.fn(async () => []),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => h.view,
  useWorkspaceActions: () => ({
    toggleConversationMaximized: h.toggleConversationMaximized,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => h.isMobile }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: h.activeFolder }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: h.openConversations }),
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
vi.mock("@/stores/tab-store", () => ({
  useVisibleConversationTabs: () => h.tabs,
}))
vi.mock("@/stores/conversation-runtime-store", () => ({
  getRuntimeSession: () => null,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    closeTab: vi.fn(),
    openNewConversationTab: h.openNewConversationTab,
    openChatModeTab: h.openChatModeTab,
    switchTab: vi.fn(),
  }),
  useTabStore: <T,>(
    selector: (s: { activeTabId: string | null; tabs: TabItemData[] }) => T
  ) => selector({ activeTabId: h.activeTabId, tabs: h.tabs }),
}))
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
    pinned: false,
    ...overrides,
  }
}

function renderTopBar(maximizeControl = true) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FocusSessionTopBar maximizeControl={maximizeControl} />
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
  h.tabsFollowFolder = false
  h.activeFolder = { id: 1, name: "repo", path: "/repo" }
  h.allFolders = [{ id: 1, name: "repo", path: "/repo", kind: "regular" }]
  h.tabs = [makeTab()]
  h.activeTabId = "tab-1"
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
})
