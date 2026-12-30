import { act, cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import type {
  AskWorkspaceTab,
  FileWorkspaceTab,
} from "@/contexts/workspace-context"
import enMessages from "@/i18n/messages/en.json"
import { buildFileTabId } from "@/lib/file-tab-id"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"

const mocks = vi.hoisted(() => ({
  fileTabs: [] as FileWorkspaceTab[],
  activeFileTabId: null as string | null,
  activeTabId: "tab-main" as string | null,
  closeFileTab: vi.fn(),
  updateAskTabCreated: vi.fn(),
  consumeAskTabInitialSend: vi.fn(),
  isAskTabOpen: vi.fn(() => true),
  createAskConversation: vi.fn(),
  registerLiveSurfaceKeys: vi.fn(),
  setActiveKey: vi.fn(),
  surfaceProps: {} as Record<string, Record<string, unknown>>,
  linkedAsks: [] as Array<{
    id: number
    folder_id: number
    parent_id: number
    kind: string
    agent_type: string
    title: string
    status: string
    created_at: string
    updated_at: string
  }>,
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceFileTabs: () => ({
    fileTabs: mocks.fileTabs,
    allFileTabs: mocks.fileTabs,
    activeFileTab:
      mocks.fileTabs.find((tab) => tab.id === mocks.activeFileTabId) ?? null,
  }),
  useWorkspaceActions: () => ({
    closeFileTab: mocks.closeFileTab,
    updateAskTabCreated: mocks.updateAskTabCreated,
    consumeAskTabInitialSend: mocks.consumeAskTabInitialSend,
    isAskTabOpen: mocks.isAskTabOpen,
  }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: {
    getState: () => ({
      activeTabId: mocks.activeTabId,
      openTab: vi.fn(),
      splitTab: vi.fn(),
    }),
  },
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    registerLiveSurfaceKeys: mocks.registerLiveSurfaceKeys,
    setActiveKey: mocks.setActiveKey,
  }),
}))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))
vi.mock("@/lib/api", () => ({
  createAskConversation: (...args: unknown[]) =>
    mocks.createAskConversation(...args),
}))
vi.mock("@/components/canvas/canvas-conversation-surface", () => ({
  CanvasConversationSurface: (props: Record<string, unknown>) => {
    const contextKey = String(props.contextKey)
    mocks.surfaceProps[contextKey] = props
    return (
      <div
        data-testid={`ask-surface-${contextKey}`}
        data-active={String(Boolean(props.isActive))}
      />
    )
  },
}))
vi.mock("@/hooks/use-ask-conversations", () => ({
  useLinkedConversations: () => mocks.linkedAsks,
}))
vi.mock("@/components/conversations/use-detach-ask-conversation", () => ({
  useDetachAskConversation: () => vi.fn(),
}))
vi.mock("@/components/conversations/use-attach-ask-conversation", () => ({
  useAttachAskConversation: () => vi.fn(),
}))

import {
  KeptAskTabs,
  isAskWorkspaceTab,
  nextKeptAskTabs,
} from "./kept-ask-tabs"

function askTab(
  conversationId: number,
  title = `Question ${conversationId}`
): AskWorkspaceTab {
  return {
    id: buildFileTabId({ kind: "ask", conversationId }),
    kind: "ask",
    folderId: 3,
    title,
    description: null,
    path: null,
    language: "ask",
    content: "",
    loading: false,
    readonly: true,
    ask: {
      kind: "ask",
      conversationId,
      parentConversationId: 1,
      agentType: "codex",
      folderId: 3,
      workingDir: "/repo",
    },
  }
}

