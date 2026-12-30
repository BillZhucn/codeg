import { useContext, type ReactNode } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import {
  ActivityLiveProvider,
  useActivityLive,
} from "@/components/message/activity/activity-live-context"
import {
  RevealRequests,
  TimelineRevealContext,
} from "@/components/message/activity/use-timeline-window"
import { FileReferenceMenuContext } from "@/components/message/file-reference-actions"
import {
  GoalControlProvider,
  LEGACY_GOAL_ACTIONS,
  useGoalControl,
} from "@/components/message/goal-control-context"
import {
  MessageScrollProvider,
  useMessageScroll,
} from "@/components/message/message-scroll-context"
import {
  RunningBackgroundAgentsProvider,
  useRunningBackgroundAgents,
} from "@/components/message/running-background-agents-context"
import {
  TurnAgentProvider,
  useTurnAgent,
} from "@/components/message/turn-agent-context"
import enMessages from "@/i18n/messages/en.json"
import { EMPTY_TOOL_APPROVALS } from "@/lib/activity/approval"
import type {
  DbConversationDetail,
  DbConversationSummary,
  MessageTurn,
} from "@/lib/types"
import { SessionInfoPreviewPanel } from "./session-info-preview-panel"

const {
  mockGetFolderConversation,
  mockGetFolderConversationTurns,
  mockSnapshot,
  mockOpenConversations,
  mockOpenTab,
  mockAddFolderToWorkspaceById,
  mockCopyTextToClipboard,
  mockToastError,
  mockRemoveConversation,
  mockSetLiveOwnsActiveTurn,
  mockFetchDetail,
  mockRefetchDetail,
  mockEnv,
} = vi.hoisted(() => {
  const openConversations = vi.fn()
  const addFolderToWorkspaceById = vi.fn()
  return {
    mockGetFolderConversation: vi.fn(),
    mockGetFolderConversationTurns: vi.fn(),
    mockSnapshot: vi.fn(),
    mockOpenConversations: openConversations,
    mockOpenTab: vi.fn(),
    mockAddFolderToWorkspaceById: addFolderToWorkspaceById,
    mockCopyTextToClipboard: vi.fn(),
    mockToastError: vi.fn(),
    mockRemoveConversation: vi.fn(),
    mockSetLiveOwnsActiveTurn: vi.fn(),
    mockFetchDetail: vi.fn(),
    mockRefetchDetail: vi.fn(),
    mockEnv: {
      route: { openConversations } as { openConversations: () => void } | null,
      workspaceState: {
        folders: [{ id: 7, path: "D:\\work\\sample-project" }],
        allFolders: [{ id: 7, path: "D:\\work\\sample-project" }],
        foldersHydrated: true,
        addFolderToWorkspaceById,
      },
    },
  }
})

vi.mock("@/lib/api", () => ({
  getFolderConversation: (...args: unknown[]) =>
    mockGetFolderConversation(...args),
}))
vi.mock("@/lib/api/transcript", () => ({
  isStaleTranscriptCursor: (e: unknown) => e === "stale",
}))
vi.mock("@/lib/api/history-transcript", () => ({
  getConversationTranscript: (...args: unknown[]) => mockSnapshot(...args),
  getConversationTranscriptPage: (...args: unknown[]) =>
    mockGetFolderConversationTurns(...args),
}))

vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => mockEnv.route,
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabStore: {
    getState: () => ({ openTab: mockOpenTab }),
  },
}))

vi.mock("@/stores/app-workspace-store", () => {
  const useAppWorkspaceStore = (
    selector: (s: typeof mockEnv.workspaceState) => unknown
  ) => selector(mockEnv.workspaceState)
  useAppWorkspaceStore.getState = () => mockEnv.workspaceState
  useAppWorkspaceStore.subscribe = () => () => {}
  return { useAppWorkspaceStore }
})

vi.mock("@/stores/conversation-runtime-store", () => ({
  useConversationRuntimeActions: () => ({
    removeConversation: mockRemoveConversation,
    setLiveOwnsActiveTurn: mockSetLiveOwnsActiveTurn,
    fetchDetail: mockFetchDetail,
    refetchDetail: mockRefetchDetail,
  }),
}))

vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => () => "handoff",
}))

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: ({ agentType }: { agentType: string }) => (
    <span data-testid="agent-icon" data-agent-type={agentType} />
  ),
}))

vi.mock("@/components/ai-elements/message", () => ({
  Message: ({ from, children }: { from: string; children: ReactNode }) => (
    <div data-testid="preview-message" data-role={from}>
      {children}
    </div>
  ),
  MessageContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="preview-message-content">{children}</div>
  ),
}))

