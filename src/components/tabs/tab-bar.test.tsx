import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

import enMessages from "@/i18n/messages/en.json"
import type { TabItem as TabItemData } from "@/contexts/tab-context"

const h = vi.hoisted(() => ({
  view: {
    mode: "fusion" as "conversation" | "fusion",
    activePane: "conversation" as "conversation" | "files",
    filesMaximized: false,
    conversationMaximized: false,
  },
  isMobile: false,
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
  openConversations: vi.fn(),
  tabs: [] as TabItemData[],
  moves: vi.fn(),
  groupOf: {} as Record<string, string>,
  visibleLayout: { type: "group", id: "g-main" } as unknown,
  groupLayout: { type: "group", id: "g-main" } as unknown,
  toggleGroupTile: vi.fn(),
  allFolders: [] as never[],
  branches: new Map<number, string>(),
}))

// The strip is a Reorder.Group; the drag machinery is motion's, not ours, and
// none of it is what these tests are about. Strip the motion-only props so the
// rest (role, className, data-*, handlers) still reaches the DOM.
vi.mock("motion/react", () => {
  const MOTION_ONLY = new Set([
    "as",
    "values",
    "onReorder",
    "axis",
    "drag",
    "dragControls",
    "dragListener",
    "whileDrag",
    "value",
  ])
  const passthrough = ({
    children,
    ...rest
  }: Record<string, unknown> & { children?: ReactNode }) => (
    <div
      {...Object.fromEntries(
        Object.entries(rest).filter(([key]) => !MOTION_ONLY.has(key))
      )}
    >
      {children}
    </div>
  )
  return { Reorder: { Group: passthrough, Item: passthrough } }
})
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
vi.mock("@/hooks/use-is-coarse-pointer", () => ({
  useIsCoarsePointer: () => false,
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: h.openConversations }),
  useOptionalWorkbenchRoute: () => ({ openConversations: h.openConversations }),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const getSnapshot = () => ({
    allFolders: h.allFolders,
    branches: h.branches,
    conversations: [],
  })
  const useStore = <T,>(selector: (s: ReturnType<typeof getSnapshot>) => T) =>
    selector(getSnapshot())
  useStore.getState = getSnapshot
  return { useAppWorkspaceStore: useStore }
})
// One group holds every tab: the unsplit layout.
vi.mock("@/stores/tab-store", () => {
  const getSnapshot = () => ({
    activeTabId: "conv-1",
    tabs: h.tabs,
    rawTabs: h.tabs,
    childSummaries: new Map(),
    openTab: vi.fn(),
    switchTab: vi.fn(),
  })
  const useTabStore = <T,>(
    selector: (s: ReturnType<typeof getSnapshot>) => T
  ) => selector(getSnapshot())
  useTabStore.getState = getSnapshot
  return {
    useTabStore,
    groupOfTab: (_groups: unknown, _layout: unknown, tabId: string) =>
      h.groupOf[tabId] ?? "g-main",
    useVisibleConversationTabs: () => h.tabs,
    useVisibleConversationLayout: () => h.visibleLayout,
  }
})
vi.mock("@/contexts/tab-context", () => {
  const store = {
    activeTabId: "conv-1",
    groupOf: {},
    groupLayout: { type: "group", id: "g-main" },
    groupSelection: { "g-main": "conv-1" },
    tileByGroup: {},
    tabDrag: null,
  }
  return {
    useTabActions: () => ({
      switchTab: vi.fn(),
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      closeAllTabs: vi.fn(),
      pinTab: vi.fn(),
      toggleGroupTile: h.toggleGroupTile,
      splitTab: vi.fn(),
      moveTabToGroup: vi.fn(),
      toggleGroupOrientation: vi.fn(),
      dissolveGroup: vi.fn(),
      unsplitAll: vi.fn(),
      reorderTabs: vi.fn(),
      reorderGroupTabs: vi.fn(),
      updateTabDrag: vi.fn(),
      endTabDrag: vi.fn(),
      openNewConversationTab: vi.fn(),
      openChatModeTab: vi.fn(),
    }),
    useTabStore: <T,>(selector: (s: Record<string, unknown>) => T) =>
      selector({ ...store, groupLayout: h.groupLayout, tabs: h.tabs }),
  }
})
// The tab itself is not what these tests are about.
vi.mock("./tab-item", () => ({
  TabItem: ({
    tab,
    onToggleTile,
    isSplit,
    moveTargets,
  }: {
    tab: TabItemData
    onToggleTile: () => void
    isSplit: boolean
    moveTargets: { groupId: string }[]
  }) => {
    h.moves(tab.id, moveTargets)
    return (
      <div
        data-tab-id={tab.id}
        data-split={String(isSplit)}
        data-move-targets={moveTargets
          .map((target) => target.groupId)
          .join(",")}
      >
        {tab.title}
        <button onClick={onToggleTile}>Tile</button>
      </div>
    )
  },
}))

