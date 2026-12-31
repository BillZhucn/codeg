import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

import enMessages from "@/i18n/messages/en.json"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"
import type { DetectedService } from "@/lib/browser/types"

import { useTabStore, type TabItem } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  resetSessionFileTabsStore,
  useSessionFileTabsStore,
} from "@/stores/session-file-tabs-store"
import { isWindowDragPress } from "@/lib/window-drag-region"

const mocks = vi.hoisted(() => ({
  openBrowserTab: vi.fn(() => "browser:new"),
  openFilePreview: vi.fn(() => Promise.resolve("/abs/path")),
  openFileDialog: vi.fn(() => Promise.resolve<string | string[] | null>(null)),
  browserListServices: vi.fn(() => Promise.resolve<DetectedService[]>([])),
  switchFileTab: vi.fn(),
  closeFileTab: vi.fn(),
  closeAllFileTabs: vi.fn(),
  closeFileTabsByIds: vi.fn(),
  activateFilePane: vi.fn(),
  fileTabs: [] as FileWorkspaceTab[],
  allFileTabs: undefined as FileWorkspaceTab[] | undefined,
  activeFileTabId: undefined as string | null | undefined,
  previewFileTabIds: new Set<string>(),
  browserState: null as { url: string; title: string } | null,
  linkedAsks: null as Array<{ id: number; title: string | null }> | null,
}))

let desktop = true
let remoteDesktop = false
let browserAvailable = true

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
  return {
    Reorder: { Group: passthrough, Item: passthrough },
    useDragControls: () => ({ start: vi.fn() }),
  }
})

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => desktop,
  isRemoteDesktopMode: () => remoteDesktop,
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  openFileDialog: mocks.openFileDialog,
}))
vi.mock("@/lib/browser/browser-api", () => ({
  browserListServices: mocks.browserListServices,
}))
vi.mock("@/lib/browser/use-browser-capabilities", () => ({
  useBrowserCapabilities: () => ({ available: browserAvailable }),
}))
// Null by default: a record-only tab is the state a restored or not-yet-shown
// tab is in, and it is what the "+" produces. Set `mocks.browserState` for the
// cases that need a live page behind the record.
vi.mock("@/lib/browser/browser-tab-store", () => ({
  useBrowserTabState: () => mocks.browserState,
}))
vi.mock("@/components/browser/browser-agent-access", () => ({
  AGENT_MARK: "agent-mark",
}))
vi.mock("@/hooks/use-is-coarse-pointer", () => ({
  useIsCoarsePointer: () => false,
}))
vi.mock("@/hooks/use-ask-conversations", () => ({
  useLinkedConversations: () => mocks.linkedAsks,
}))
vi.mock("@/contexts/workspace-context", () => {
  const actions = () => ({
    switchFileTab: mocks.switchFileTab,
    closeFileTab: mocks.closeFileTab,
    closeOtherFileTabs: vi.fn(),
    closeAllFileTabs: mocks.closeAllFileTabs,
    closeFileTabsByIds: mocks.closeFileTabsByIds,
    reorderFileTabs: vi.fn(),
    toggleFilesMaximized: vi.fn(),
    openFilePreview: mocks.openFilePreview,
    openBrowserTab: mocks.openBrowserTab,
    activateFilePane: mocks.activateFilePane,
  })
  const fileTabs = () => ({
    fileTabs: mocks.fileTabs,
    allFileTabs: mocks.allFileTabs,
    activeFileTabId:
      mocks.activeFileTabId !== undefined
        ? mocks.activeFileTabId
        : (mocks.fileTabs[0]?.id ?? null),
    previewFileTabIds: mocks.previewFileTabIds,
  })
  return {
    useWorkspaceActions: actions,
    useOptionalWorkspaceActions: actions,
    useWorkspaceFileTabs: fileTabs,
    useOptionalWorkspaceFileTabs: fileTabs,
    useWorkspaceView: () => ({ mode: "fusion", filesMaximized: false }),
  }
})

import {
  ConversationTopBarOpenFilesPopover,
  FileWorkspaceTabBar,
} from "./file-workspace-tab-bar"
import { decorPartOf } from "@/lib/theme-decor/test-parts"

