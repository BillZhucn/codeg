import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import type {
  AntigravitySwarmBoard,
  AntigravityTeamworkBoard,
  DbConversationSummary,
} from "@/lib/types"
import type { MessageNavEntry } from "@/components/message/conversation-message-nav"
import { SessionViewerHostContext } from "@/components/message/session-viewer-host-context"
import {
  AuxPanelRefreshProvider,
  createAuxTabRefreshBus,
} from "@/contexts/aux-panel-refresh-context"
import {
  publishTranscriptInsights,
  retractTranscriptInsights,
  useTranscriptInsightsStore,
  type TranscriptInsights,
  type TranscriptInsightsActions,
} from "@/stores/transcript-insights-store"

// The real host pulls in every viewer drawer; none is opened here.
vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
const {
  activateConversationPane,
  openAskTab,
  openNewAskTab,
  workspaceActionsState,
} = vi.hoisted(() => {
  const activateConversationPane = vi.fn()
  const openAskTab = vi.fn(() => "ask:88")
  const openNewAskTab = vi.fn(() => "ask-draft:new-1")
  const workspaceActionsState = {
    openNewAskTab: openNewAskTab as typeof openNewAskTab | undefined,
  }
  return {
    activateConversationPane,
    openAskTab,
    openNewAskTab,
    workspaceActionsState,
  }
})
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({
    openFilePreview: vi.fn(),
    openSessionFileDiff: vi.fn(),
  }),
  useOptionalWorkspaceActions: () => ({
    activateConversationPane,
    openAskTab,
    openNewAskTab: workspaceActionsState.openNewAskTab,
  }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { path: "/repo" } }),
}))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))
const {
  mockAsks,
  mockDetach,
  mockDetachDelegate,
  mockOpenConversationSummary,
  mockUseSwarmBoard,
  mockUseTeamworkBoard,
} = vi.hoisted(() => ({
  mockAsks: vi.fn<
    (parentId: number | null, kind: string, refreshNonce?: number) => unknown
  >(() => null),
  mockDetach: vi.fn(),
  mockDetachDelegate: vi.fn(),
  mockOpenConversationSummary: vi.fn(async () => {}),
  mockUseSwarmBoard: vi.fn<
    (opts: unknown) => {
      board: AntigravitySwarmBoard | null
      loading: boolean
      refreshing: boolean
      error: string | null
      refresh: () => Promise<void>
    }
  >(() => ({
    board: null as AntigravitySwarmBoard | null,
    loading: false,
    refreshing: false,
    error: null as string | null,
    refresh: vi.fn(async () => {}),
  })),
  mockUseTeamworkBoard: vi.fn<
    (opts: unknown) => {
      board: AntigravityTeamworkBoard | null
      loading: boolean
      refreshing: boolean
      error: string | null
      refresh: () => Promise<void>
    }
  >(() => ({
    board: null as AntigravityTeamworkBoard | null,
    loading: false,
    refreshing: false,
    error: null as string | null,
    refresh: vi.fn(async () => {}),
  })),
}))
vi.mock("@/hooks/use-antigravity-swarm-board", () => ({
  useAntigravitySwarmBoard: (opts: unknown) => mockUseSwarmBoard(opts),
}))
vi.mock("@/hooks/use-antigravity-teamwork-board", () => ({
  useAntigravityTeamworkBoard: (opts: unknown) => mockUseTeamworkBoard(opts),
}))
vi.mock("@/hooks/use-ask-conversations", () => ({
  useLinkedConversations: (
    parentId: number | null,
    kind: string,
    refreshNonce?: number
  ) => mockAsks(parentId, kind, refreshNonce),
}))
vi.mock("@/hooks/use-open-conversation-tab", () => ({
  useOpenConversationTab: () => ({
    canOpenTab: true,
    openConversationSummary: mockOpenConversationSummary,
    openConversationById: vi.fn(async () => true),
  }),
}))
vi.mock("@/components/conversations/use-detach-ask-conversation", () => ({
  useDetachAskConversation: () => mockDetach,
  useDetachDelegatedConversation: () => mockDetachDelegate,
}))
// The real composer probes its agent and mounts the whole message input; the
// stub shows what it is handed and sends a fixed draft.
const { askComposerProps, ASK_DRAFT, ASK_PICK } = vi.hoisted(() => ({
  askComposerProps: [] as Array<Record<string, unknown>>,
  ASK_DRAFT: { blocks: [{ type: "text", text: "why?" }], displayText: "why?" },
  ASK_PICK: {
    agentType: "claude_code",
    agentInstance: "claude_code@work",
    modeId: "plan",
    configValues: { model: "opus" },
  },
}))
vi.mock("@/components/message/selection-ask-composer", () => ({
  SelectionAskComposer: (props: {
    selection: string
    placeholder?: string
    onSubmit: (draft: unknown, pick: unknown) => boolean
    onClose: () => void
  }) => {
    askComposerProps.push(props)
    return (
      <div data-testid="ask-composer" data-placeholder={props.placeholder}>
        <button
          type="button"
          onClick={() => props.onSubmit(ASK_DRAFT, ASK_PICK)}
        >
          send-ask
        </button>
        <button type="button" onClick={props.onClose}>
          close-ask
        </button>
      </div>
    )
  },
}))

import {
  selectedAsk,
  useAskConversationStore,
} from "@/stores/ask-conversation-store"
import {
  resetDraftSourcesForTest,
  useDraftSourcesStore,
} from "@/stores/draft-sources-store"
import { SessionDetailsInsights } from "./session-details-insights"

const CONVERSATION = 7

function makeActions(): TranscriptInsightsActions {
  return {
    selectNavEntry: vi.fn(),
    revealTurn: vi.fn(),
    retryEarlierNav: vi.fn(),
  }
}

