import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"
import type { DetectedExternalApp } from "@/lib/types"

const mocks = vi.hoisted(() => ({
  activeFileTab: null as FileWorkspaceTab | null,
  previewFileTabIds: new Set<string>(),
  toggleFileTabPreview: vi.fn(),
  // Returns a promise in both runtimes — the caller attaches a `.catch`.
  openPath: vi.fn(() => Promise.resolve()),
  openLocalFile: vi.fn(() => Promise.resolve()),
  revealItemInDir: vi.fn(() => Promise.resolve()),
  isLocalDesktop: vi.fn(() => false),
  isRemoteDesktopWindow: vi.fn(() => false),
  allFolders: [] as { id: number; path: string }[],
  downloadWorkspaceFile: vi.fn(),
  isWorkspaceFileApiAvailable: vi.fn(() => true),
  listExternalOpenApps: vi.fn<() => Promise<DetectedExternalApp[]>>(),
  openInExternalApp: vi.fn(() => Promise.resolve()),
  auxPanel: null as {
    isOpen: boolean
    activeTab: string
    setOpen: (open: boolean) => void
    openTab: (tab: string) => void
    revealInFileTree: (path: string) => void
  } | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceFileTabs: () => ({
    activeFileTab: mocks.activeFileTab,
    activeFileTabId: mocks.activeFileTab?.id ?? null,
    previewFileTabIds: mocks.previewFileTabIds,
  }),
  useWorkspaceActions: () => ({
    toggleFileTabPreview: mocks.toggleFileTabPreview,
  }),
}))
vi.mock("@/contexts/aux-panel-context", () => ({
  useOptionalAuxPanelContext: () => mocks.auxPanel,
}))
vi.mock("@/components/files/file-path-breadcrumb", () => ({
  FilePathBreadcrumb: ({ fileName }: { fileName: string }) => (
    <span>{fileName}</span>
  ),
}))
vi.mock("@/lib/platform", () => ({
  openPath: mocks.openPath,
  openLocalFile: mocks.openLocalFile,
  revealItemInDir: mocks.revealItemInDir,
  isLocalDesktop: mocks.isLocalDesktop,
  isRemoteDesktopWindow: mocks.isRemoteDesktopWindow,
}))
vi.mock("@/lib/api", () => ({
  downloadWorkspaceFile: mocks.downloadWorkspaceFile,
  isWorkspaceFileApiAvailable: mocks.isWorkspaceFileApiAvailable,
  listExternalOpenApps: mocks.listExternalOpenApps,
  openInExternalApp: mocks.openInExternalApp,
  WORKSPACE_DOWNLOAD_CANCELLED: "cancelled",
}))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (select: (state: { allFolders: unknown }) => unknown) =>
    select({ allFolders: mocks.allFolders }),
}))
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

import {
  resetHtmlPreviewControlsForTests,
  usePublishHtmlPreviewControls,
  type HtmlPreviewControls,
} from "./html-preview-controls"
import {
  resetFilePanelControlsForTests,
  usePublishFilePanelControls,
  type FilePanelControls,
} from "./file-panel-controls"
import { resetExternalOpenAppsForTests } from "./external-open-apps"
import { FileWorkspaceHeader } from "./file-workspace-header"

/** Stands in for the HTML preview mounted in the column below the header. */
function PreviewStub({
  tabId,
  controls,
}: {
  tabId: string
  controls: HtmlPreviewControls
}) {
  usePublishHtmlPreviewControls(tabId, controls)
  return null
}

function PanelControlsStub({
  tabId,
  controls,
}: {
  tabId: string
  controls: FilePanelControls
}) {
  usePublishFilePanelControls(tabId, controls)
  return null
}

function renderHeader(
  preview?: {
    tabId: string
    controls: HtmlPreviewControls
  },
  panel?: {
    tabId: string
    controls: FilePanelControls
  }
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FileWorkspaceHeader />
      {preview && (
        <PreviewStub tabId={preview.tabId} controls={preview.controls} />
      )}
      {panel && (
        <PanelControlsStub tabId={panel.tabId} controls={panel.controls} />
      )}
    </NextIntlClientProvider>
  )
}

function fileTab(overrides: Partial<FileWorkspaceTab> = {}): FileWorkspaceTab {
  return {
    id: "file:/repo/a.ts",
    kind: "file",
    folderId: null,
    title: "a.ts",
    description: "/repo/a.ts",
    path: "/repo/a.ts",
    language: "typescript",
    content: "",
    loading: false,
    ...overrides,
  } as FileWorkspaceTab
}

