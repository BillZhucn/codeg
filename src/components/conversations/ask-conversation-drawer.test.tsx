import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))

vi.mock("@/components/canvas/canvas-conversation-surface", () => ({
  CanvasConversationSurface: () => (
    <div data-testid="mock-canvas-surface" className="min-h-0 flex-1" />
  ),
}))

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    registerLiveSurfaceKeys: vi.fn(),
    setActiveKey: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-ask-conversations", () => ({
  useLinkedConversations: () => [
    {
      id: 42,
      folder_id: 3,
      parent_id: 1,
      kind: "ask",
      agent_type: "claude_code",
      title: "Side question",
      status: "completed",
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    },
  ],
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn().mockResolvedValue(() => {}),
}))

vi.mock("./use-detach-ask-conversation", () => ({
  useDetachAskConversation: () => vi.fn(),
}))

vi.mock("./use-attach-ask-conversation", () => ({
  useAttachAskConversation: () => vi.fn(),
}))

import { toast } from "sonner"
import { MobileUiProvider } from "@/contexts/mobile-ui-context"
import {
  StaticWorkspaceActionsProvider,
  type WorkspaceActionsValue,
} from "@/contexts/workspace-context"
import { AskConversationDrawer } from "./ask-conversation-drawer"
import enMessages from "@/i18n/messages/en.json"
import {
  __resetSidePanelWidthStoreForTests,
  DEFAULT_SIDE_PANEL_WIDTH,
} from "@/lib/side-panel-width"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"

function renderDrawer() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AskConversationDrawer />
    </NextIntlClientProvider>
  )
}