function navEntry(turnId: string, ordinal: number): MessageNavEntry {
  return {
    threadIndex: ordinal,
    turnIndex: null,
    turnId,
    ordinal,
    label: `message ${ordinal}`,
    additions: 0,
    deletions: 0,
    files: [],
    subAgents: [],
    hasChanges: false,
  }
}

function insights(
  over: {
    nav?: Partial<TranscriptInsights["nav"]>
    plan?: Partial<TranscriptInsights["plan"]>
    actions?: TranscriptInsightsActions
  } = {}
): TranscriptInsights {
  return {
    nav: {
      count: 0,
      entries: [],
      earlier: null,
      revealingTurnId: null,
      currentTurnId: null,
      running: null,
      ...over.nav,
    },
    plan: { entries: [], streaming: false, ...over.plan },
    actions: over.actions ?? makeActions(),
  }
}

function publish(value: TranscriptInsights) {
  act(() => publishTranscriptInsights(CONVERSATION, "transcript", value))
}

function panel(active = true, conversationId = CONVERSATION) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionDetailsInsights
        conversationId={conversationId}
        dbConversationId={null}
        active={active}
      />
    </NextIntlClientProvider>
  )
}

function renderPanel(active = true) {
  return render(panel(active))
}

function navDemand(): number {
  return useTranscriptInsightsStore.getState().navDemand.get(CONVERSATION) ?? 0
}

beforeEach(() => {
  localStorage.clear()
  mockAsks.mockReset()
  mockAsks.mockReturnValue(null)
  mockDetach.mockReset()
  mockDetachDelegate.mockReset()
  mockOpenConversationSummary.mockReset()
  mockUseSwarmBoard.mockReset()
  mockUseSwarmBoard.mockReturnValue({
    board: null,
    loading: false,
    refreshing: false,
    error: null,
    refresh: vi.fn(async () => {}),
  })
  activateConversationPane.mockReset()
})

afterEach(() => {
  cleanup()
  act(() => {
    retractTranscriptInsights(CONVERSATION, "transcript")
    useTranscriptInsightsStore.setState({
      byConversationId: new Map(),
      navDemand: new Map(),
    })
  })
})