function fileTab(path: string): FileWorkspaceTab {
  return {
    id: `file:${path}`,
    kind: "file",
    folderId: null,
    title: path.split("/").pop() ?? path,
    description: path,
    path,
    language: "typescript",
    content: "",
    loading: false,
  } as FileWorkspaceTab
}

function htmlTab(path: string, content: string): FileWorkspaceTab {
  return {
    ...fileTab(path),
    language: "html",
    content,
  } as FileWorkspaceTab
}

function browserTab(url: string, title = url): FileWorkspaceTab {
  return {
    id: "browser:abc",
    kind: "browser",
    folderId: null,
    title,
    description: null,
    path: null,
    language: "browser",
    content: "",
    loading: false,
    readonly: true,
    browser: { initialUrl: url, openerTabId: null, profile: "default" },
  } as FileWorkspaceTab
}

function renderStrip() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FileWorkspaceTabBar />
    </NextIntlClientProvider>
  )
}

// jsdom has no `PointerEvent`; Radix reads `button` off the event, so a real
// `MouseEvent` under the pointer-event name is what opens the menu.
async function openAddMenu() {
  const trigger = screen.getByRole("button", { name: "New tab" })
  await act(async () => {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      fireEvent(
        trigger,
        new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  desktop = true
  remoteDesktop = false
  browserAvailable = true
  resetSessionFileTabsStore()
  mocks.fileTabs = [fileTab("/repo/a.ts")]
  mocks.allFileTabs = undefined
  mocks.previewFileTabIds = new Set<string>()
  mocks.browserState = null
  mocks.linkedAsks = null
  vi.clearAllMocks()
  mocks.openFileDialog.mockResolvedValue(null)
  mocks.browserListServices.mockResolvedValue([])
})

function detectedService(
  url: string,
  source: DetectedService["source"] = "terminal"
): DetectedService {
  return {
    url,
    origin: new URL(url).origin,
    authority: new URL(url).host,
    ownerWindow: "main",
    source,
    terminalId: "t1",
  }
}

describe("FileWorkspaceTabBar — the add-tab '+'", () => {
  it("opens an empty browser tab", async () => {
    renderStrip()
    await openAddMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Browser tab" }).click()
    })
    // The blank page, not a home page: an empty tab with a focused address bar.
    expect(mocks.openBrowserTab).toHaveBeenCalledWith("about:blank")
  })

  it("opens the file the native picker returned, as an absolute path", async () => {
    mocks.openFileDialog.mockResolvedValue("/repo/src/../src/notes.md")
    renderStrip()
    await openAddMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Open file…" }).click()
    })
    expect(mocks.openFileDialog).toHaveBeenCalledWith({ title: "Open file" })
    expect(mocks.openFilePreview).toHaveBeenCalledWith("/repo/src/notes.md")
  })

  it("does nothing when the picker is dismissed", async () => {
    renderStrip()
    await openAddMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Open file…" }).click()
    })
    expect(mocks.openFilePreview).not.toHaveBeenCalled()
  })

  it("drops the browser row when there is no built-in browser", async () => {
    browserAvailable = false
    renderStrip()
    await openAddMenu()
    expect(screen.queryByRole("menuitem", { name: "Browser tab" })).toBeNull()
    expect(
      screen.getByRole("menuitem", { name: "Open file…" })
    ).toBeInTheDocument()
  })

  it("drops the picker row where a native dialog would pick the wrong machine", async () => {
    remoteDesktop = true
    renderStrip()
    await openAddMenu()
    expect(screen.queryByRole("menuitem", { name: "Open file…" })).toBeNull()
    expect(
      screen.getByRole("menuitem", { name: "Browser tab" })
    ).toBeInTheDocument()
  })

  it("lists the local servers running now, and opens one", async () => {
    mocks.browserListServices.mockResolvedValue([
      detectedService("http://localhost:5173/"),
      detectedService("http://127.0.0.1:8000/", "agent"),
    ])
    renderStrip()
    await openAddMenu()
    // Asked when the menu opened, not held from an earlier answer: a server
    // that has stopped is already out of what the backend returns.
    expect(mocks.browserListServices).toHaveBeenCalledTimes(1)
    const entry = screen.getByRole("menuitem", { name: /localhost:5173/ })
    // Where it came from is on the row, so a server an agent started is not
    // mistaken for one the person started.
    expect(
      screen.getByRole("menuitem", { name: /127\.0\.0\.1:8000/ })
    ).toHaveTextContent("Agent")
    await act(async () => {
      entry.click()
    })
    expect(mocks.openBrowserTab).toHaveBeenCalledWith("http://localhost:5173/")
  })

  it("shows no local-server section when nothing is running", async () => {
    renderStrip()
    await openAddMenu()
    expect(screen.queryByText("Local servers")).toBeNull()
  })

  it("does not ask for local servers where there is no browser to open them in", async () => {
    browserAvailable = false
    renderStrip()
    await openAddMenu()
    expect(mocks.browserListServices).not.toHaveBeenCalled()
  })

  // Those servers were started by THIS computer's terminals; a window bound
  // to a remote codeg-server runs its terminals on that host.
  it("does not offer this computer's servers in a remote workspace window", async () => {
    remoteDesktop = true
    mocks.browserListServices.mockResolvedValue([
      detectedService("http://localhost:5173/"),
    ])
    renderStrip()
    await openAddMenu()
    expect(mocks.browserListServices).not.toHaveBeenCalled()
    expect(screen.queryByText("Local servers")).toBeNull()
  })

  it("hides itself entirely rather than opening an empty menu", () => {
    desktop = false
    browserAvailable = false
    renderStrip()
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull()
    expect(document.querySelector("[data-tab-window-drag]")).toBeNull()
    // The strip itself still renders — this is the button's own gate.
    expect(screen.getByRole("tablist")).toBeInTheDocument()
  })
})