vi.mock("@/components/ai-elements/markdown-local-image", () => ({
  MarkdownImageProvider: ({
    rootPath,
    children,
  }: {
    rootPath: string | null
    children: ReactNode
  }) => (
    <div data-testid="markdown-image-provider" data-root={rootPath ?? ""}>
      {children}
    </div>
  ),
}))

vi.mock("@/components/message/content-parts-renderer", () => ({
  ContentPartsRenderer: ({
    parts,
    role,
  }: {
    parts: Array<{ type: string; text?: string }>
    role?: string
  }) => {
    const goalControl = useGoalControl()
    const activityLive = useActivityLive()
    const runningBgAgents = useRunningBackgroundAgents()
    const turnAgent = useTurnAgent()
    const messageScroll = useMessageScroll()
    const timelineReveal = useContext(TimelineRevealContext)
    const fileMenu = useContext(FileReferenceMenuContext)
    return (
      <div
        data-testid="preview-turn-parts"
        data-role={role ?? ""}
        data-goal-has-control={String(Boolean(goalControl.onGoalControl))}
        data-goal-actions-count={String(goalControl.actions.length)}
        data-awaiting-tool={activityLive.awaitingToolCallId ?? ""}
        data-awaiting-user={String(activityLive.awaitingUser)}
        data-bg-agents-count={String(runningBgAgents.size)}
        data-turn-agent-type={turnAgent.agentType ?? ""}
        data-turn-conversation-id={String(turnAgent.conversationId ?? "")}
        data-has-message-scroll={String(Boolean(messageScroll))}
        data-has-timeline-reveal={String(Boolean(timelineReveal))}
        data-has-file-menu={String(Boolean(fileMenu))}
      >
        {parts.map((p) => (p.type === "text" ? p.text : "")).join("")}
      </div>
    )
  },
}))

vi.mock("@/components/message/user-image-attachments", () => ({
  UserImageAttachments: () => null,
}))

vi.mock("@/components/message/user-resource-links", () => ({
  UserResourceLinks: () => null,
}))

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
  },
}))

vi.mock("@/lib/utils", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils")
  return {
    ...actual,
    copyTextToClipboard: (...args: unknown[]) =>
      mockCopyTextToClipboard(...args),
  }
})

function makeSummary(
  overrides?: Partial<DbConversationSummary>
): DbConversationSummary {
  return {
    id: 209,
    folder_id: 7,
    title: "Build Pipeline Performance Analysis",
    title_locked: false,
    agent_type: "antigravity",
    status: "pending_review",
    kind: "regular",
    model: "gemini-pro-orchestrator-neon",
    git_branch: "main",
    external_id: "ext-209",
    message_count: 2,
    child_count: 0,
    created_at: "2026-12-15T10:00:00Z",
    updated_at: "2026-12-15T10:05:00Z",
    pinned_at: null,
    ...overrides,
  }
}

function makeTurn(
  id: string,
  role: MessageTurn["role"],
  text: string
): MessageTurn {
  return {
    id,
    role,
    blocks: [{ type: "text", text }],
    timestamp: "2026-12-15T10:00:00Z",
  }
}

function makeDetail(
  overrides?: Partial<DbConversationDetail>
): DbConversationDetail {
  return {
    summary: makeSummary(),
    turns: [
      makeTurn("turn-1", "user", "How does the cache invalidation work?"),
      makeTurn(
        "turn-2",
        "assistant",
        "Stale entries expire after the configured TTL."
      ),
    ],
    turns_offset: 0,
    turns_total: 2,
    ...overrides,
  }
}

function previewSnapshot(list: MessageTurn[], before = 0) {
  return {
    seq: 1,
    session: {},
    turns: list.map((t) => ({
      turn_id: t.id,
      attempt: 1,
      stop_reason: "end_turn",
    })),
    items: list.map((t) => {
      const first = t.blocks[0]
      const text = first?.type === "text" ? first.text : ""
      const core = { id: "item-" + t.id, turn_id: t.id, status: "completed" }
      return t.role === "user"
        ? {
            ...core,
            type: "user_message",
            source: "prompt",
            content: [{ type: "text", text }],
          }
        : { ...core, type: "assistant_text", text }
    }),
    older: before ? { before, prefix_hash: "0000000000000002" } : undefined,
  }
}

