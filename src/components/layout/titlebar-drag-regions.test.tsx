import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import { appNavigation } from "@/lib/relay/open-app-path"
import { enterRelayShell, leaveRelayShell } from "@/lib/relay/testing"
import { isWindowDragPress } from "@/lib/window-drag-region"

const h = vi.hoisted(() => ({
  isMac: false,
  isWindows: true,
  isLinux: false,
  isMobile: false,
  openConversations: vi.fn(),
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
vi.mock("@/lib/platform", () => ({ isDesktop: () => true }))
vi.mock("@/lib/api", () => ({
  openSettingsWindow: vi.fn(async () => {}),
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
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: <T,>(
    selector: (s: { allFolders: never[]; branches: Map<number, string> }) => T
  ) => selector({ allFolders: [], branches: new Map() }),
}))
vi.mock("@/stores/tab-store", () => ({
  groupOfTab: () => "g-main",
  useVisibleConversationTabs: () => h.tabs,
  useVisibleConversationLayout: () => ({ type: "group", id: "g-main" }),
}))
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
    useTabStore: <T,>(selector: (s: Record<string, unknown>) => T) =>
      selector({ ...store, tabs: h.tabs }),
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

  it("keeps TabBar top padding (pt-1.5) and trailing wrapper draggable without stealing clicks from tabs or buttons", () => {
    renderWithIntl(<TabBar maximizeControl />)
    const tablist = screen.getByRole("tablist")
    const newBtn = screen.getByRole("button", { name: "New Conversation" })
    const trailingWrapper = newBtn.parentElement as HTMLElement
    const dragSpacer = newBtn.nextElementSibling as HTMLElement
    const maxBtn = screen.getByRole("button", { name: "Maximize" })
    const tabEl = screen.getByRole("tab")

    expect(isWindowDragPress(composedPathOf(tablist))).toBe(true)
    expect(isWindowDragPress(composedPathOf(trailingWrapper))).toBe(true)
    expect(isWindowDragPress(composedPathOf(dragSpacer))).toBe(true)
    expect(isWindowDragPress(composedPathOf(newBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(maxBtn))).toBe(false)
    expect(isWindowDragPress(composedPathOf(tabEl))).toBe(false)
  })
})