function htmlTab(): FileWorkspaceTab {
  return fileTab({
    id: "file:/repo/index.html",
    title: "index.html",
    description: "/repo/index.html",
    path: "/repo/index.html",
    language: "html",
  })
}

// jsdom has no `PointerEvent`; Radix reads `button` off the event, so a real
// `MouseEvent` under the pointer-event name is what opens the menu.
async function openMoreMenu() {
  const trigger = screen.getByRole("button", { name: "More" })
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

const CONTROLS: HtmlPreviewControls = {
  scripts: {
    on: false,
    disabled: false,
    label: "Enable scripts",
    hint: "Run this document's scripts.",
    toggle: vi.fn(),
  },
  reload: { label: "Reload", run: vi.fn() },
  switchEngine: { to: "inline", label: "Use inline preview", run: vi.fn() },
  note: null,
}

beforeEach(() => {
  mocks.activeFileTab = null
  mocks.previewFileTabIds = new Set<string>()
  mocks.allFolders = [{ id: 1, path: "/repo" }]
  mocks.auxPanel = null
  mocks.isLocalDesktop.mockReset()
  mocks.isLocalDesktop.mockReturnValue(false)
  mocks.isRemoteDesktopWindow.mockReset()
  mocks.isRemoteDesktopWindow.mockReturnValue(false)
  mocks.openLocalFile.mockReset()
  mocks.openLocalFile.mockResolvedValue(undefined)
  mocks.openPath.mockReset()
  mocks.openPath.mockResolvedValue(undefined)
  mocks.downloadWorkspaceFile.mockReset()
  mocks.downloadWorkspaceFile.mockResolvedValue({ status: "started" })
  mocks.isWorkspaceFileApiAvailable.mockReset()
  mocks.isWorkspaceFileApiAvailable.mockReturnValue(true)
  mocks.listExternalOpenApps.mockReset()
  mocks.listExternalOpenApps.mockResolvedValue([])
  mocks.openInExternalApp.mockReset()
  mocks.openInExternalApp.mockResolvedValue(undefined)
  vi.clearAllMocks()
  resetHtmlPreviewControlsForTests()
  resetFilePanelControlsForTests()
  resetExternalOpenAppsForTests([])
})

describe("FileWorkspaceHeader", () => {
  it("names the active file", () => {
    mocks.activeFileTab = fileTab()
    const { container } = renderHeader()
    expect(screen.getByText("a.ts")).toBeInTheDocument()
    expect(container.firstChild).not.toBeNull()
  })

  it("self-hides for a browser tab, whose toolbar is its own header", () => {
    // Two rows of chrome above a web page is one too many: the page title is
    // already on the tab, and the toolbar below names the page better. Every
    // action this header carries is `kind: "file"` only, so nothing is lost.
    mocks.activeFileTab = {
      id: "browser:abc",
      kind: "browser",
      folderId: null,
      title: "Example",
      description: null,
      path: null,
      language: "browser",
      content: "",
      loading: false,
      readonly: true,
      browser: {
        initialUrl: "https://example.com/",
        openerTabId: null,
        profile: "default",
      },
    } as FileWorkspaceTab
    const { container } = renderHeader()
    expect(container.firstChild).toBeNull()
    expect(screen.queryByText("Example")).toBeNull()
  })

  it("renders nothing with no active tab", () => {
    const { container } = renderHeader()
    expect(container.firstChild).toBeNull()
  })
})

describe("FileWorkspaceHeader — the more menu", () => {
  it("opens an HTML file in the system browser via openLocalFile, including paths outside $HOME", async () => {
    mocks.isLocalDesktop.mockReturnValue(true)
    mocks.activeFileTab = fileTab({
      id: "file:D:/work/demo.html",
      title: "demo.html",
      description: "D:/work/demo.html",
      path: "D:/work/demo.html",
      language: "html",
    })
    renderHeader()
    // It is a menu row, not a button on the row: it leaves the app, which is
    // not something to sit one stray click away from the preview toggle.
    expect(
      screen.queryByRole("button", { name: "Open in system browser" })
    ).toBeNull()
    await openMoreMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Open in system browser" }).click()
    })
    expect(mocks.openLocalFile).toHaveBeenCalledWith("D:/work/demo.html")
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it("shows an error toast when opening an HTML file in the system browser fails", async () => {
    mocks.isLocalDesktop.mockReturnValue(true)
    mocks.openLocalFile.mockRejectedValue(new Error("no handler"))
    mocks.activeFileTab = htmlTab()
    renderHeader()
    await openMoreMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Open in system browser" }).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.toastError).toHaveBeenCalledWith("Failed to open", {
      description: "no handler",
    })
  })

  it("hides Open in system browser outside local desktop mode", async () => {
    mocks.isLocalDesktop.mockReturnValue(false)
    mocks.activeFileTab = htmlTab()
    renderHeader()
    await openMoreMenu()
    expect(
      screen.queryByRole("menuitem", { name: "Open in system browser" })
    ).toBeNull()
  })

  it("offers nothing to open for a file the system browser can't show", async () => {
    mocks.activeFileTab = fileTab()
    renderHeader()
    await openMoreMenu()
    expect(
      screen.queryByRole("menuitem", { name: "Open in system browser" })
    ).toBeNull()
    // The path is still there to copy — the menu never opens empty.
    expect(
      screen.getByRole("menuitem", { name: "Copy path" })
    ).toBeInTheDocument()
  })

  it("carries the preview's own rows while one is on screen", async () => {
    mocks.activeFileTab = htmlTab()
    mocks.previewFileTabIds = new Set(["file:/repo/index.html"])
    renderHeader({ tabId: "file:/repo/index.html", controls: CONTROLS })
    await openMoreMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Reload" }).click()
    })
    expect(CONTROLS.reload?.run).toHaveBeenCalled()
    await openMoreMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Use inline preview" }).click()
    })
    expect(CONTROLS.switchEngine?.run).toHaveBeenCalled()
  })
})