import { TabBar } from "./tab-bar"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"

function conversationTab(id: string): TabItemData {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId: 1,
    agentType: "claude_code",
    title: id,
    isPinned: false,
  }
}

function renderStrip(props: Parameters<typeof TabBar>[0] = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TabBar {...props} />
    </NextIntlClientProvider>
  )
}

const maximizeButton = () => screen.queryByRole("button", { name: "Maximize" })
const restoreButton = () => screen.queryByRole("button", { name: "Restore" })

beforeEach(() => {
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
  h.groupOf = {}
  h.visibleLayout = { type: "group", id: "g-main" }
  h.groupLayout = { type: "group", id: "g-main" }
  h.toggleGroupTile.mockClear()
  h.tabs = [conversationTab("conv-1")]
  h.moves.mockClear()
  h.toggleConversationMaximized.mockClear()
})

it("keeps the same move targets for idle tabs when another tab changes", () => {
  h.tabs.push(conversationTab("conv-2"))
  const strip = renderStrip()
  const original = h.moves.mock.calls.find(([id]) => id === "conv-2")![1]
  expect(original).toEqual([])
  h.moves.mockClear()
  h.tabs = [{ ...h.tabs[0], title: "Updated" }, h.tabs[1]]
  strip.rerender(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TabBar />
    </NextIntlClientProvider>
  )
  expect(h.moves.mock.calls.find(([id]) => id === "conv-2")![1]).toBe(original)
})

describe("TabBar — maximize/restore", () => {
  it("maximizes the conversation column from the unsplit strip beside a file column", () => {
    renderStrip({ maximizeControl: true })
    const button = maximizeButton()
    expect(button).not.toBeNull()
    expect(button).toHaveAttribute("aria-pressed", "false")
    // The file strip's glyphs: outward arrows to maximize, inward to restore.
    expect(button!.querySelector("svg.lucide-maximize-2")).not.toBeNull()
    expect(button!.querySelector("svg.lucide-minimize-2")).toBeNull()
    // Shown only while the pointer is over its column (globals.css).
    expect(button).toHaveClass("ws-column-hover-reveal")
    fireEvent.click(button!)
    expect(h.toggleConversationMaximized).toHaveBeenCalledTimes(1)
  })

  it("reads Restore, pressed, while the conversation is maximized", () => {
    h.view.conversationMaximized = true
    renderStrip({ maximizeControl: true })
    expect(maximizeButton()).toBeNull()
    const button = restoreButton()
    expect(button).toHaveAttribute("aria-pressed", "true")
    expect(button!.querySelector("svg.lucide-minimize-2")).not.toBeNull()
    expect(button!.querySelector("svg.lucide-maximize-2")).toBeNull()
    fireEvent.click(button!)
    expect(h.toggleConversationMaximized).toHaveBeenCalledTimes(1)
  })

  // Like the file strip's: with no file column there is nothing to cover.
  it("is not offered without a file column", () => {
    h.view.mode = "conversation"
    renderStrip({ maximizeControl: true })
    expect(maximizeButton()).toBeNull()
    expect(restoreButton()).toBeNull()
  })

  // The column has one button: while split only the top-right group's strip
  // (the one the panel passes the control to) carries it.
  it("appears only on the strip given the control", () => {
    const other = renderStrip({ groupId: "g-main" })
    expect(maximizeButton()).toBeNull()
    other.unmount()

    renderStrip({ groupId: "g-main", maximizeControl: true })
    expect(maximizeButton()).not.toBeNull()
  })

  it("is not offered on mobile, which shows one pane at a time", () => {
    h.isMobile = true
    renderStrip({ maximizeControl: true })
    expect(maximizeButton()).toBeNull()
  })

  // Same arrangement as the file strip: tabs, then the new-tab button, the
  // window-drag spacer, and maximize flush right.
  it("sits flush right, after the drag spacer", () => {
    renderStrip({ maximizeControl: true })
    const button = maximizeButton()!
    expect(button.nextElementSibling).toBeNull()
    const spacer = button.previousElementSibling
    expect(spacer).toHaveAttribute("data-tauri-drag-region")
    expect(spacer?.previousElementSibling).toBe(
      screen.getByRole("button", { name: "New Conversation" })
    )
  })
})