function renderPanel(props: {
  conversationId?: number
  rawOutput?: string | null
  isError?: boolean
  openSession?: (id: number) => void
}) {
  const ui = (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionInfoPreviewPanel
        conversationId={props.conversationId ?? 209}
        rawOutput={props.rawOutput}
        isError={props.isError}
      />
    </NextIntlClientProvider>
  )
  if (props.openSession) {
    return render(
      <SessionLinkOpenerContext.Provider value={props.openSession}>
        {ui}
      </SessionLinkOpenerContext.Provider>
    )
  }
  return render(ui)
}

describe("SessionInfoPreviewPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSnapshot
      .mockReset()
      .mockResolvedValue(previewSnapshot(makeDetail().turns))
    mockEnv.route = { openConversations: mockOpenConversations }
    mockEnv.workspaceState = {
      folders: [{ id: 7, path: "D:\\work\\sample-project" }],
      allFolders: [{ id: 7, path: "D:\\work\\sample-project" }],
      foldersHydrated: true,
      addFolderToWorkspaceById: mockAddFolderToWorkspaceById,
    }
    mockCopyTextToClipboard.mockResolvedValue(true)
    mockAddFolderToWorkspaceById.mockResolvedValue({
      id: 7,
      path: "D:\\work\\sample-project",
    })
  })

  it("loads and renders the referenced conversation without touching runtime store", async () => {
    mockGetFolderConversation.mockResolvedValue(makeDetail())

    renderPanel({})

    expect(mockGetFolderConversation).toHaveBeenCalledWith(209, {
      tailTurns: 40,
      withoutReplies: true,
    })

    expect(
      await screen.findByText("Build Pipeline Performance Analysis")
    ).toBeInTheDocument()
    expect(screen.getByTestId("agent-icon")).toHaveAttribute(
      "data-agent-type",
      "antigravity"
    )
    expect(
      screen.getByText("#209 · gemini-pro-orchestrator-neon · main")
    ).toBeInTheDocument()

    const turns = screen.getAllByTestId("preview-turn-parts")
    expect(turns.map((el) => el.textContent)).toEqual([
      "How does the cache invalidation work?",
      "Stale entries expire after the configured TTL.",
    ])
    expect(mockRemoveConversation).not.toHaveBeenCalled()
    expect(mockSetLiveOwnsActiveTurn).not.toHaveBeenCalled()
    expect(mockFetchDetail).not.toHaveBeenCalled()
    expect(mockRefetchDetail).not.toHaveBeenCalled()
  })

  it("opens a closed folder and focuses a pinned tab on Open session", async () => {
    mockEnv.workspaceState = {
      folders: [],
      allFolders: [{ id: 7, path: "D:\\work\\sample-project" }],
      foldersHydrated: true,
      addFolderToWorkspaceById: mockAddFolderToWorkspaceById,
    }
    mockGetFolderConversation.mockResolvedValue(makeDetail())

    renderPanel({})

    const openBtn = await screen.findByRole("button", { name: "Open session" })
    fireEvent.click(openBtn)

    await waitFor(() => {
      expect(mockAddFolderToWorkspaceById).toHaveBeenCalledWith(7)
      expect(mockOpenConversations).toHaveBeenCalled()
      expect(mockOpenTab).toHaveBeenCalledWith(
        7,
        209,
        "antigravity",
        true,
        "Build Pipeline Performance Analysis"
      )
    })
  })

  it("uses SessionLinkOpenerContext fallback without route and hides Open for personal sessions", async () => {
    mockEnv.route = null
    mockGetFolderConversation.mockResolvedValue(makeDetail())
    const openSession = vi.fn()

    const { rerender } = renderPanel({ openSession })

    const openBtn = await screen.findByRole("button", { name: "Open session" })
    fireEvent.click(openBtn)
    await waitFor(() => {
      expect(openSession).toHaveBeenCalledWith(209)
    })

    mockGetFolderConversation.mockResolvedValue(
      makeDetail({ summary: makeSummary({ id: 210, kind: "personal" }) })
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionLinkOpenerContext.Provider value={openSession}>
          <SessionInfoPreviewPanel conversationId={210} />
        </SessionLinkOpenerContext.Provider>
      </NextIntlClientProvider>
    )

    await screen.findByText("#210 · gemini-pro-orchestrator-neon · main")
    expect(
      screen.queryByRole("button", { name: "Open session" })
    ).not.toBeInTheDocument()
  })

  it("toggles between live session preview and assistant snapshot with copy", async () => {
    const rawOutput =
      "The tool's output was truncated.\nSession #209 (antigravity)\n="
    mockGetFolderConversation.mockResolvedValue(makeDetail())

    renderPanel({ rawOutput })

    await screen.findByText("Build Pipeline Performance Analysis")
    const txBtn = screen.getByRole("button", { name: "Current session" })
    const rawBtn = screen.getByRole("button", { name: "Sent to assistant" })
    expect(txBtn).toHaveAttribute("aria-pressed", "true")
    expect(rawBtn).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("session-preview-live-hint")).toHaveTextContent(
      enMessages.Folder.chat.codegMcpTool.sessionPreviewLiveHint
    )

    fireEvent.click(rawBtn)
    expect(txBtn).toHaveAttribute("aria-pressed", "false")
    expect(rawBtn).toHaveAttribute("aria-pressed", "true")
    expect(
      screen.queryByTestId("session-preview-live-hint")
    ).not.toBeInTheDocument()

    const pre = screen.getByTestId("session-preview-raw-output")
    expect(pre.tagName).toBe("PRE")
    expect(pre.textContent).toBe(rawOutput)

    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    await waitFor(() => {
      expect(mockCopyTextToClipboard).toHaveBeenCalledWith(rawOutput)
    })
    expect(await screen.findByText("Copied")).toBeInTheDocument()

    fireEvent.click(txBtn)
    expect(txBtn).toHaveAttribute("aria-pressed", "true")
    expect(rawBtn).toHaveAttribute("aria-pressed", "false")
    expect(
      screen.queryByTestId("session-preview-raw-output")
    ).not.toBeInTheDocument()
    expect(screen.getByTestId("session-preview-live-hint")).toBeInTheDocument()
    expect(screen.getAllByTestId("preview-turn-parts")).toHaveLength(2)
  })

  it("defaults to Sent to assistant when the tool call errored and rawOutput exists", async () => {
    mockGetFolderConversation.mockResolvedValue(makeDetail())

    renderPanel({ rawOutput: "Tool timed out", isError: true })

    const pre = await screen.findByTestId("session-preview-raw-output")
    expect(pre.textContent).toBe("Tool timed out")
    expect(
      screen.getByRole("button", { name: "Sent to assistant" })
    ).toHaveAttribute("aria-pressed", "true")

    fireEvent.click(screen.getByRole("button", { name: "Current session" }))
    expect(await screen.findAllByTestId("preview-turn-parts")).toHaveLength(2)
    expect(screen.getByTestId("session-preview-live-hint")).toBeInTheDocument()
  })

  it("shows fetch error with fallback action to view assistant snapshot", async () => {
    mockGetFolderConversation.mockRejectedValue(new Error("Session not found"))

    renderPanel({ rawOutput: "Session #209 raw summary" })

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Session not found"
    )
    expect(
      screen.queryByRole("button", { name: "Open session" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByTestId("session-preview-live-hint")
    ).not.toBeInTheDocument()

    const fallbackButtons = screen.getAllByRole("button", {
      name: "Sent to assistant",
    })
    fireEvent.click(fallbackButtons[fallbackButtons.length - 1])
    expect(screen.getByTestId("session-preview-raw-output").textContent).toBe(
      "Session #209 raw summary"
    )
  })

  it("loads earlier turns and prepends them cleanly", async () => {
    mockGetFolderConversation.mockResolvedValue(
      makeDetail({
        turns_offset: 2,
        turns_total: 4,
        prefix_hash: "0000000000000002",
      })
    )
    mockSnapshot.mockResolvedValueOnce(previewSnapshot(makeDetail().turns, 2))
    mockGetFolderConversationTurns.mockResolvedValue(
      previewSnapshot([
        makeTurn("turn-0a", "user", "Earlier user question"),
        makeTurn("turn-0b", "assistant", "Earlier assistant answer"),
      ])
    )

    renderPanel({})

    const loadMoreBtn = await screen.findByRole("button", {
      name: /Load earlier \(2 more\)/,
    })
    const existingBefore = screen.getAllByTestId("preview-turn-parts")
    fireEvent.click(loadMoreBtn)

    await waitFor(() => {
      expect(mockGetFolderConversationTurns).toHaveBeenCalledWith(
        209,
        { before: 2, prefix_hash: "0000000000000002" },
        40
      )
    })

    const turns = screen.getAllByTestId("preview-turn-parts")
    expect(turns.map((el) => el.textContent)).toEqual([
      "Earlier user question",
      "Earlier assistant answer",
      "How does the cache invalidation work?",
      "Stale entries expire after the configured TTL.",
    ])
    expect(turns[2]).toBe(existingBefore[0])
    expect(turns[3]).toBe(existingBefore[1])
  })

  it("reloads fresh tail when older page seam hash mismatches", async () => {
    mockGetFolderConversation
      .mockResolvedValueOnce(
        makeDetail({
          turns_offset: 2,
          turns_total: 4,
          prefix_hash: "0000000000000002",
        })
      )
      .mockResolvedValueOnce(
        makeDetail({
          turns: [
            makeTurn("turn-fresh", "assistant", "Compacted fresh summary"),
          ],
          turns_offset: 0,
          turns_total: 1,
          prefix_hash: null,
        })
      )
    mockSnapshot
      .mockResolvedValueOnce(previewSnapshot(makeDetail().turns, 2))
      .mockResolvedValueOnce(
        previewSnapshot([
          makeTurn("turn-fresh", "assistant", "Compacted fresh summary"),
        ])
      )
    mockGetFolderConversationTurns.mockRejectedValueOnce("stale")

    renderPanel({})

    const loadMoreBtn = await screen.findByRole("button", {
      name: /Load earlier \(2 more\)/,
    })
    fireEvent.click(loadMoreBtn)

    expect(
      await screen.findByText("Compacted fresh summary")
    ).toBeInTheDocument()
    expect(screen.queryByText("Stale turn")).not.toBeInTheDocument()
    expect(mockGetFolderConversation).toHaveBeenCalledTimes(2)
    expect(mockGetFolderConversation).toHaveBeenLastCalledWith(209, {
      tailTurns: 40,
      withoutReplies: true,
    })
  })

  it("isolates enclosing goal controls and live conversation contexts", async () => {
    const outerGoalControl = vi.fn()
    const outerScroll = {
      alignRow: vi.fn(),
      scrollToIndex: vi.fn(),
      revealFromAbove: vi.fn(),
    }
    const outerReveal = new RevealRequests()
    mockGetFolderConversation.mockResolvedValue(makeDetail())

    render(
      <GoalControlProvider
        value={{
          onGoalControl: outerGoalControl,
          currentStep: null,
          actions: LEGACY_GOAL_ACTIONS,
        }}
      >
        <ActivityLiveProvider
          value={{
            awaitingToolCallId: "outer-call",
            awaitingUser: true,
            approvals: EMPTY_TOOL_APPROVALS,
          }}
        >
          <RunningBackgroundAgentsProvider value={new Set(["outer-bg"])}>
            <TurnAgentProvider
              value={{ agentType: "codex", conversationId: 999 }}
            >
              <MessageScrollProvider value={outerScroll}>
                <TimelineRevealContext.Provider value={outerReveal}>
                  <FileReferenceMenuContext.Provider value={() => null}>
                    <div
                      className="chat-scroll-port"
                      data-testid="outer-scroll-port"
                    >
                      <NextIntlClientProvider locale="en" messages={enMessages}>
                        <SessionInfoPreviewPanel conversationId={209} />
                      </NextIntlClientProvider>
                    </div>
                  </FileReferenceMenuContext.Provider>
                </TimelineRevealContext.Provider>
              </MessageScrollProvider>
            </TurnAgentProvider>
          </RunningBackgroundAgentsProvider>
        </ActivityLiveProvider>
      </GoalControlProvider>
    )

    const turns = await screen.findAllByTestId("preview-turn-parts")
    const panel = screen.getByTestId("session-info-preview-panel")
    const innerPort = turns[0].closest(".chat-scroll-port")
    expect(innerPort).not.toBeNull()
    expect(panel.contains(innerPort)).toBe(true)
    expect(innerPort).not.toBe(screen.getByTestId("outer-scroll-port"))
    expect(turns[0]).toHaveAttribute("data-goal-has-control", "false")
    expect(turns[0]).toHaveAttribute("data-goal-actions-count", "0")
    expect(turns[0]).toHaveAttribute("data-awaiting-tool", "")
    expect(turns[0]).toHaveAttribute("data-awaiting-user", "false")
    expect(turns[0]).toHaveAttribute("data-bg-agents-count", "0")
    expect(turns[0]).toHaveAttribute("data-turn-agent-type", "antigravity")
    expect(turns[0]).toHaveAttribute("data-turn-conversation-id", "209")
    expect(turns[0]).toHaveAttribute("data-has-message-scroll", "false")
    expect(turns[0]).toHaveAttribute("data-has-timeline-reveal", "false")
    expect(turns[0]).toHaveAttribute("data-has-file-menu", "false")
    expect(outerGoalControl).not.toHaveBeenCalled()
  })
})