describe("FileWorkspaceTabBar — an empty browser tab", () => {
  it("names itself instead of showing 'about:blank'", () => {
    mocks.fileTabs = [browserTab("about:blank")]
    renderStrip()
    expect(screen.getByRole("tab")).toHaveTextContent("New tab")
    expect(screen.getByRole("tab")).not.toHaveTextContent("about:blank")
  })

  it("carries no address in its tooltip — there is none to show", () => {
    mocks.fileTabs = [browserTab("about:blank")]
    renderStrip()
    expect(screen.getByRole("tab").title).not.toContain("about:blank")
  })

  // A tab opened empty keeps `about:blank` as its record title for life — the
  // record is stamped once, and there was no host to name it after. So once
  // it has gone somewhere, the record title is the one thing that must NOT be
  // shown: the page it names is not the page it is on.
  it("names the host, not 'about:blank', once it has navigated", () => {
    mocks.fileTabs = [browserTab("about:blank")]
    // A page that never says its title — a JSON endpoint, a directory index —
    // and every page for as long as a navigation is in flight.
    mocks.browserState = {
      url: "https://example.com/api/items.json",
      title: "",
    }
    renderStrip()
    const tab = screen.getByRole("tab")
    expect(tab).not.toHaveTextContent("about:blank")
    expect(tab).not.toHaveTextContent("New tab")
    expect(tab).toHaveTextContent("example.com")
    expect(tab.title).toBe("example.com\nhttps://example.com/api/items.json")
  })
})

describe("FileWorkspaceTabBar — a previewed HTML file", () => {
  const PAGE = "<!doctype html><title>NETRUNNER // ACCESS TERMINAL</title><p>x"

  it("is named by the document, with the file behind it on hover", () => {
    mocks.fileTabs = [htmlTab("/repo/site/index.html", PAGE)]
    mocks.previewFileTabIds = new Set(["file:/repo/site/index.html"])
    renderStrip()
    const tab = screen.getByRole("tab")
    expect(tab).toHaveTextContent("NETRUNNER // ACCESS TERMINAL")
    expect(tab).not.toHaveTextContent("index.html")
    // Browser-tab shape: what it is, then where it lives, one per line.
    expect(tab.title).toBe(
      "NETRUNNER // ACCESS TERMINAL\n/repo/site/index.html"
    )
  })

  it("takes a theme's look of a tab on its island", () => {
    mocks.fileTabs = [htmlTab("/repo/site/index.html", PAGE)]
    renderStrip()
    const tab = screen.getByRole("tab")
    expect(decorPartOf(tab, "tab")).toBe(tab)
  })

  it("is named by the file while its source is showing", () => {
    // The tab is an editor then, and `index.html` is what is being edited.
    mocks.fileTabs = [htmlTab("/repo/site/index.html", PAGE)]
    renderStrip()
    const tab = screen.getByRole("tab")
    expect(tab).toHaveTextContent("index.html")
    expect(tab).not.toHaveTextContent("NETRUNNER")
    expect(tab.title).toBe("/repo/site/index.html")
  })

  it("keeps the file name when the document has no title of its own", () => {
    mocks.fileTabs = [htmlTab("/repo/site/index.html", "<p>no title here")]
    mocks.previewFileTabIds = new Set(["file:/repo/site/index.html"])
    renderStrip()
    expect(screen.getByRole("tab")).toHaveTextContent("index.html")
  })

  it("leaves a previewed markdown file alone", () => {
    // Only HTML has a document title; a `# heading` is not one, and reading
    // one out of the source would rename the tab on every keystroke.
    const md = { ...fileTab("/repo/notes.md"), language: "markdown" }
    mocks.fileTabs = [md as FileWorkspaceTab]
    mocks.previewFileTabIds = new Set(["file:/repo/notes.md"])
    renderStrip()
    expect(screen.getByRole("tab")).toHaveTextContent("notes.md")
  })
})

