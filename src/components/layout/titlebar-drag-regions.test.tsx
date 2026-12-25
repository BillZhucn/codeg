import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import { appNavigation } from "@/lib/relay/open-app-path"
import { enterRelayShell, leaveRelayShell } from "@/lib/relay/testing"
import { isWindowDragPress } from "@/lib/window-drag-region"
import {
  resetConversationTagsStore,
  useConversationTagsStore,
} from "@/stores/conversation-tags-store"

const h = vi.hoisted(() => ({
  isMac: false,
  isWindows: true,
  isLinux: false,
  isMobile: false,
  openConversations: vi.fn(),
  allFolders: [
    {
      id: 1,
      name: "codeg",
      alias: "Main",
      path: "/repo",
      parent_id: null,
      kind: "regular",
    },
  ] as Array<{
    id: number
    name: string
    alias: string | null
    path: string
    parent_id: number | null
    kind: string
  }>,
  conversations: [
    {
      id: 1,
      folder_id: 1,
      tag_ids: [],
      git_branch: "fork/personal",
      pinned_at: null,
    },
  ] as Array<{
    id: number
    folder_id: number
    tag_ids: number[]
    git_branch: string | null
    pinned_at: string | null
  }>,
  tabs: [
    {
      id: "conv-1",
      kind: "conversation",
      folderId: 1,
      conversationId: 1,
      agentType: "claude_code",
      title: "Session 1",
      isPinned: false,
    },
  ] as TabItemData[],
}))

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

vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: true, toggle: vi.fn() }),
}))
vi.mock("@/contexts/search-dialog-context", () => ({
  useSearchDialog: () => ({ open: false, setOpen: vi.fn() }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 1, path: "/repo" } }),
}))
vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({ isOpen: false, toggle: vi.fn() }),
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ isOpen: false, toggle: vi.fn() }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    isConversations: true,
    openConversations: h.openConversations,
  }),
}))
vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => h.isMac }))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({
    isMac: h.isMac,
    isWindows: h.isWindows,
    isLinux: h.isLinux,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => h.isMobile,
}))
vi.mock("@/hooks/use-is-coarse-pointer", () => ({
  useIsCoarsePointer: () => false,
}))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: {
      toggle_sidebar: "mod+b",
      toggle_search: "mod+k",
      toggle_terminal: "mod+j",
      toggle_aux_panel: "mod+.",
      open_settings: "mod+,",
    },
  }),
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: vi.fn() }),
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: async () => false,
    onResized: async () => () => {},
    minimize: async () => {},
    toggleMaximize: async () => {},
    close: async () => {},
  }),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => true,
  subscribe: () => Promise.resolve(() => {}),
}))
vi.mock("@/lib/api", () => ({
  openSettingsWindow: vi.fn(async () => {}),
  updateConversationTitle: vi.fn(async () => {}),
  deleteConversation: vi.fn(async () => {}),
  updateConversationStatus: vi.fn(async () => {}),
  updateConversationPinned: vi.fn(async () => {}),
  listConversationTags: vi.fn(async () => []),
  listSessionForgeWatches: vi.fn(async () => []),
  cancelSessionForgeWatch: vi.fn(async () => true),
  moveConversations: vi.fn(async () => ({ moved: [], skipped: [] })),
}))
vi.mock("@/components/conversations/session-details-dialog", () => ({
  SessionDetailsDialog: () => null,
}))
vi.mock("@/components/layout/branch-dropdown", () => ({
  BranchDropdown: () => null,
}))
vi.mock("@/components/workbench/workbench-content", () => ({
  WorkbenchRouteChromeActions: () => null,
}))
vi.mock("@/components/extensions/mounts/workspace-actions", () => ({
  ExtensionWorkspaceActions: () => null,
  useExtensionWorkspaceActionsWidth: () => 0,
}))
vi.mock("@/components/extensions/page-actions", () => ({
  useExtensionPageActionsWidth: () => 0,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: "fusion",
    activePane: "conversation",
    filesMaximized: false,
    conversationMaximized: false,
  }),
  useWorkspaceActions: () => ({
    toggleConversationMaximized: vi.fn(),
  }),
  useOptionalWorkspaceFileTabs: () => null,
  useOptionalWorkspaceActions: () => null,
}))
vi.mock("@/stores/app-workspace-store", () => {
  const getSnapshot = () => ({
    folders: h.allFolders,
    allFolders: h.allFolders,
    conversations: h.conversations,
    branches: new Map<number, string>(),
    updateConversationLocal: vi.fn(),
    refreshConversations: vi.fn(),
  })
  const useAppWorkspaceStore = <T,>(
    selector: (s: ReturnType<typeof getSnapshot>) => T
  ) => selector(getSnapshot())
  useAppWorkspaceStore.getState = getSnapshot
  return { useAppWorkspaceStore }
})
vi.mock("@/stores/tab-store", () => ({
  groupOfTab: () => "g-main",
  useVisibleConversationTabs: () => h.tabs,
  useVisibleConversationLayout: () => ({ type: "group", id: "g-main" }),
}))
vi.mock("@/contexts/tab-context", () => {
  const getSnapshot = () => ({
    activeTabId: "conv-1",
    groupOf: {},
    groupLayout: { type: "group", id: "g-main" },
    groupSelection: { "g-main": "conv-1" },
    tileByGroup: {},
    tabDrag: null,
    tabs: h.tabs,
  })
  const useTabStore = <T,>(
    selector: (s: ReturnType<typeof getSnapshot>) => T
  ) => selector(getSnapshot())
  useTabStore.getState = getSnapshot
  return {
    useTabActions: () => ({
      switchTab: vi.fn(),
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      closeAllTabs: vi.fn(),
      pinTab: vi.fn(),
      toggleGroupTile: vi.fn(),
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
    useTabStore,
  }
})
vi.mock("@/components/tabs/tab-item", () => ({
  TabItem: ({ tab }: { tab: TabItemData }) => (
    <div data-tab-item data-tab-id={tab.id}>
      <div role="tab">{tab.title}</div>
    </div>
  ),
}))

import { AppTitleBar } from "./app-title-bar"
import { LeftEdgeChrome } from "./left-edge-chrome"
import { RightEdgeChrome } from "./right-edge-chrome"
import { FocusSessionTopBar } from "@/components/tabs/focus-session-top-bar"
import { TabBar } from "@/components/tabs/tab-bar"
import { WorkbenchPageTitle } from "@/components/workbench/workbench-page-title"

function composedPathOf(target: Element): EventTarget[] {
  const path: EventTarget[] = []
  for (let el: Element | null = target; el; el = el.parentElement) {
    path.push(el)
  }
  return path
}

function renderWithIntl(ui: ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

const tauri = window as unknown as { __TAURI_INTERNALS__?: unknown }

describe("Top-bar window drag regions", () => {
  beforeEach(() => {
    tauri.__TAURI_INTERNALS__ = {}
    h.isMac = false
    h.isWindows = true
    h.isLinux = false
    h.isMobile = false
  })

  afterEach(() => {
    resetConversationTagsStore()
    leaveRelayShell()
    delete tauri.__TAURI_INTERNALS__
    vi.restoreAllMocks()
  })

  it("keeps LeftEdgeChrome padding and button gaps draggable while buttons stay clickable", () => {
    const { container } = renderWithIntl(<LeftEdgeChrome />)
    const outer = container.firstElementChild as HTMLElement
    const searchBtn = screen.getByRole("button", { name: "Search" })
    const buttonGroup = searchBtn.parentElement as HTMLElement

    expect(isWindowDragPress(composedPathOf(outer))).toBe(true)
    expect(isWindowDragPress(composedPathOf(buttonGroup))).toBe(true)
    expect(isWindowDragPress(composedPathOf(searchBtn))).toBe(false)
  })

  it("keeps RightEdgeChrome padding and gaps draggable without changing the first drag-region child", () => {
    const { container } = renderWithIntl(<RightEdgeChrome />)
    const cluster = container.firstElementChild as HTMLElement
    const settingsBtn = screen.getByRole("button", { name: /Open Settings/ })
    const buttonGroup = settingsBtn.parentElement as HTMLElement

    expect(cluster.querySelector("[data-tauri-drag-region]")).toBe(
      cluster.firstElementChild
    )
    expect(
      isWindowDragPress(composedPathOf(cluster.firstElementChild as Element))
    ).toBe(true)
    expect(isWindowDragPress(composedPathOf(buttonGroup))).toBe(true)
    expect(isWindowDragPress(composedPathOf(settingsBtn))).toBe(false)
  })

  it("keeps AppTitleBar draggable across the left flex-1 area even when a narrow left button renders", () => {
    renderWithIntl(
      <AppTitleBar
        left={<button type="button">Menu</button>}
        center={<span>Settings</span>}
      />
    )
    const menuBtn = screen.getByRole("button", { name: "Menu" })
    const leftFiller = menuBtn.parentElement as HTMLElement

    expect(isWindowDragPress(composedPathOf(leftFiller))).toBe(true)
    expect(isWindowDragPress(composedPathOf(menuBtn))).toBe(false)
  })

  it("renders a relay in-place close control on AppTitleBar when embedded in the Shell", () => {
    delete tauri.__TAURI_INTERNALS__
    enterRelayShell(null)
    const assign = vi
      .spyOn(appNavigation, "assign")
      .mockImplementation(() => {})
    sessionStorage.setItem("codeg_in_place_return_path", "/workspace?pa=today")

    renderWithIntl(<AppTitleBar center={<span>Settings</span>} />)
    const closeBtn = screen.getByRole("button", { name: "Close window" })
    fireEvent.click(closeBtn)

    expect(assign).toHaveBeenCalledWith("/workspace?pa=today")
  })

  it("keeps WorkbenchPageTitle container and static heading draggable while back button is clickable", () => {
    const { container } = renderWithIntl(<WorkbenchPageTitle title="Tasks" />)
    const root = container.firstElementChild as HTMLElement
    const heading = screen.getByRole("heading", { name: "Tasks" })
    const backBtn = screen.getByRole("button", {
      name: "Back to Conversations",
    })

    expect(isWindowDragPress(composedPathOf(root))).toBe(true)
    expect(isWindowDragPress(composedPathOf(heading))).toBe(true)
    expect(isWindowDragPress(composedPathOf(backBtn))).toBe(false)
  })

  it("keeps a dedicated window drag band outside the reorder list and below the tools", () => {
    renderWithIntl(<TabBar maximizeControl />)
    const tablist = screen.getByRole("tablist")
    const newBtn = screen.getByRole("button", { name: "New Conversation" })
    const trailingWrapper = newBtn.parentElement as HTMLElement
    const dragSpacer = newBtn.nextElementSibling as HTMLElement
    const maxBtn = screen.getByRole("button", { name: "Maximize" })
    const tabEl = screen.getByRole("tab")

    const band = tablist.parentElement!.querySelector(
      "[data-tab-window-drag]"
    ) as HTMLElement
    expect(band).toHaveClass("absolute", "inset-x-0", "top-0", "h-3", "z-20")
    expect(tablist).not.toContainElement(band)
    expect(trailingWrapper).toHaveClass("z-30")
    expect(isWindowDragPress(composedPathOf(band))).toBe(true)
    expect(isWindowDragPress(composedPathOf(tablist))).toBe(true)
    expect(isWindowDragPress(composedPathOf(trailingWrapper))).toBe(true)
    expect(isWindowDragPress(composedPathOf(dragSpacer))).toBe(true)
    expect(isWindowDragPress(composedPathOf(newBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(maxBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(tabEl))).toBe(false)
  })

  it("includes the drag band in the same drop target as its split tabs", () => {
    renderWithIntl(<TabBar groupId="g-main" />)
    const tab = screen.getByRole("tab")
    const target = tab.closest("[data-conv-group-strip]")
    expect(target).toHaveAttribute("data-conv-group-strip", "g-main")
    expect(target!.querySelector("[data-tab-window-drag]")).toBeInTheDocument()
  })

  it("keeps FocusSessionTopBar static breadcrumb, alias, chevron, title, branch chip, and gaps draggable while buttons stay clickable", () => {
    useConversationTagsStore.setState({
      branchTag: { enabled: true, color: "#0969da" },
    })
    const { container } = renderWithIntl(<FocusSessionTopBar maximizeControl />)
    const root = container.firstElementChild as HTMLElement
    const aliasText = screen.getByText(/Main/)
    const bracketName = screen.getByText(/\[ codeg \]/)
    const titleEl = screen.getByText("Session 1")
    const branchChip = container.querySelector(
      "[data-branch-chip]"
    ) as HTMLElement
    const branchIcon = branchChip.querySelector("svg") as SVGElement
    const branchText = branchChip.querySelector("[dir='ltr']") as HTMLElement
    const tagsWrapper = branchChip.parentElement as HTMLElement
    const chevron = root.querySelector("svg.lucide-chevron-right") as SVGElement
    const tagsBtn = screen.getByRole("button", { name: "Add tags" })
    const newBtn = screen.getByRole("button", { name: "New Conversation" })
    const switchBtn = screen.getByRole("button", { name: "Show tab bar" })
    const moreBtn = screen.getByRole("button", { name: "More actions" })
    const maxBtn = screen.getByRole("button", { name: "Maximize" })
    const rightActions = newBtn.parentElement as HTMLElement
    const trailingSpacer = tagsWrapper.nextElementSibling as HTMLElement

    expect(isWindowDragPress(composedPathOf(root))).toBe(true)
    expect(isWindowDragPress(composedPathOf(aliasText))).toBe(true)
    expect(isWindowDragPress(composedPathOf(bracketName))).toBe(true)
    expect(chevron).toHaveClass("pointer-events-none")
    expect(isWindowDragPress(composedPathOf(titleEl))).toBe(true)
    expect(isWindowDragPress(composedPathOf(branchChip))).toBe(true)
    expect(branchIcon).toHaveClass("pointer-events-none")
    expect(isWindowDragPress(composedPathOf(branchText))).toBe(true)
    expect(isWindowDragPress(composedPathOf(tagsWrapper))).toBe(true)
    expect(isWindowDragPress(composedPathOf(rightActions))).toBe(true)
    expect(isWindowDragPress(composedPathOf(trailingSpacer))).toBe(true)
    expect(isWindowDragPress(composedPathOf(tagsBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(newBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(switchBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(moreBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(maxBtn))).toBe(false)
  })

  it("keeps WorkbenchPageTitle static leading, heading, subtitle, and tablist gaps draggable while buttons and tabs stay clickable", () => {
    renderWithIntl(
      <WorkbenchPageTitle
        title="Harness"
        leading={<span data-testid="leading-chip">Lead</span>}
        trail={
          <>
            <span data-testid="trail-subtitle">Sub</span>
            <div role="tablist" data-testid="trail-tablist">
              <button type="button" role="tab">
                MCP
              </button>
            </div>
          </>
        }
      />
    )
    const leading = screen.getByTestId("leading-chip")
    const heading = screen.getByRole("heading", { name: "Harness" })
    const subtitle = screen.getByTestId("trail-subtitle")
    const tablist = screen.getByTestId("trail-tablist")
    const tabBtn = screen.getByRole("tab", { name: "MCP" })
    const backBtn = screen.getByRole("button", {
      name: "Back to Conversations",
    })

    expect(isWindowDragPress(composedPathOf(leading))).toBe(true)
    expect(isWindowDragPress(composedPathOf(heading))).toBe(true)
    expect(isWindowDragPress(composedPathOf(subtitle))).toBe(true)
    expect(isWindowDragPress(composedPathOf(tablist))).toBe(true)
    expect(isWindowDragPress(composedPathOf(tabBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(backBtn))).toBe(false)
  })

  it("keeps nested static elements inside AppTitleBar left slot draggable while buttons stay clickable", () => {
    renderWithIntl(
      <AppTitleBar
        left={
          <div>
            <button type="button">Menu</button>
            <span data-testid="left-static">Workspace</span>
          </div>
        }
        center={<span>Settings</span>}
      />
    )
    const menuBtn = screen.getByRole("button", { name: "Menu" })
    const staticLabel = screen.getByTestId("left-static")
    const slotWrapper = staticLabel.parentElement?.parentElement as HTMLElement

    expect(isWindowDragPress(composedPathOf(staticLabel))).toBe(true)
    expect(isWindowDragPress(composedPathOf(slotWrapper))).toBe(true)
    expect(isWindowDragPress(composedPathOf(menuBtn))).toBe(false)
  })
})