it("targets the actual visible group when the projected strip is unsplit", () => {
  h.groupOf = { "conv-1": "g-second" }
  renderStrip()
  fireEvent.click(screen.getByRole("button", { name: "Tile" }))
  expect(h.toggleGroupTile).toHaveBeenCalledWith("g-second")
})

// Tabs follow the folder: the strip takes its groups from the on-screen view
// (`useVisibleConversationLayout`), not the store's raw layout, which can still
// hold another folder's groups before the tab set is known. Groups that are
// not on screen are no move targets, and the strip offers no split-only
// actions.
it("offers only on-screen groups as split targets", () => {
  h.groupLayout = {
    type: "split",
    id: "s",
    orientation: "horizontal",
    ratios: [0.5, 0.5],
    children: [
      { type: "group", id: "g-main" },
      { type: "group", id: "g-other-worktree" },
    ],
  }
  h.visibleLayout = { type: "group", id: "g-main" }
  renderStrip()
  const tab = document.querySelector('[data-tab-id="conv-1"]')!
  expect(tab).toHaveAttribute("data-split", "false")
  expect(tab).toHaveAttribute("data-move-targets", "")
})

it("lists every on-screen group while the visible layout is split", () => {
  h.visibleLayout = {
    type: "split",
    id: "s",
    orientation: "horizontal",
    ratios: [0.5, 0.5],
    children: [
      { type: "group", id: "g-main" },
      { type: "group", id: "g-second" },
    ],
  }
  renderStrip({ groupId: "g-main" })
  const tab = document.querySelector('[data-tab-id="conv-1"]')!
  expect(tab).toHaveAttribute("data-split", "true")
  expect(tab).toHaveAttribute("data-move-targets", "g-second")
})

describe("TabBar — tabs follow the folder", () => {
  afterEach(() => resetFolderTabsStore())
  const newConversation = () =>
    screen.queryByRole("button", { name: "New Conversation" })

  it("keeps the unsplit strip and its new-conversation button for a folder with nothing open", () => {
    h.tabs = []
    act(() => useFolderTabsStore.setState({ enabled: true, scope: 1 }))
    renderStrip({ maximizeControl: true })
    expect(newConversation()).not.toBeNull()
    // Nothing on screen to maximize over the file column.
    expect(maximizeButton()).toBeNull()
  })

  it("still renders nothing for an empty strip in normal mode, or an empty split group", () => {
    h.tabs = []
    const normal = renderStrip()
    expect(newConversation()).toBeNull()
    normal.unmount()
    act(() => useFolderTabsStore.setState({ enabled: true, scope: 1 }))
    renderStrip({ groupId: "g-main" })
    expect(newConversation()).toBeNull()
  })
})

describe("TabBar — open-files popover", () => {
  it("shows open-files trigger only on maximizeControl strip in conversation or maximized mode on desktop", () => {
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

    h.view = {
      mode: "conversation",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    const convView = renderStrip({ maximizeControl: true })
    expect(screen.getByTestId("file-tabs-group-trigger")).toHaveTextContent("1")
    convView.unmount()

    h.view = {
      mode: "fusion",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: true,
    }
    const maxView = renderStrip({ maximizeControl: true })
    expect(screen.getByTestId("file-tabs-group-trigger")).toHaveTextContent("1")
    maxView.unmount()

    h.view = {
      mode: "fusion",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    const normalFusion = renderStrip({ maximizeControl: true })
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
    normalFusion.unmount()

    h.view = {
      mode: "conversation",
      activePane: "conversation",
      filesMaximized: false,
      conversationMaximized: false,
    }
    h.isMobile = true
    const mobileView = renderStrip({ maximizeControl: true })
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
    mobileView.unmount()

    h.isMobile = false
    renderStrip({ groupId: "g-main" })
    expect(screen.queryByTestId("file-tabs-group-trigger")).toBeNull()
  })
})