describe("AskConversationDrawer", () => {
  beforeEach(() => {
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
    useAskConversationDrawerStore.setState({
      target: null,
      discardArmed: false,
      creatingKey: null,
    })
  })

  afterEach(() => {
    cleanup()
    useAskConversationDrawerStore.setState({
      target: null,
      discardArmed: false,
      creatingKey: null,
    })
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
  })

  it("stays fixed on the right edge with shared side-panel resize and toggles expand cleanly", () => {
    renderDrawer()

    act(() => {
      useAskConversationDrawerStore.getState().openExisting({
        kind: "ask",
        parentConversationId: 1,
        conversationId: 42,
        agentType: "claude_code",
        folderId: 3,
        workingDir: "/repo",
      })
    })

    const popup = document.querySelector<HTMLElement>(
      "[data-slot='drawer-popup']"
    )
    expect(popup).not.toBeNull()
    expect(popup).toHaveAttribute("data-swipe-direction", "right")
    expect(popup).toHaveAttribute("data-swipe-axis", "x")

    const initialClasses = popup!.className.split(/\s+/)
    expect(initialClasses).toContain("fixed")
    expect(initialClasses).not.toContain("relative")
    expect(popup!.style.getPropertyValue("--side-panel-width")).toBe(
      `${DEFAULT_SIDE_PANEL_WIDTH}px`
    )

    const resizeHandle = document.querySelector<HTMLElement>(
      "[data-slot='drawer-resize-handle']"
    )
    expect(resizeHandle).not.toBeNull()
    expect(resizeHandle).toHaveAttribute(
      "aria-label",
      enMessages.Folder.askConversations.resizeDrawer
    )

    const expandButton = screen.getByRole("button", {
      name: enMessages.Folder.askConversations.expandDrawer,
    })
    act(() => {
      fireEvent.click(expandButton)
    })

    expect(
      document.querySelector("[data-slot='drawer-resize-handle']")
    ).toBeNull()
    const expandedClasses = popup!.className.split(/\s+/)
    expect(expandedClasses).toContain("fixed")
    expect(expandedClasses).not.toContain("relative")
    expect(expandedClasses).toContain(
      "sm:max-w-[min(1200px,calc(100vw-1.5rem))]"
    )

    const restoreButton = screen.getByRole("button", {
      name: enMessages.Folder.askConversations.restoreDrawer,
    })
    act(() => {
      fireEvent.click(restoreButton)
    })

    expect(
      document.querySelector("[data-slot='drawer-resize-handle']")
    ).not.toBeNull()
    expect(popup!.style.getPropertyValue("--side-panel-width")).toBe(
      `${DEFAULT_SIDE_PANEL_WIDTH}px`
    )
  })

  it("opens the ask conversation beside files in the files pane and closes the drawer", () => {
    const openAskTab = vi.fn(() => "ask:42")
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StaticWorkspaceActionsProvider
          value={{ openAskTab } as unknown as WorkspaceActionsValue}
        >
          <AskConversationDrawer />
        </StaticWorkspaceActionsProvider>
      </NextIntlClientProvider>
    )

    act(() => {
      useAskConversationDrawerStore.getState().openExisting({
        kind: "ask",
        parentConversationId: 1,
        conversationId: 42,
        agentType: "claude_code",
        folderId: 3,
        workingDir: "/repo",
      })
    })

    const button = screen.getByRole("button", {
      name: enMessages.Folder.askConversations.openBesideFiles,
    })
    act(() => {
      fireEvent.click(button)
    })

    expect(openAskTab).toHaveBeenCalledWith({
      kind: "ask",
      conversationId: 42,
      parentConversationId: 1,
      agentType: "claude_code",
      folderId: 3,
      workingDir: "/repo",
      title: "Side question",
    })
    expect(useAskConversationDrawerStore.getState().target).toBeNull()
  })

  it("hides desktop-only controls and closes on back inside MobileUiProvider", async () => {
    window.history.replaceState(
      null,
      "",
      "/mobile?tab=conversations&v=conv&id=1"
    )
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MobileUiProvider>
          <AskConversationDrawer />
        </MobileUiProvider>
      </NextIntlClientProvider>
    )

    act(() => {
      useAskConversationDrawerStore.getState().openExisting({
        kind: "ask",
        parentConversationId: 1,
        conversationId: 42,
        agentType: "claude_code",
        folderId: 3,
        workingDir: "/repo",
      })
    })

    expect(
      screen.queryByRole("button", {
        name: enMessages.Folder.askConversations.openInSplitTab,
      })
    ).toBeNull()
    expect(
      screen.queryByRole("button", {
        name: enMessages.Folder.askConversations.expandDrawer,
      })
    ).toBeNull()

    await act(async () => {
      const popped = new Promise((resolve) =>
        window.addEventListener("popstate", resolve, { once: true })
      )
      window.history.back()
      await popped
    })
    expect(useAskConversationDrawerStore.getState().target).toBeNull()
  })

  it("re-arms back dismissal on mobile when a pending first message refuses the first back", async () => {
    const warningSpy = vi.spyOn(toast, "warning").mockImplementation(() => "")
    try {
      window.history.replaceState(
        null,
        "",
        "/mobile?tab=conversations&v=conv&id=1"
      )
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <MobileUiProvider>
            <AskConversationDrawer />
          </MobileUiProvider>
        </NextIntlClientProvider>
      )

      act(() => {
        useAskConversationDrawerStore.getState().openNew({
          parentConversationId: 1,
          agentType: "claude_code",
          folderId: 3,
          workingDir: "/repo",
          initialSend: {
            draft: { blocks: [], displayText: "Question" },
            modeId: null,
          },
        })
      })

      await act(async () => {
        const popped = new Promise((resolve) =>
          window.addEventListener("popstate", resolve, { once: true })
        )
        window.history.back()
        await popped
      })

      expect(useAskConversationDrawerStore.getState().target).not.toBeNull()
      expect(useAskConversationDrawerStore.getState().discardArmed).toBe(true)
      expect(warningSpy).toHaveBeenCalledTimes(1)
      expect(
        (window.history.state as Record<string, unknown> | null)
          ?.codegBackDismissDepth
      ).toBe(1)

      await act(async () => {
        const popped = new Promise((resolve) =>
          window.addEventListener("popstate", resolve, { once: true })
        )
        window.history.back()
        await popped
      })

      expect(useAskConversationDrawerStore.getState().target).toBeNull()
      expect(useAskConversationDrawerStore.getState().discardArmed).toBe(false)
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/mobile?tab=conversations&v=conv&id=1"
      )
    } finally {
      warningSpy.mockRestore()
    }
  })
})