describe("FileWorkspaceTabBar — browser tab hover", () => {
  it("gives the full title and the address, one per line", () => {
    mocks.fileTabs = [
      browserTab(
        "https://example.com/docs",
        "A page title far too long for the tab"
      ),
    ]
    renderStrip()
    // The label in the strip is always cut short (a page title is a sentence)
    // and the address appears nowhere in the strip, so hovering has to supply
    // both — that is the whole point of the tooltip on this tab kind.
    expect(screen.getByRole("tab").title).toBe(
      "A page title far too long for the tab\nhttps://example.com/docs"
    )
  })
})

describe("FileWorkspaceTabBar — session groups & quick close", () => {
  beforeEach(() => {
    useTabStore.setState({ tabs: [], rawTabs: [], activeTabId: null })
  })

  it("closes all files in one click from the strip button", async () => {
    mocks.fileTabs = [fileTab("/repo/a.ts"), fileTab("/repo/b.ts")]
    renderStrip()
    await act(async () => {
      screen.getByTestId("file-tabs-close-all").click()
    })
    expect(mocks.closeAllFileTabs).toHaveBeenCalledTimes(1)
  })

  it("groups open files by session and batch-closes a session group", async () => {
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Fix auth",
      isPinned: true,
    }
    const convB: TabItem = {
      id: "tab-b",
      kind: "conversation",
      conversationId: 102,
      agentType: "claude_code",
      folderId: 1,
      title: "Refactor UI",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA, convB],
      rawTabs: [convA, convB],
      activeTabId: "tab-a",
    })
    mocks.fileTabs = [
      {
        ...fileTab("/repo/a1.ts"),
        openedByTabId: "tab-a",
        openedByConversationId: 101,
        openedByAgentType: "codex",
        openedBySessionTitle: "Fix auth",
      },
      {
        ...fileTab("/repo/b1.ts"),
        openedByTabId: "tab-b",
        openedByConversationId: 102,
        openedByAgentType: "claude_code",
        openedBySessionTitle: "Refactor UI",
      },
      {
        ...fileTab("/repo/b2.ts"),
        openedByTabId: "tab-b",
        openedByConversationId: 102,
        openedByAgentType: "claude_code",
        openedBySessionTitle: "Refactor UI",
      },
    ]
    renderStrip()

    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })
    const groups = screen.getAllByTestId("file-session-group")
    expect(groups).toHaveLength(2)
    expect(groups[0]).toHaveTextContent("Fix auth")
    expect(groups[0]).toHaveTextContent("Current")
    expect(groups[1]).toHaveTextContent("Refactor UI")

    const closeGroupButtons = screen.getAllByTestId("close-file-session-group")
    await act(async () => {
      closeGroupButtons[1].click()
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenCalledWith([
      "file:/repo/b1.ts",
      "file:/repo/b2.ts",
    ])

    await act(async () => {
      screen.getByTestId("file-tabs-keep-current").click()
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenLastCalledWith([
      "file:/repo/b1.ts",
      "file:/repo/b2.ts",
    ])
  })

  it("keeps files together after the same session changes agent and its old tab is gone", async () => {
    const current: TabItem = {
      id: "new-tab",
      kind: "conversation",
      conversationId: 101,
      agentType: "claude_code",
      folderId: 1,
      title: "Fresh title",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [current],
      rawTabs: [current],
      activeTabId: current.id,
    })
    useAppWorkspaceStore.setState({
      conversations: [
        {
          id: 101,
          folder_id: 1,
          agent_type: "claude_code",
          title: "Fresh title",
        } as never,
      ],
    })
    mocks.fileTabs = [
      {
        ...fileTab("/repo/old.ts"),
        openedByTabId: "retired-tab",
        openedByConversationId: 101,
        openedByAgentType: "codex",
        openedBySessionTitle: "Old title",
      },
      {
        ...fileTab("/repo/new.ts"),
        openedByTabId: current.id,
        openedByConversationId: 101,
        openedByAgentType: "claude_code",
      },
      {
        ...fileTab("/repo/other.ts"),
        openedByConversationId: 102,
        openedByAgentType: "codex",
        openedBySessionTitle: "Other",
      },
    ]
    renderStrip()
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })
    const groups = screen.getAllByTestId("file-session-group")
    expect(groups).toHaveLength(2)
    expect(groups[0]).toHaveTextContent("Fresh title")
    expect(groups[0]).toHaveTextContent("Current")
    expect(groups[0]).toHaveTextContent("old.ts")
    expect(groups[0]).toHaveTextContent("new.ts")
    await act(async () => {
      screen.getAllByTestId("close-file-session-group")[0].click()
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenCalledWith([
      "file:/repo/old.ts",
      "file:/repo/new.ts",
    ])
  })

  it("keeps restored session tab groups intact and ignores unrelated workspace conversation updates", async () => {
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Fix auth",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA],
      rawTabs: [convA],
      activeTabId: "tab-a",
    })
    useAppWorkspaceStore.setState({
      conversations: [
        {
          id: 999,
          folder_id: 1,
          agent_type: "codex",
          title: "Unrelated session",
        } as never,
      ],
    })
    mocks.fileTabs = [
      {
        ...fileTab("/repo/a1.ts"),
        openedByTabId: "tab-a",
        openedByConversationId: 101,
        openedByAgentType: "codex",
        openedBySessionTitle: "Fix auth",
      },
    ]

    renderStrip()
    await act(async () => {
      useAppWorkspaceStore.setState({
        conversations: [
          {
            id: 999,
            folder_id: 1,
            agent_type: "codex",
            title: "Unrelated session renamed",
          } as never,
        ],
      })
    })

    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })
    const groups = screen.getAllByTestId("file-session-group")
    expect(groups).toHaveLength(1)
    expect(groups[0]).toHaveTextContent("Fix auth")
  })

  it("reads docked ask tab labels from linked conversations and falls back to workspace store when detached", async () => {
    useAppWorkspaceStore.setState({ conversations: [] })
    mocks.fileTabs = [
      {
        id: "ask:77",
        kind: "ask",
        folderId: 1,
        title: "Initial question",
        description: null,
        path: null,
        language: "ask",
        content: "",
        loading: false,
        readonly: true,
        ask: {
          kind: "ask",
          conversationId: 77,
          parentConversationId: 101,
          agentType: "codex",
          folderId: 1,
          workingDir: "/repo",
        },
      } as FileWorkspaceTab,
    ]
    mocks.linkedAsks = [{ id: 77, title: "Initial question" }]

    const { rerender } = renderStrip()
    expect(screen.getByText("Initial question")).toBeInTheDocument()

    // Linked child renames do not land in app-workspace-store.
    await act(async () => {
      mocks.linkedAsks = [{ id: 77, title: "Renamed linked question" }]
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <FileWorkspaceTabBar />
        </NextIntlClientProvider>
      )
    })
    expect(screen.getByText("Renamed linked question")).toBeInTheDocument()
    expect(screen.queryByText("Initial question")).not.toBeInTheDocument()

    // Once detached from parent, the linked list drops the row and store lookup takes over.
    await act(async () => {
      mocks.linkedAsks = []
      useAppWorkspaceStore.setState({
        conversations: [
          {
            id: 77,
            folder_id: 1,
            agent_type: "codex",
            title: "Detached question",
          } as never,
        ],
      })
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <FileWorkspaceTabBar />
        </NextIntlClientProvider>
      )
    })
    expect(screen.getByText("Detached question")).toBeInTheDocument()
  })

  it("lists background session groups in popover and scopes keep-current / close to each session", async () => {
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Session A",
      isPinned: true,
    }
    const convB: TabItem = {
      id: "tab-b",
      kind: "conversation",
      conversationId: 102,
      agentType: "claude_code",
      folderId: 1,
      title: "Session B",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA, convB],
      rawTabs: [convA, convB],
      activeTabId: "tab-a",
    })
    const sharedTab = fileTab("/repo/shared.ts")
    const onlyBTab = fileTab("/repo/only-b.ts")
    mocks.fileTabs = [sharedTab]
    mocks.allFileTabs = [sharedTab, onlyBTab]
    useSessionFileTabsStore.setState({
      enabled: true,
      fileRefs: {
        "conv:101": [sharedTab.id],
        "conv:102": [sharedTab.id, onlyBTab.id],
      },
      fileSelection: {
        "conv:101": sharedTab.id,
        "conv:102": onlyBTab.id,
      },
    })

    renderStrip()
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })

    const groups = screen.getAllByTestId("file-session-group")
    expect(groups).toHaveLength(2)
    expect(groups[0]).toHaveTextContent("Session A")
    expect(groups[1]).toHaveTextContent("Session B")

    // Keep current session files closes Session B's refs with sessionScope: "conv:102"
    // so shared.ts is NOT torn down from Session A.
    await act(async () => {
      screen.getByTestId("file-tabs-keep-current").click()
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenCalledWith(
      [sharedTab.id, onlyBTab.id],
      { sessionScope: "conv:102" }
    )
  })

  it("passes allScopes when closing the ungrouped group in session mode", async () => {
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Session A",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA],
      rawTabs: [convA],
      activeTabId: "tab-a",
    })
    const sessionTab = fileTab("/repo/in-a.ts")
    const orphanTab = fileTab("/repo/canvas-bg.ts")
    mocks.fileTabs = [sessionTab]
    mocks.allFileTabs = [sessionTab, orphanTab]
    useSessionFileTabsStore.setState({
      enabled: true,
      fileRefs: {
        "conv:101": [sessionTab.id],
      },
      fileSelection: {
        "conv:101": sessionTab.id,
      },
    })

    renderStrip()
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })

    const closeGroupButtons = screen.getAllByTestId("close-file-session-group")
    expect(closeGroupButtons).toHaveLength(2)
    await act(async () => {
      closeGroupButtons[1].click()
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenCalledWith([orphanTab.id], {
      allScopes: true,
    })
  })

  it("switches to background session when clicking its header or file row without copying into current session", async () => {
    mocks.switchFileTab.mockClear()
    mocks.activateFilePane.mockClear()
    const openTabSpy = vi.spyOn(useTabStore.getState(), "openTab")
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Session A",
      isPinned: true,
    }
    const convB: TabItem = {
      id: "tab-b",
      kind: "conversation",
      conversationId: 102,
      agentType: "claude_code",
      folderId: 1,
      title: "Session B",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA, convB],
      rawTabs: [convA, convB],
      activeTabId: "tab-a",
    })
    useAppWorkspaceStore.setState({
      conversations: [
        {
          id: 103,
          folder_id: 2,
          agent_type: "antigravity",
          title: "Closed Session C",
        } as never,
      ],
    })
    const sharedTab = fileTab("/repo/shared.ts")
    const onlyBTab = fileTab("/repo/only-b.ts")
    const onlyCTab = fileTab("/repo2/only-c.ts")
    mocks.fileTabs = [sharedTab]
    mocks.allFileTabs = [sharedTab, onlyBTab, onlyCTab]
    mocks.activeFileTabId = sharedTab.id
    useSessionFileTabsStore.setState({
      enabled: true,
      fileRefs: {
        "conv:101": [sharedTab.id],
        "conv:102": [sharedTab.id, onlyBTab.id],
        "conv:103": [onlyCTab.id],
      },
      fileSelection: {
        "conv:101": sharedTab.id,
        "conv:102": sharedTab.id,
        "conv:103": onlyCTab.id,
      },
    })

    renderStrip()
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })

    // Shared row is highlighted only in the current group, not background groups.
    const groups = screen.getAllByTestId("file-session-group")
    expect(groups).toHaveLength(3)
    const activeRowInA = groups[0].querySelector(
      "button[title='/repo/shared.ts']"
    )?.parentElement
    const rowInB = groups[1].querySelector(
      "button[title='/repo/shared.ts']"
    )?.parentElement
    expect(activeRowInA?.className).toContain("bg-accent")
    expect(rowInB?.className).not.toContain("bg-accent ")

    // Clicking Session C header opens the closed conversation from app-workspace-store.
    const switchButtons = screen.getAllByTestId("switch-file-session-group")
    expect(switchButtons).toHaveLength(2)
    await act(async () => {
      switchButtons[1].click()
    })
    expect(openTabSpy).toHaveBeenCalledWith(
      2,
      103,
      "antigravity",
      false,
      "Closed Session C"
    )
    expect(mocks.switchFileTab).not.toHaveBeenCalled()

    // Re-open and click only-b.ts under Session B: switches to B, selects only-b.ts, activates file pane.
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "only-b.ts" }))
    })
    expect(openTabSpy).toHaveBeenCalledWith(1, 102, "claude_code", false)
    expect(useSessionFileTabsStore.getState().fileSelection["conv:102"]).toBe(
      onlyBTab.id
    )
    expect(mocks.activateFilePane).toHaveBeenCalledTimes(1)
    expect(mocks.switchFileTab).not.toHaveBeenCalled()
    expect(useSessionFileTabsStore.getState().fileRefs["conv:101"]).toEqual([
      sharedTab.id,
    ])
    openTabSpy.mockRestore()
  })

  it("closes all tabs across all scopes when clicking Close All in popover from an empty session", async () => {
    mocks.closeFileTabsByIds.mockClear()
    const convA: TabItem = {
      id: "tab-a",
      kind: "conversation",
      conversationId: 101,
      agentType: "codex",
      folderId: 1,
      title: "Session A",
      isPinned: true,
    }
    const convEmpty: TabItem = {
      id: "tab-empty",
      kind: "conversation",
      conversationId: 109,
      agentType: "codex",
      folderId: 1,
      title: "Empty Session",
      isPinned: true,
    }
    useTabStore.setState({
      tabs: [convA, convEmpty],
      rawTabs: [convA, convEmpty],
      activeTabId: "tab-empty",
    })
    const tab1 = fileTab("/repo/a.ts")
    const tab2 = fileTab("/repo/b.ts")
    mocks.fileTabs = []
    mocks.allFileTabs = [tab1, tab2]
    mocks.activeFileTabId = null
    useSessionFileTabsStore.setState({
      enabled: true,
      fileRefs: {
        "conv:101": [tab1.id, tab2.id],
      },
      fileSelection: {
        "conv:101": tab1.id,
      },
    })

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ConversationTopBarOpenFilesPopover variant="focus" />
      </NextIntlClientProvider>
    )
    await act(async () => {
      screen.getByTestId("file-tabs-group-trigger").click()
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close All" }))
    })
    expect(mocks.closeFileTabsByIds).toHaveBeenCalledWith([tab1.id, tab2.id], {
      allScopes: true,
    })
  })

  it("keeps FileWorkspaceTabBar trailing wrapper draggable while tab buttons stay clickable", () => {
    mocks.fileTabs = [fileTab("/repo/a.ts")]
    mocks.activeFileTabId = mocks.fileTabs[0].id
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <FileWorkspaceTabBar />
      </NextIntlClientProvider>
    )
    const closeAllBtn = screen.getByTestId("file-tabs-close-all")
    const trailingWrapper = closeAllBtn.parentElement as HTMLElement
    const tabEl = screen.getByRole("tab")
    const pathOf = (el: Element): EventTarget[] => {
      const path: EventTarget[] = []
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        path.push(cur)
      }
      return path
    }
    const tablist = screen.getByRole("tablist")
    const band = tablist.parentElement!.querySelector(
      "[data-tab-window-drag]"
    ) as HTMLElement
    expect(tablist).not.toContainElement(band)
    expect(isWindowDragPress(pathOf(band))).toBe(true)
    expect(trailingWrapper).toHaveClass("z-30")
    expect(isWindowDragPress(pathOf(trailingWrapper))).toBe(true)
    expect(isWindowDragPress(pathOf(closeAllBtn))).toBe(false)
    expect(isWindowDragPress(pathOf(tabEl))).toBe(false)
  })
})