describe("SessionDetailsInsights", () => {
  it("shows nothing while the transcript has published nothing", () => {
    const { container } = renderPanel()
    expect(container).toBeEmptyDOMElement()
  })

  it("shows nothing while there is no plan or message", () => {
    publish(insights())
    const { container } = renderPanel()
    expect(container).toBeEmptyDOMElement()
  })

  describe("plan", () => {
    const plan = {
      entries: [
        { content: "Read the code", status: "completed", priority: "high" },
        { content: "Write the fix", status: "in_progress", priority: "low" },
      ],
      streaming: true,
    }

    /** The progress bar's segments, by the status each stands for. */
    function segments(): (string | null)[] {
      return Array.from(document.querySelectorAll("[data-plan-segment]")).map(
        (segment) => segment.getAttribute("data-plan-segment")
      )
    }

    it("lists the plan under its progress, a segment per step", () => {
      publish(insights({ plan }))
      renderPanel()
      const header = screen.getByRole("button", { name: /Agent Plan/ })
      expect(header).toHaveAttribute("aria-expanded", "true")
      expect(header).toHaveTextContent("1/2")
      expect(segments()).toEqual(["completed", "in_progress"])
      expect(screen.getByText("Read the code")).toBeInTheDocument()
      expect(screen.getByText("Write the fix")).toBeInTheDocument()
      // The whole step, and where it stands, on hover.
      expect(screen.getByText("Write the fix").closest("li")).toHaveAttribute(
        "title",
        "Write the fix\nIn Progress · Low"
      )
    })

    it("still shows its progress and the step under way when collapsed", () => {
      publish(insights({ plan }))
      renderPanel()
      fireEvent.click(screen.getByRole("button", { name: /Agent Plan/ }))
      expect(segments()).toEqual(["completed", "in_progress"])
      expect(screen.queryByText("Read the code")).not.toBeInTheDocument()
      expect(screen.getByText("Write the fix")).toBeInTheDocument()
    })

    it("collapses, and stays collapsed for the next panel", () => {
      publish(insights({ plan }))
      const { unmount } = renderPanel()
      fireEvent.click(screen.getByRole("button", { name: /Agent Plan/ }))
      expect(screen.queryByText("Read the code")).not.toBeInTheDocument()
      unmount()
      renderPanel()
      expect(
        screen.getByRole("button", { name: /Agent Plan/ })
      ).toHaveAttribute("aria-expanded", "false")
      expect(screen.queryByText("Read the code")).not.toBeInTheDocument()
    })

    it("follows a plan that changes while it shows", () => {
      publish(insights({ plan }))
      renderPanel()
      publish(
        insights({
          plan: {
            ...plan,
            entries: [
              plan.entries[0],
              { ...plan.entries[1], status: "completed" },
            ],
          },
        })
      )
      expect(
        screen.getByRole("button", { name: /Agent Plan/ })
      ).toHaveTextContent("2/2")
    })
  })

  describe("ask conversations", () => {
    const PARENT = 70
    const ask = {
      id: 71,
      folder_id: 1,
      title: "What does this do?",
      title_locked: false,
      agent_type: "codex",
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 2,
      child_count: 0,
      created_at: "2026-11-25T10:00:00.000Z",
      updated_at: "2026-11-25T10:00:00.000Z",
      pinned_at: null,
      parent_id: PARENT,
    } as unknown as DbConversationSummary

    function renderAsks() {
      mockAsks.mockImplementation((id, kind) =>
        id === PARENT && kind === "ask" ? [ask] : null
      )
      return render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionDetailsInsights
            conversationId={CONVERSATION}
            dbConversationId={PARENT}
            active
          />
        </NextIntlClientProvider>
      )
    }

    describe("asking about the conversation", () => {
      const TARGET = {
        agentType: "codex",
        agentInstance: "codex@work",
        folderId: 3,
        workingDir: "/repo",
        title: "Fix the cache",
      } as const

      function renderAskable(
        parent: number | null = PARENT,
        target: typeof TARGET | null = TARGET
      ) {
        const at = (p: number | null) => (
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <SessionDetailsInsights
              conversationId={CONVERSATION}
              dbConversationId={p}
              askTarget={target}
              active
            />
          </NextIntlClientProvider>
        )
        const view = render(at(parent))
        return { ...view, at }
      }

      beforeEach(() => {
        askComposerProps.length = 0
        openNewAskTab.mockClear()
        activateConversationPane.mockClear()
        workspaceActionsState.openNewAskTab = openNewAskTab
      })

      afterEach(() => {
        workspaceActionsState.openNewAskTab = openNewAskTab
        act(() => useAskConversationStore.getState().reset())
      })

      it("is there with no asks yet, the way to ask in it", () => {
        renderAskable()
        expect(
          screen.getByRole("button", { name: /Ask conversations/ })
        ).toHaveTextContent("0 conversations")
        expect(
          screen.getByRole("button", { name: "Ask about this session…" })
        ).toBeInTheDocument()
        expect(screen.queryByTestId("ask-composer")).not.toBeInTheDocument()
      })

      it("is not there before the conversation is", () => {
        renderAskable(null)
        expect(
          screen.queryByRole("button", { name: /Ask conversations/ })
        ).not.toBeInTheDocument()
        expect(
          screen.queryByRole("button", { name: "Ask about this session…" })
        ).not.toBeInTheDocument()
      })

      it("offers no asking while there is nowhere to open one", () => {
        renderAskable(PARENT, null)
        expect(
          screen.getByRole("button", { name: /Ask conversations/ })
        ).toBeInTheDocument()
        expect(
          screen.queryByRole("button", { name: "Ask about this session…" })
        ).not.toBeInTheDocument()
      })

      it("opens the composer on the conversation's agent, quoting nothing", () => {
        renderAskable()
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        expect(screen.getByTestId("ask-composer")).toHaveAttribute(
          "data-placeholder",
          "Ask about this session…"
        )
        expect(askComposerProps[askComposerProps.length - 1]).toMatchObject({
          selection: "",
          mention: { conversationId: PARENT, label: "Fix the cache" },
          defaultAgentType: "codex",
          defaultPath: "/repo",
        })
      })

      it("sends the question directly to a new ask tab when files are chosen", () => {
        renderAskable()
        fireEvent.click(
          screen.getByRole("button", {
            name: `Ask about this session… ${enMessages.Folder.askConversations.openBesideFiles}`,
          })
        )
        fireEvent.click(screen.getByRole("button", { name: "send-ask" }))
        expect(openNewAskTab).toHaveBeenCalledWith({
          parentConversationId: PARENT,
          agentType: "claude_code",
          agentInstance: "claude_code@work",
          folderId: 3,
          workingDir: "/repo",
          initialSend: { draft: ASK_DRAFT, modeId: "plan" },
          configValues: { model: "opus" },
        })
        expect(
          selectedAsk(useAskConversationStore.getState(), PARENT)
        ).toBeNull()
        expect(screen.queryByTestId("ask-composer")).not.toBeInTheDocument()
      })

      it.each([true, false])(
        "sends to the linked panel by default, files available: %s",
        (available) => {
          workspaceActionsState.openNewAskTab = available
            ? openNewAskTab
            : undefined
          renderAskable()
          fireEvent.click(
            screen.getByRole("button", { name: "Ask about this session…" })
          )
          fireEvent.click(screen.getByRole("button", { name: "send-ask" }))
          expect(
            selectedAsk(useAskConversationStore.getState(), PARENT)
          ).toMatchObject({
            kind: "ask",
            parentConversationId: PARENT,
            conversationId: null,
            agentType: "claude_code",
            folderId: 3,
            workingDir: "/repo",
            initialSend: { draft: ASK_DRAFT, modeId: "plan" },
          })
          expect(openNewAskTab).not.toHaveBeenCalled()
          // Sent, the composer folds back to its row, and the conversation
          // column comes out from under a maximized file.
          expect(screen.queryByTestId("ask-composer")).not.toBeInTheDocument()
          expect(activateConversationPane).toHaveBeenCalledTimes(1)
        }
      )

      it("starts on the conversation's source and keeps the one picked", () => {
        resetDraftSourcesForTest()
        workspaceActionsState.openNewAskTab = undefined
        renderAskable()
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        expect(askComposerProps[askComposerProps.length - 1]).toMatchObject({
          defaultAgentInstance: "codex@work",
        })
        fireEvent.click(screen.getByRole("button", { name: "send-ask" }))
        const target = selectedAsk(useAskConversationStore.getState(), PARENT)!
        expect(useDraftSourcesStore.getState().picks).toEqual({
          [target.contextKey]: "claude_code@work",
        })
      })

      it("keeps the question while the panel holds another unsent one", () => {
        renderAskable()
        act(() =>
          useAskConversationStore.setState({
            selected: { [PARENT]: "ask-drawer-new-x" },
            targets: {
              "ask-drawer-new-x": {
                creating: false,
                contextKey: "ask-drawer-new-x",
                kind: "ask",
                parentConversationId: PARENT,
                conversationId: null,
                agentType: "codex",
                folderId: 3,
                workingDir: "/repo",
                initialSend: {
                  draft: { blocks: [], displayText: "" },
                  modeId: null,
                },
              },
            },
          })
        )
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        fireEvent.click(screen.getByRole("button", { name: "send-ask" }))
        expect(
          selectedAsk(useAskConversationStore.getState(), PARENT)?.contextKey
        ).toBe("ask-drawer-new-x")
        expect(screen.getByTestId("ask-composer")).toBeInTheDocument()
        expect(activateConversationPane).not.toHaveBeenCalled()
      })

      it("lists a question the agent has not taken yet, as the way back to it", () => {
        renderAskable()
        expect(screen.queryByRole("button", { name: "why?" })).toBeNull()
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        fireEvent.click(screen.getByRole("button", { name: "send-ask" }))
        const { reveal } = useAskConversationStore.getState()
        activateConversationPane.mockClear()
        fireEvent.click(screen.getByRole("button", { name: "why?" }))
        expect(useAskConversationStore.getState().reveal).toEqual({
          parentId: PARENT,
        })
        expect(useAskConversationStore.getState().reveal).not.toBe(reveal)
        expect(activateConversationPane).toHaveBeenCalledTimes(1)

        // Taken, it is on the list the server keeps.
        const { contextKey } = selectedAsk(
          useAskConversationStore.getState(),
          PARENT
        )!
        act(() =>
          useAskConversationStore
            .getState()
            .setCreated(contextKey, 71, PARENT, -111)
        )
        expect(screen.queryByRole("button", { name: "why?" })).toBeNull()
      })

      it("keeps each failed draft reachable from its own source", () => {
        const target = {
          creating: false,
          kind: "ask" as const,
          parentConversationId: PARENT,
          conversationId: null,
          agentType: "codex" as const,
          folderId: 3,
          workingDir: "/repo",
          initialSend: null,
        }
        useAskConversationStore.setState({
          selected: { [PARENT]: "second" },
          targets: {
            first: { ...target, contextKey: "first", draftTitle: "earlier" },
            second: { ...target, contextKey: "second", draftTitle: "last" },
            other: {
              ...target,
              contextKey: "other",
              draftTitle: "elsewhere",
              parentConversationId: PARENT + 1,
            },
          },
        })
        renderAskable()
        expect(
          screen.getByRole("button", { name: /Ask conversations/ })
        ).toHaveTextContent("2 conversations")
        expect(screen.queryByText("elsewhere")).toBeNull()
        fireEvent.click(screen.getByRole("button", { name: "earlier" }))
        expect(
          selectedAsk(useAskConversationStore.getState(), PARENT)?.contextKey
        ).toBe("first")
        fireEvent.click(screen.getByRole("button", { name: "last" }))
        expect(
          selectedAsk(useAskConversationStore.getState(), PARENT)?.contextKey
        ).toBe("second")
        expect(activateConversationPane).toHaveBeenCalledTimes(2)
      })

      it("keeps a question being typed while folded, drops it on close", () => {
        renderAskable()
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        const header = screen.getByRole("button", { name: /Ask conversations/ })
        fireEvent.click(header)
        expect(screen.getByTestId("ask-composer")).not.toBeVisible()
        fireEvent.click(header)
        expect(screen.getByTestId("ask-composer")).toBeVisible()
        fireEvent.click(screen.getByRole("button", { name: "close-ask" }))
        expect(screen.queryByTestId("ask-composer")).not.toBeInTheDocument()
      })

      it("starts over on another conversation", () => {
        const { rerender, at } = renderAskable()
        fireEvent.click(
          screen.getByRole("button", { name: "Ask about this session…" })
        )
        rerender(at(80))
        expect(screen.queryByTestId("ask-composer")).not.toBeInTheDocument()
      })
    })

    it("puts the agent's icon in the header icon's column, its status a dot on it", () => {
      renderAsks()
      const row = screen.getByText("What does this do?").closest("li")!
      const icon = within(row).getByTestId("agent-icon")
      // The icon's column is the first thing in the row, as the header's is.
      const column = icon.closest("span.w-5")!
      expect(column).toHaveAttribute("aria-hidden", "true")
      expect(column.nextElementSibling).toHaveTextContent("What does this do?")
      // The status rides the icon's corner.
      const dot = icon.parentElement!.querySelector(".absolute.rounded-full")
      expect(dot).not.toBeNull()
      expect(dot).toHaveClass("motion-safe:animate-pulse")
    })

    it("asks before converting without a separate menu", () => {
      renderAsks()
      expect(
        screen.queryByRole("button", { name: "More actions" })
      ).not.toBeInTheDocument()
      fireEvent.click(
        screen.getByRole("button", { name: "Convert to normal conversation" })
      )
      const dialog = screen.getByRole("alertdialog")
      expect(dialog).toHaveTextContent("What does this do?")
      expect(mockDetach).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole("button", { name: "Convert" }))
      expect(mockDetach).toHaveBeenCalledWith(71)
    })

    it("drops a pending confirmation when another conversation takes the panel", () => {
      const other = { ...ask, id: 81, parent_id: 80 } as DbConversationSummary
      const { rerender } = renderAsks()
      mockAsks.mockImplementation((id, kind) =>
        kind !== "ask"
          ? null
          : id === PARENT
            ? [ask]
            : id === 80
              ? [other]
              : null
      )
      fireEvent.click(
        screen.getByRole("button", { name: "Convert to normal conversation" })
      )
      expect(screen.getByRole("alertdialog")).toBeInTheDocument()
      const at = (parent: number) => (
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionDetailsInsights
            conversationId={CONVERSATION}
            dbConversationId={parent}
            active
          />
        </NextIntlClientProvider>
      )
      rerender(at(80))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      // Nor does it come back with the first conversation.
      rerender(at(PARENT))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(mockDetach).not.toHaveBeenCalled()
    })

    it("converts nothing when the dialog is cancelled", () => {
      renderAsks()
      fireEvent.click(
        screen.getByRole("button", { name: "Convert to normal conversation" })
      )
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", {
          name: "Cancel",
        })
      )
      expect(mockDetach).not.toHaveBeenCalled()
    })

    it("opens a linked ask in the panel or directly beside files", () => {
      openAskTab.mockClear()
      activateConversationPane.mockClear()
      renderAsks()
      fireEvent.click(screen.getByText("What does this do?"))
      expect(openAskTab).not.toHaveBeenCalled()
      expect(
        selectedAsk(useAskConversationStore.getState(), PARENT)
      ).toMatchObject({
        kind: "ask",
        parentConversationId: PARENT,
        conversationId: 71,
      })
      expect(activateConversationPane).toHaveBeenCalledTimes(1)
      fireEvent.click(
        screen.getByRole("button", {
          name: enMessages.Folder.askConversations.openBesideFiles,
        })
      )
      expect(openAskTab).toHaveBeenCalledWith({
        kind: "ask",
        conversationId: 71,
        parentConversationId: PARENT,
        agentType: "codex",
        folderId: 1,
        workingDir: null,
        title: "What does this do?",
      })
      act(() => useAskConversationStore.getState().reset())
    })
  })

  describe("check conversations", () => {
    const PARENT = 70
    const check = {
      id: 91,
      folder_id: 1,
      title: "Check: the cache is cleared on save",
      title_locked: true,
      agent_type: "codex",
      status: "completed",
      kind: "check",
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 2,
      child_count: 0,
      created_at: "2026-11-25T10:00:00.000Z",
      updated_at: "2026-11-25T10:00:00.000Z",
      pinned_at: null,
      parent_id: PARENT,
    } as unknown as DbConversationSummary

    function renderChecks() {
      mockAsks.mockImplementation((id, kind) =>
        id === PARENT && kind === "check" ? [check] : null
      )
      return render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionDetailsInsights
            conversationId={CONVERSATION}
            dbConversationId={PARENT}
            active
          />
        </NextIntlClientProvider>
      )
    }

    afterEach(() => {
      act(() => useAskConversationStore.getState().reset())
    })

    it("lists the checks in a card of their own", () => {
      renderChecks()
      const header = screen.getByRole("button", {
        name: /Check conversations/,
      })
      expect(header).toHaveTextContent("1 conversation")
      expect(
        screen.getByText("Check: the cache is cleared on save")
      ).toBeInTheDocument()
      // The asks' section stays, empty: it is where a question is asked.
      expect(
        screen.getByRole("button", { name: /Ask conversations/ })
      ).toHaveTextContent("0 conversations")
    })

    it("opens a check in the panel by default and keeps the dock-beside-files button", () => {
      openAskTab.mockClear()
      renderChecks()
      fireEvent.click(screen.getByText("Check: the cache is cleared on save"))
      expect(
        selectedAsk(useAskConversationStore.getState(), PARENT)
      ).toMatchObject({
        kind: "check",
        parentConversationId: PARENT,
        conversationId: 91,
        agentType: "codex",
        folderId: 1,
      })
      expect(activateConversationPane).toHaveBeenCalledTimes(1)
      fireEvent.click(
        screen.getByRole("button", {
          name: enMessages.Folder.askConversations.openBesideFiles,
        })
      )
      expect(openAskTab).toHaveBeenCalledWith({
        kind: "check",
        conversationId: 91,
        parentConversationId: PARENT,
        agentType: "codex",
        folderId: 1,
        workingDir: null,
        title: "Check: the cache is cleared on save",
      })
    })

    it("converts a check only once confirmed", () => {
      renderChecks()
      fireEvent.click(
        screen.getByRole("button", { name: "Convert to normal conversation" })
      )
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", {
          name: "Convert",
        })
      )
      expect(mockDetach).toHaveBeenCalledWith(91)
    })
  })

  describe("message navigator", () => {
    const nav = {
      count: 2,
      entries: [navEntry("u1", 1), navEntry("u2", 2)],
    }

    it("asks the transcript for its rows while they show", () => {
      publish(insights({ nav }))
      const { unmount } = renderPanel()
      expect(navDemand()).toBe(1)
      unmount()
      expect(navDemand()).toBe(0)
    })

    it("doesn't ask while the panel is hidden", () => {
      publish(insights({ nav }))
      renderPanel(false)
      expect(navDemand()).toBe(0)
      // Still listed, by count, for when it shows.
      expect(
        screen.getByRole("button", { name: /Message navigation/ })
      ).toHaveTextContent("2")
    })

    it("stops asking once collapsed", () => {
      publish(insights({ nav }))
      renderPanel()
      fireEvent.click(
        screen.getByRole("button", { name: /Message navigation/ })
      )
      expect(navDemand()).toBe(0)
      expect(screen.queryByText("message 1")).not.toBeInTheDocument()
    })

    it("jumps to a message through the transcript", () => {
      const actions = makeActions()
      publish(insights({ nav, actions }))
      renderPanel()
      fireEvent.click(screen.getByText("message 2"))
      expect(actions.selectNavEntry).toHaveBeenCalledWith(nav.entries[1])
    })

    it("highlights the message the transcript shows", () => {
      publish(insights({ nav: { ...nav, currentTurnId: "u2" } }))
      renderPanel()
      expect(screen.getByText("message 2").closest("button")).toHaveAttribute(
        "aria-current",
        "location"
      )
    })

    it("opens another conversation's messages its own way", () => {
      const withFiles = (turnId: string, ordinal: number): MessageNavEntry => ({
        ...navEntry(turnId, ordinal),
        additions: 1,
        files: [
          {
            id: `${turnId}-f`,
            path: `/repo/${turnId}.ts`,
            additions: 1,
            deletions: 0,
            diff: null,
          },
        ],
        hasChanges: true,
      })
      const entries = [withFiles("u1", 1), withFiles("u2", 2)]
      // The chevron that opens and closes the latest message's row.
      const latest = () =>
        screen
          .getByText("message 2")
          .closest("button")!
          .parentElement!.querySelector("[data-testid='nav-message-toggle']")!
      publish(insights({ nav: { count: 2, entries } }))
      const view = render(panel(true, CONVERSATION))
      expect(latest()).toHaveAttribute("aria-expanded", "true")
      fireEvent.click(screen.getByRole("button", { name: "Collapse" }))
      expect(latest()).toHaveAttribute("aria-expanded", "false")

      // Turn ids repeat across conversations; what was closed doesn't.
      act(() =>
        publishTranscriptInsights(
          8,
          "other",
          insights({ nav: { count: 2, entries } })
        )
      )
      view.rerender(panel(true, 8))
      expect(latest()).toHaveAttribute("aria-expanded", "true")
      act(() => retractTranscriptInsights(8, "other"))
    })

    it("is absent, and asks nothing, while there are no messages", () => {
      publish(insights({ nav: { count: 0, entries: [] } }))
      renderPanel()
      expect(
        screen.queryByRole("button", { name: /Message navigation/ })
      ).not.toBeInTheDocument()
      expect(navDemand()).toBe(0)
    })
  })

  it("lists the plan, then the messages", () => {
    publish(
      insights({
        plan: {
          entries: [{ content: "step", status: "pending", priority: "low" }],
        },
        nav: { count: 1, entries: [navEntry("u1", 1)] },
      })
    )
    renderPanel()
    const headers = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent)
    expect(headers).toEqual([
      expect.stringContaining("Agent Plan"),
      expect.stringContaining("Message navigation"),
    ])
  })

  it("hands the navigator the message the agent is answering", () => {
    publish(
      insights({
        nav: {
          count: 2,
          entries: [navEntry("u1", 1), navEntry("u2", 2)],
          running: { turnId: "u2" },
        },
      })
    )
    renderPanel()
    const runningBtn = screen.getByText("message 2").closest("button")!
    expect(within(runningBtn).getByText("2")).toHaveClass(
      "bg-primary/15",
      "text-primary"
    )
  })

  it("defaults message navigation to newest first and persists sort toggle", () => {
    publish(
      insights({
        nav: {
          count: 2,
          entries: [navEntry("u1", 1), navEntry("u2", 2)],
        },
      })
    )
    renderPanel()
    const labels = () =>
      screen.getAllByTestId("nav-message").map((row) => row.textContent)
    expect(labels()[0]).toContain("message 2")
    expect(labels()[1]).toContain("message 1")

    const toggle = screen.getByTestId("message-nav-order-toggle")
    expect(toggle).toHaveAccessibleName("Newest first")
    fireEvent.click(toggle)
    expect(toggle).toHaveAccessibleName("Oldest first")
    expect(labels()[0]).toContain("message 1")
    expect(labels()[1]).toContain("message 2")
    expect(
      localStorage.getItem("workspace:session-details:message-nav-order")
    ).toBe("asc")
  })

  // The icon on the rows' left column, so each title lines up with the
  // rows' text; the chevron that folds the section at the header's end.
  it("heads a section with its icon and ends it with a chevron", () => {
    publish(
      insights({
        plan: {
          entries: [{ content: "step", status: "pending", priority: "low" }],
        },
        nav: { count: 1, entries: [navEntry("u1", 1)] },
      })
    )
    renderPanel()
    for (const title of ["Agent Plan", "Message navigation"]) {
      const header = screen.getByRole("button", { name: new RegExp(title) })
      const icons = header.querySelectorAll("svg")
      const label = within(header).getByText(title)
      // In the title's colour, not the theme's.
      expect(icons[0].parentElement).toHaveClass("text-foreground")
      expect(label).toHaveClass("text-foreground")
      expect(
        icons[0].compareDocumentPosition(label) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      const chevron = icons[icons.length - 1]
      expect(chevron).toHaveClass("lucide-chevron-down")
      expect(
        label.compareDocumentPosition(chevron) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
  })

  // Folded it points along the header; open, down at what the section shows.
  it("turns the chevron down once the section opens", () => {
    publish(insights({ nav: { count: 1, entries: [navEntry("u1", 1)] } }))
    renderPanel()
    const header = screen.getByRole("button", { name: /Message navigation/ })
    const chevron = () => {
      const icons = header.querySelectorAll("svg")
      return icons[icons.length - 1]
    }
    const wasOpen = header.getAttribute("aria-expanded") === "true"
    expect(chevron().classList.contains("-rotate-90")).toBe(!wasOpen)
    fireEvent.click(header)
    expect(header).toHaveAttribute("aria-expanded", String(!wasOpen))
    expect(chevron().classList.contains("-rotate-90")).toBe(wasOpen)
  })

  describe("sub-agents", () => {
    const PARENT = 159
    const WF_UUID_1 = "fe58ede7-3446-417b-af22-8a80919b2797"

    it("renders strictly native ACP transcript sub-agents and excludes delegated DB sessions", () => {
      const delegatedRow: DbConversationSummary = {
        id: 370,
        folder_id: 1,
        title: "Codex upstream analysis",
        title_locked: true,
        agent_type: "codex",
        status: "pending_review",
        kind: "delegate",
        model: null,
        git_branch: null,
        external_id: null,
        message_count: 10,
        child_count: 0,
        created_at: "2026-12-12T00:00:00.000Z",
        updated_at: "2026-12-12T00:00:00.000Z",
        pinned_at: null,
        parent_id: PARENT,
      }
      mockAsks.mockImplementation((id, kind) =>
        id === PARENT && kind === "delegate" ? [delegatedRow] : null
      )

      act(() =>
        publishTranscriptInsights(CONVERSATION, "transcript", {
          ...insights(),
          subAgents: [
            {
              kind: "agentSession",
              key: `wf-1:wf:${WF_UUID_1}`,
              parentToolUseId: "wf-1",
              agentType: "antigravity",
              sessionId: WF_UUID_1,
              subagentType: "self",
              description: "Translate day0_intro",
              prompt: null,
              status: "completed",
              live: false,
            },
            {
              kind: "inlineAgent",
              key: "claude-1:inline",
              parentToolUseId: "claude-1",
              agentType: "claude_code",
              subagentType: "Explore",
              description: "Scan codebase",
              prompt: "Find callers",
              status: "completed",
              part: null,
            },
          ],
        })
      )

      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionDetailsInsights
            conversationId={CONVERSATION}
            dbConversationId={PARENT}
            active
          />
        </NextIntlClientProvider>
      )

      const subHeader = screen.getByRole("button", { name: /Sub-agents/ })
      expect(subHeader).toHaveTextContent("2 sub-agents")
      expect(screen.getByText("self: Translate day0_intro")).toBeInTheDocument()
      expect(screen.getByText("Explore: Scan codebase")).toBeInTheDocument()
      expect(screen.queryByTestId("session-sub-agent-child")).toBeNull()

      const delegatedHeader = screen.getByRole("button", {
        name: /Delegated sessions/,
      })
      expect(delegatedHeader).toHaveTextContent("1 conversation")
      fireEvent.click(screen.getByText("Codex upstream analysis"))
      expect(mockOpenConversationSummary).toHaveBeenCalledWith(delegatedRow)

      const row = screen.getByText("Codex upstream analysis").closest("li")!
      fireEvent.click(
        within(row).getByRole("button", {
          name: "Convert to normal conversation",
        })
      )
      fireEvent.click(screen.getByRole("button", { name: "Convert" }))
      expect(mockDetachDelegate).toHaveBeenCalledWith(370)
    })

    it("reveals the owning user turn of an outlined inline sub-agent even when message navigation is collapsed", () => {
      const actions = makeActions()
      act(() =>
        publishTranscriptInsights(CONVERSATION, "transcript", {
          ...insights({ actions, nav: { count: 10, entries: [] } }),
          subAgents: [
            {
              kind: "inlineAgent",
              key: "claude-early:inline",
              parentToolUseId: "claude-early",
              agentType: "claude_code",
              subagentType: "Explore",
              description: "Early outline agent",
              prompt: "Check older turn",
              status: "completed",
              part: null,
              turnId: "user-early-2",
              turnIndex: 4,
            },
          ],
        })
      )

      renderPanel()
      fireEvent.click(screen.getByText("Explore: Early outline agent"))
      expect(actions.revealTurn).toHaveBeenCalledWith("user-early-2", 4)
    })
  })

  describe("Antigravity swarm section", () => {
    const SESSION = "f0ce739e-0ea2-4490-954c-d9787729a57e"
    const WORKER_UUID = "22222222-2222-2222-2222-222222222222"

    it("renders swarm members and opens board & member viewers", () => {
      const openViewer = vi.fn()
      const board: AntigravitySwarmBoard = {
        swarm_id: "sw-1",
        title: "Code Audit Swarm",
        created_at: null,
        backend: "file",
        members: [
          {
            name: "coordinator",
            conversation_id: SESSION,
            role: "coordinator",
            added_by: null,
            status: "waiting",
            phase: "RUNNING",
            desired_state: "RUNNING",
            wake_mode: "mentions",
            model: "claude-opus-5-5",
            workspace_mode: "inherit",
            killed: false,
            last_read_seq: 1,
            wait_since: null,
          },
          {
            name: "reviewer",
            conversation_id: WORKER_UUID,
            role: "worker",
            added_by: "coordinator",
            status: "working",
            phase: "RUNNING",
            desired_state: "RUNNING",
            wake_mode: "working",
            model: "gemini-4-neon",
            workspace_mode: "share",
            killed: false,
            last_read_seq: 1,
            wait_since: null,
          },
        ],
        plan: {
          goal_title: null,
          goal_line: null,
          tasks: { reviewer: "Inspect drawer changes" },
          threads: [],
        },
        posts: [],
        total_posts: 0,
      }
      const loaded = {
        board,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      }
      mockUseSwarmBoard.mockReturnValue(loaded)

      const tree = (hidden: boolean, session: string = SESSION) => (
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionViewerHostContext.Provider value={{ open: openViewer }}>
            <OverlayHostHiddenProvider hidden={hidden}>
              <SessionDetailsInsights
                conversationId={CONVERSATION}
                dbConversationId={200}
                agentType="antigravity"
                externalId={session}
                active
              />
            </OverlayHostHiddenProvider>
          </SessionViewerHostContext.Provider>
        </NextIntlClientProvider>
      )
      const { rerender } = render(tree(false))

      expect(screen.getByText("Code Audit Swarm")).toBeInTheDocument()
      expect(screen.getByText("2/2 active")).toBeInTheDocument()

      fireEvent.click(screen.getByTestId("swarm-open-board"))
      expect(openViewer).toHaveBeenCalledWith({
        kind: "swarmBoard",
        sessionId: SESSION,
        liveHint: false,
      })

      fireEvent.click(screen.getByTestId("swarm-member-reviewer"))
      expect(openViewer).toHaveBeenCalledWith({
        kind: "agentSession",
        sessionId: WORKER_UUID,
        agentType: "antigravity",
        subagentType: "reviewer",
        description: "gemini-4-neon",
        swarmSessionId: SESSION,
        live: true,
      })

      // An ask covers this tab. The inactive hooks return no board.
      mockUseSwarmBoard.mockReturnValue({ ...loaded, board: null })
      rerender(tree(true))
      for (const probe of [mockUseSwarmBoard, mockUseTeamworkBoard]) {
        expect(probe).toHaveBeenLastCalledWith(
          expect.objectContaining({ active: false })
        )
      }
      expect(screen.getByText("Code Audit Swarm")).toBeInTheDocument()
      mockUseSwarmBoard.mockReturnValue(loaded)
      rerender(tree(false))
      for (const probe of [mockUseSwarmBoard, mockUseTeamworkBoard]) {
        expect(probe).toHaveBeenLastCalledWith(
          expect.objectContaining({ active: true })
        )
      }
      mockUseSwarmBoard.mockReturnValue({ ...loaded, board: null })
      rerender(tree(true, "another-session"))
      expect(screen.queryByText("Code Audit Swarm")).toBeNull()
    })

    it("falls back to transcript swarm roster before disk files flush", () => {
      act(() =>
        publishTranscriptInsights(CONVERSATION, "transcript", {
          ...insights(),
          swarm: {
            title: "Transcript Swarm",
            members: [
              {
                name: "audit-1",
                status: "working",
                model: "gemini-4-neon",
                workspaceMode: "share",
                brief: "Inspect frontend",
              },
            ],
          },
        })
      )

      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionDetailsInsights
            conversationId={CONVERSATION}
            dbConversationId={null}
            agentType="antigravity"
            externalId={SESSION}
            active
          />
        </NextIntlClientProvider>
      )

      expect(screen.getByText("Transcript Swarm")).toBeInTheDocument()
      expect(screen.getByText("audit-1")).toBeInTheDocument()
      expect(screen.getByText("Inspect frontend")).toBeInTheDocument()
      expect(mockUseSwarmBoard).toHaveBeenLastCalledWith(
        expect.objectContaining({ liveHint: false })
      )
    })
  })

  describe("Teamwork section", () => {
    const SESSION = "10000001-0000-4000-8000-000000000001"
    const SENTINEL_UUID = "10000002-0000-4000-8000-000000000002"
    const PEER_UUID = "10000005-0000-4000-8000-000000000005"

    afterEach(() => {
      mockUseTeamworkBoard.mockReset()
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })
    })

    it("renders teamwork members, deduplicates sentinel from sub-agents, and opens drawer/member transcript", () => {
      const openViewer = vi.fn()
      mockUseTeamworkBoard.mockReturnValue({
        board: {
          runs: [
            {
              sentinel_id: SENTINEL_UUID,
              title: "Sample App Design Proposal",
              mission: "Analyze repos",
              phase: "running",
              route: "General",
              verdict: "PASS",
              created_at: "2026-12-19T10:02:43Z",
              updated_at: "2026-12-19T10:25:00Z",
              delivered_files: [],
              members: [
                {
                  conversation_id: SENTINEL_UUID,
                  parent_conversation_id: SESSION,
                  tier: "sentinel",
                  agent_name: "teamwork",
                  role: "Sentinel",
                  status: "waiting",
                  status_detail: null,
                  milestone: null,
                  owned_files: null,
                  step_count: 20,
                  last_modified_time: null,
                },
                {
                  conversation_id: PEER_UUID,
                  parent_conversation_id: SENTINEL_UUID,
                  tier: "peer",
                  agent_name: "teamwork_spec_miner",
                  role: "Spec Miner",
                  status: "working",
                  status_detail: "In Progress",
                  milestone: "M1",
                  owned_files: "SPEC.md",
                  step_count: 80,
                  last_modified_time: null,
                },
              ],
              documents: [],
            },
          ],
        },
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })

      act(() =>
        publishTranscriptInsights(CONVERSATION, "transcript", {
          ...insights(),
          subAgents: [
            {
              kind: "agentSession",
              key: `call-1:session:${SENTINEL_UUID}`,
              parentToolUseId: "call-1",
              agentType: "antigravity",
              sessionId: SENTINEL_UUID,
              subagentType: "teamwork",
              description: "Duplicate teamwork sentinel",
              prompt: "Analyze repos",
              status: "launched",
              live: false,
            },
          ],
        })
      )

      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SessionViewerHostContext.Provider value={{ open: openViewer }}>
            <SessionDetailsInsights
              conversationId={CONVERSATION}
              dbConversationId={267}
              agentType="antigravity"
              externalId={SESSION}
              active
            />
          </SessionViewerHostContext.Provider>
        </NextIntlClientProvider>
      )

      expect(screen.getByText("Sample App Design Proposal")).toBeInTheDocument()
      expect(screen.getByText("2/2 active")).toBeInTheDocument()
      expect(
        screen.queryByText("Duplicate teamwork sentinel")
      ).not.toBeInTheDocument()

      fireEvent.click(screen.getByTestId("teamwork-open-board"))
      expect(openViewer).toHaveBeenCalledWith({
        kind: "teamworkBoard",
        sessionId: SESSION,
        liveHint: false,
      })

      fireEvent.click(screen.getByTestId(`teamwork-member-${PEER_UUID}`))
      expect(openViewer).toHaveBeenCalledWith({
        kind: "agentSession",
        sessionId: PEER_UUID,
        agentType: "antigravity",
        subagentType: "teamwork_spec_miner",
        description: "Spec Miner",
        teamworkSessionId: SESSION,
        live: true,
      })
    })

    it("refreshes swarm, teamwork, and linked conversations on aux-tab refresh", () => {
      const refreshSwarm = vi.fn(async () => {})
      const refreshTeamwork = vi.fn(async () => {})
      mockUseSwarmBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: refreshSwarm,
      })
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: refreshTeamwork,
      })
      const bus = createAuxTabRefreshBus()
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <AuxPanelRefreshProvider bus={bus}>
            <SessionDetailsInsights
              conversationId={CONVERSATION}
              dbConversationId={267}
              agentType="antigravity"
              externalId={SESSION}
              active
            />
          </AuxPanelRefreshProvider>
        </NextIntlClientProvider>
      )
      expect(mockAsks).toHaveBeenCalledWith(267, "delegate", 0)
      expect(mockAsks).toHaveBeenCalledWith(267, "ask", 0)
      expect(mockAsks).toHaveBeenCalledWith(267, "check", 0)

      mockAsks.mockClear()
      act(() => {
        bus.emit("session_details")
      })
      expect(refreshSwarm).toHaveBeenCalledTimes(1)
      expect(refreshTeamwork).toHaveBeenCalledTimes(1)
      expect(mockAsks).toHaveBeenCalledWith(267, "delegate", 1)
      expect(mockAsks).toHaveBeenCalledWith(267, "ask", 1)
      expect(mockAsks).toHaveBeenCalledWith(267, "check", 1)
    })
  })
})