describe("FileWorkspaceHeader — a hoisted HTML preview", () => {
  it("shows the scripts switch on the row, not in the menu", () => {
    mocks.activeFileTab = htmlTab()
    mocks.previewFileTabIds = new Set(["file:/repo/index.html"])
    renderHeader({ tabId: "file:/repo/index.html", controls: CONTROLS })
    const toggle = screen.getByRole("button", { name: "Enable scripts" })
    // A switch whose state you cannot see without opening a menu is not a
    // switch — and this one decides whether the document may run code.
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    expect(toggle).toHaveAttribute("title", "Run this document's scripts.")
    fireEvent.click(toggle)
    expect(CONTROLS.scripts.toggle).toHaveBeenCalled()
  })

  it("shows nothing of the preview once it is gone", () => {
    mocks.activeFileTab = htmlTab()
    mocks.previewFileTabIds = new Set(["file:/repo/index.html"])
    const view = renderHeader({
      tabId: "file:/repo/index.html",
      controls: CONTROLS,
    })
    expect(
      screen.getByRole("button", { name: "Enable scripts" })
    ).toBeInTheDocument()
    // Toggling back to source unmounts the preview: its controls go with it.
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <FileWorkspaceHeader />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button", { name: "Enable scripts" })).toBeNull()
  })

  it("never shows another file's controls", () => {
    // The preview of a file behind a full-page route stays mounted; the header
    // is looking at whatever tab is active now.
    mocks.activeFileTab = htmlTab()
    renderHeader({ tabId: "file:/repo/other.html", controls: CONTROLS })
    expect(screen.queryByRole("button", { name: "Enable scripts" })).toBeNull()
  })

  it("says when what is on screen is not what is in the editor", () => {
    mocks.activeFileTab = htmlTab()
    mocks.previewFileTabIds = new Set(["file:/repo/index.html"])
    renderHeader({
      tabId: "file:/repo/index.html",
      controls: { ...CONTROLS, note: "Unsaved changes are not shown" },
    })
    expect(
      screen.getByText("Unsaved changes are not shown")
    ).toBeInTheDocument()
  })
})