function fileTab(path: string): FileWorkspaceTab {
  return {
    id: buildFileTabId({ kind: "file", path }),
    kind: "file",
    folderId: null,
    title: path.split("/").pop() ?? path,
    description: path,
    path,
    language: "typescript",
    content: "",
    loading: false,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.fileTabs = []
  mocks.activeFileTabId = null
  mocks.activeTabId = "tab-main"
  mocks.linkedAsks = []
  mocks.surfaceProps = {}
  mocks.createAskConversation.mockReset()
  useAskConversationDrawerStore.setState({ target: null })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("nextKeptAskTabs & isAskWorkspaceTab", () => {
  it("keeps mount order stable and drops closed tabs", () => {
    const first = nextKeptAskTabs([], "ask:10", new Set(["ask:10", "ask:20"]))
    expect(first).toEqual(["ask:10"])
    expect(
      nextKeptAskTabs(first, "ask:10", new Set(["ask:10", "ask:20"]))
    ).toBe(first)

    const second = nextKeptAskTabs(
      first,
      "ask:20",
      new Set(["ask:10", "ask:20"])
    )
    expect(second).toEqual(["ask:10", "ask:20"])

    expect(nextKeptAskTabs(second, "ask:20", new Set(["ask:20"]))).toEqual([
      "ask:20",
    ])
  })

  it("narrows ask tabs cleanly", () => {
    expect(isAskWorkspaceTab(askTab(1))).toBe(true)
    expect(isAskWorkspaceTab(fileTab("/repo/a.ts"))).toBe(false)
  })
})

describe("KeptAskTabs", () => {
  it("keeps docked ask surfaces mounted and hidden across file tab switches", () => {
    const ask10 = askTab(10, "Why does layout shift?")
    const codeA = fileTab("/repo/a.ts")
    mocks.fileTabs = [ask10, codeA]
    mocks.activeFileTabId = ask10.id

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <KeptAskTabs />
      </NextIntlClientProvider>
    )

    const surface = screen.getByTestId("ask-surface-file-ask-10")
    expect(surface).toHaveAttribute("data-active", "true")
    const shell = surface.closest(".absolute.inset-0") as HTMLElement
    expect(shell.className).not.toContain("invisible")
    expect(mocks.registerLiveSurfaceKeys).toHaveBeenCalledWith(
      "file-ask-tabs",
      new Set(["file-ask-10"])
    )

    // Switch active tab in right pane to a file: ask surface stays mounted but hidden/inert.
    act(() => {
      mocks.activeFileTabId = codeA.id
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <KeptAskTabs />
        </NextIntlClientProvider>
      )
    })

    expect(screen.getByTestId("ask-surface-file-ask-10")).toBe(surface)
    expect(surface).toHaveAttribute("data-active", "false")
    expect(shell.className).toContain("invisible")
    expect(shell).toHaveAttribute("aria-hidden", "true")
  })

  it("restores setActiveKey to active main tab when switching away to a file tab", () => {
    vi.useFakeTimers()
    const ask10 = askTab(10, "Question 10")
    const codeA = fileTab("/repo/a.ts")
    mocks.fileTabs = [ask10, codeA]
    mocks.activeFileTabId = ask10.id

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <KeptAskTabs />
      </NextIntlClientProvider>
    )

    act(() => {
      mocks.activeFileTabId = codeA.id
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <KeptAskTabs />
        </NextIntlClientProvider>
      )
    })
    act(() => {
      vi.runAllTimers()
    })

    expect(mocks.setActiveKey).toHaveBeenCalledWith("tab-main")
  })

  it("deactivates ask surface and restores activeKey when host is hidden", () => {
    vi.useFakeTimers()
    const ask10 = askTab(10, "Question 10")
    mocks.fileTabs = [ask10]
    mocks.activeFileTabId = ask10.id

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <OverlayHostHiddenProvider hidden={false}>
          <KeptAskTabs />
        </OverlayHostHiddenProvider>
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId("ask-surface-file-ask-10")).toHaveAttribute(
      "data-active",
      "true"
    )

    act(() => {
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <OverlayHostHiddenProvider hidden={true}>
            <KeptAskTabs />
          </OverlayHostHiddenProvider>
        </NextIntlClientProvider>
      )
    })
    act(() => {
      vi.runAllTimers()
    })

    expect(screen.getByTestId("ask-surface-file-ask-10")).toHaveAttribute(
      "data-active",
      "false"
    )
    expect(mocks.setActiveKey).toHaveBeenCalledWith("tab-main")
  })

  it("does not restore activeKey when switching between ask tabs or when ask drawer is open", () => {
    vi.useFakeTimers()
    const ask10 = askTab(10, "Question 10")
    const ask20 = askTab(20, "Question 20")
    const codeA = fileTab("/repo/a.ts")
    mocks.fileTabs = [ask10, ask20, codeA]
    mocks.activeFileTabId = ask10.id

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <KeptAskTabs />
      </NextIntlClientProvider>
    )

    act(() => {
      mocks.activeFileTabId = ask20.id
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <KeptAskTabs />
        </NextIntlClientProvider>
      )
    })
    act(() => {
      vi.runAllTimers()
    })

    expect(mocks.setActiveKey).not.toHaveBeenCalled()

    useAskConversationDrawerStore.setState({
      target: {
        contextKey: "ask-drawer-99",
        kind: "ask",
        parentConversationId: 1,
        conversationId: 99,
        agentType: "codex",
        folderId: 3,
        workingDir: "/repo",
        initialSend: null,
      },
    })

    act(() => {
      mocks.activeFileTabId = codeA.id
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <KeptAskTabs />
        </NextIntlClientProvider>
      )
    })
    act(() => {
      vi.runAllTimers()
    })

    expect(mocks.setActiveKey).not.toHaveBeenCalled()
  })

  it("uses an existing ask's current agent after a switch", () => {
    const tab = askTab(30)
    mocks.activeFileTabId = tab.id
    mocks.fileTabs = [tab]
    mocks.linkedAsks = [
      {
        id: 30,
        parent_id: 1,
        kind: "ask",
        folder_id: 3,
        agent_type: "claude_code",
        status: "cancelled",
        title: "Ask about a change",
        created_at: "2026-12-29T12:00:00Z",
        updated_at: "2026-12-29T12:30:00Z",
      },
    ]
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <KeptAskTabs />
      </NextIntlClientProvider>
    )
    expect(mocks.surfaceProps["file-ask-30"].agentType).toBe("claude_code")
  })

  it("mounts draft ask tabs with initialSend and keeps the surface pinned after creation", async () => {
    const draftSend = {
      draft: {
        blocks: [{ type: "text" as const, text: "Why did this fail?" }],
        displayText: "Why did this fail?",
      },
      modeId: "plan",
    }
    const draftTab: AskWorkspaceTab = {
      id: buildFileTabId({ kind: "ask-draft", draftId: "d1" }),
      kind: "ask",
      folderId: 3,
      title: "Why did this fail?",
      description: null,
      path: null,
      language: "ask",
      content: "",
      loading: false,
      readonly: true,
      ask: {
        contextKey: "file-ask-new-d1",
        kind: "ask",
        conversationId: null,
        parentConversationId: 1,
        agentType: "codex",
        folderId: 3,
        workingDir: "/repo",
        initialSend: draftSend,
      },
    }
    mocks.fileTabs = [draftTab]
    mocks.activeFileTabId = draftTab.id
    mocks.createAskConversation.mockResolvedValue({
      conversationId: 88,
      parentConversationId: 1,
      folderId: 3,
    })

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <KeptAskTabs />
      </NextIntlClientProvider>
    )

    const surface = screen.getByTestId("ask-surface-file-ask-new-d1")
    const initialProps = mocks.surfaceProps["file-ask-new-d1"]
    expect(initialProps.conversationId).toBeNull()
    expect(initialProps.initialSend).toEqual(draftSend)
    expect(typeof initialProps.createDraftConversation).toBe("function")
    expect(
      screen.queryByRole("button", {
        name: enMessages.Folder.askConversations.openInSplitTab,
      })
    ).not.toBeInTheDocument()

    await act(async () => {
      const create = initialProps.createDraftConversation as (
        agent: string,
        seed: string | undefined,
        agentInstance?: string
      ) => Promise<{ conversationId: number; folderId: number }>
      await create("codex", "Why did this fail?", "codex@work")
      ;(initialProps.onInitialSendConsumed as () => void)()
    })

    expect(mocks.createAskConversation).toHaveBeenCalledWith(
      1,
      3,
      "codex",
      "Why did this fail?",
      "codex@work"
    )
    expect(mocks.updateAskTabCreated).toHaveBeenCalledWith(draftTab.id, 88, 1)
    expect(mocks.consumeAskTabInitialSend).toHaveBeenCalledWith(draftTab.id)

    act(() => {
      mocks.fileTabs = [
        {
          ...draftTab,
          ask: {
            ...draftTab.ask,
            conversationId: 88,
            initialSend: null,
          },
        },
      ]
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <KeptAskTabs />
        </NextIntlClientProvider>
      )
    })

    expect(screen.getByTestId("ask-surface-file-ask-new-d1")).toBe(surface)
    expect(mocks.surfaceProps["file-ask-new-d1"].conversationId).toBe(88)
    expect(
      screen.getByRole("button", {
        name: enMessages.Folder.askConversations.openInSplitTab,
      })
    ).toBeInTheDocument()
    expect((initialProps.retainQueueOnUnmount as () => boolean)()).toBe(true)
    expect(mocks.isAskTabOpen).toHaveBeenCalledWith(draftTab.id)
  })
})