describe("FileWorkspaceHeader — the download button", () => {
  it("sits beside the more menu and downloads through the owning folder", async () => {
    // Nested, so the folder-relative path is not just the file's name.
    mocks.activeFileTab = fileTab({
      id: "file:/repo/src/a.ts",
      description: "/repo/src/a.ts",
      path: "/repo/src/a.ts",
    })
    renderHeader()
    const download = screen.getByRole("button", { name: "Download file" })
    const more = screen.getByRole("button", { name: "More" })
    // A permanent affordance on the row, left of the ⋮ — the request that put
    // it there was "a download button next to the three dots", not a fifth row
    // inside the menu.
    expect(download.parentElement).toBe(more.parentElement)
    expect(
      download.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    await act(async () => {
      download.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // The ticket is issued against the workspace ROOT, so the path travels in
    // its folder-relative form — exactly what the file tree's row sends.
    expect(mocks.downloadWorkspaceFile).toHaveBeenCalledWith(
      "/repo",
      "src/a.ts",
      "a.ts"
    )
  })

  it("hides itself where the file is already on this machine", () => {
    // A local desktop window has the file on disk; the server-hosted build and
    // a remote-desktop window are the two that need the byte stream.
    mocks.isWorkspaceFileApiAvailable.mockReturnValue(false)
    mocks.activeFileTab = fileTab()
    renderHeader()
    expect(screen.queryByRole("button", { name: "Download file" })).toBeNull()
  })

  it("downloads a file in no registered folder through its own directory", async () => {
    // An agent's output outside the workspace, opened from the transcript: the
    // file tree cannot reach it, so this button is its only way out. The
    // editor reads it rooted at its directory, and the ticket is rooted there
    // too.
    mocks.allFolders = []
    mocks.activeFileTab = fileTab({
      id: "file:/tmp/out/report.csv",
      title: "report.csv",
      description: "/tmp/out/report.csv",
      path: "/tmp/out/report.csv",
      language: "csv",
    })
    renderHeader()
    await act(async () => {
      screen.getByRole("button", { name: "Download file" }).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.downloadWorkspaceFile).toHaveBeenCalledWith(
      "/tmp/out",
      "report.csv",
      "report.csv"
    )
  })

  it("hides itself for a diff tab, which has no file to send", () => {
    mocks.activeFileTab = fileTab({
      id: "diff:session:1",
      kind: "diff",
      path: null,
      language: "diff",
    })
    renderHeader()
    expect(screen.queryByRole("button", { name: "Download file" })).toBeNull()
  })

  it("hides itself for the external-conflict compare, though it names the file", () => {
    // The one diff tab carrying the file's absolute path, inside a registered
    // folder: only the tab kind keeps the button off it. It shows the disk
    // version against unsaved edits; neither side is "the file".
    mocks.activeFileTab = fileTab({
      id: "diff:external-conflict:%2Frepo%2Fa.ts",
      kind: "rich-diff",
      title: "a.ts (conflict)",
    })
    renderHeader()
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Download file" })).toBeNull()
  })

  it("says nothing when the browser's own download manager takes over", async () => {
    mocks.activeFileTab = fileTab()
    renderHeader()
    await act(async () => {
      screen.getByRole("button", { name: "Download file" }).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // The download did start; the silence is a choice, not a dead button.
    expect(mocks.downloadWorkspaceFile).toHaveBeenCalledTimes(1)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("reports where a remote save landed, and a failure", async () => {
    mocks.activeFileTab = fileTab()
    mocks.downloadWorkspaceFile.mockResolvedValue({
      status: "done",
      savedPath: "/Users/me/a.ts",
    })
    renderHeader()
    await act(async () => {
      screen.getByRole("button", { name: "Download file" }).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Downloaded a.ts", {
      description: "/Users/me/a.ts",
    })

    mocks.downloadWorkspaceFile.mockRejectedValue(new Error("disk full"))
    await act(async () => {
      screen.getByRole("button", { name: "Download file" }).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.toastError).toHaveBeenCalledWith("Failed to download a.ts", {
      description: "disk full",
    })
  })
})

describe("FileWorkspaceHeader — Codex pill toolbar", () => {
  it("toggles in-place changes, triggers find, and displays uncommitted diff stats", () => {
    const toggleChanges = vi.fn()
    const triggerFind = vi.fn()
    mocks.activeFileTab = fileTab({
      id: "file:/repo/docs/guide.md",
      title: "guide.md",
      path: "/repo/docs/guide.md",
      language: "markdown",
    })
    mocks.previewFileTabIds = new Set(["file:/repo/docs/guide.md"])

    renderHeader(undefined, {
      tabId: "file:/repo/docs/guide.md",
      controls: {
        cursorLine: null,
        gitDiffStats: { additions: 12, deletions: 3 },
        changesToggle: {
          active: false,
          available: true,
          toggle: toggleChanges,
        },
        find: { active: false, trigger: triggerFind },
        wordWrap: { on: true, toggle: vi.fn() },
      },
    })

    expect(screen.getByText("+12")).toBeInTheDocument()
    expect(screen.getByText("-3")).toBeInTheDocument()

    const showChangesBtn = screen.getByRole("button", { name: "Show changes" })
    fireEvent.click(showChangesBtn)
    expect(toggleChanges).toHaveBeenCalledTimes(1)

    const findBtn = screen.getByRole("button", { name: "Find in file" })
    fireEvent.click(findBtn)
    expect(triggerFind).toHaveBeenCalledTimes(1)

    const viewSourceBtn = screen.getByRole("button", { name: "Edit Source" })
    expect(viewSourceBtn).toHaveTextContent("View source")
    fireEvent.click(viewSourceBtn)
    expect(mocks.toggleFileTabPreview).toHaveBeenCalledWith(
      "file:/repo/docs/guide.md"
    )
  })

  it("retries failed editor detection on the next menu open", async () => {
    mocks.isLocalDesktop.mockReturnValue(true)
    mocks.activeFileTab = fileTab()
    resetExternalOpenAppsForTests()
    mocks.listExternalOpenApps
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValueOnce([
        { id: "vscode", label: "VS Code", kind: "editor", supportsLine: true },
      ])
    await act(async () => {
      renderHeader()
    })
    expect(mocks.listExternalOpenApps).toHaveBeenCalledTimes(1)
    await openMoreMenu()
    expect(
      await screen.findByRole("menuitem", { name: "VS Code" })
    ).toBeTruthy()
    expect(mocks.listExternalOpenApps).toHaveBeenCalledTimes(2)
  })

  it("launches the preferred external editor with current cursor line and remembers menu selection", async () => {
    mocks.isLocalDesktop.mockReturnValue(true)
    resetExternalOpenAppsForTests([
      {
        id: "vscode",
        label: "VS Code",
        kind: "editor",
        supportsLine: true,
      },
      {
        id: "cursor",
        label: "Cursor",
        kind: "editor",
        supportsLine: true,
      },
    ])
    mocks.activeFileTab = fileTab({
      id: "file:/repo/src/a.ts",
      title: "a.ts",
      path: "/repo/src/a.ts",
    })

    renderHeader(undefined, {
      tabId: "file:/repo/src/a.ts",
      controls: {
        cursorLine: 42,
        gitDiffStats: null,
        changesToggle: null,
        find: null,
        wordWrap: null,
      },
    })

    const primaryBtn = screen.getByRole("button", { name: "Open in VS Code" })
    fireEvent.click(primaryBtn)
    expect(mocks.openInExternalApp).toHaveBeenCalledWith(
      "vscode",
      "/repo/src/a.ts",
      42
    )

    // Pick Cursor from the dropdown — it launches AND becomes the new primary pill target.
    await openMoreMenu()
    await act(async () => {
      screen.getByRole("menuitem", { name: "Cursor" }).click()
    })
    expect(mocks.openInExternalApp).toHaveBeenCalledWith(
      "cursor",
      "/repo/src/a.ts",
      42
    )
    expect(
      screen.getByRole("button", { name: "Open in Cursor" })
    ).toBeInTheDocument()
  })

  it("reveals the active file's parent directory in the file tree when closed, and collapses when already open", () => {
    const setOpen = vi.fn()
    const openTab = vi.fn()
    const revealInFileTree = vi.fn()
    mocks.auxPanel = {
      isOpen: false,
      activeTab: "session_details",
      setOpen,
      openTab,
      revealInFileTree,
    }
    mocks.activeFileTab = fileTab({
      id: "file:/repo/src/components/a.ts",
      title: "a.ts",
      path: "/repo/src/components/a.ts",
    })

    const view = renderHeader()
    fireEvent.click(screen.getByRole("button", { name: "File tree" }))
    expect(revealInFileTree).toHaveBeenCalledWith("src/components")

    mocks.auxPanel = {
      isOpen: true,
      activeTab: "file_tree",
      setOpen,
      openTab,
      revealInFileTree,
    }
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <FileWorkspaceHeader />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole("button", { name: "File tree" }))
    expect(setOpen).toHaveBeenCalledWith(false)
  })
})
