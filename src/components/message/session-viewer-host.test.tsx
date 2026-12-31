/**
 * The invariant the host exists for: a "查看会话" drawer must outlive the card
 * that opened it.
 *
 * The cards live in virtua's rows, so scrolling far enough unmounts them. When
 * each card owned its own `open` state and rendered its own drawer, that
 * unmount closed the viewer out from under the user mid-read. These tests
 * unmount the opener directly — the same thing virtualization does, without
 * having to drive a scroll container in jsdom.
 */
import { act, render, screen } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"

import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import type {
  AntigravitySwarmBoard,
  AntigravityTeamworkBoard,
  DbConversationSummary,
} from "@/lib/types"
import { transcriptFromSnapshot } from "@/stores/conversation-runtime/transcript"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer"
import { SessionViewerHost, useSessionViewerHost } from "./session-viewer-host"

const { mockUseSwarmBoard, mockUseTeamworkBoard } = vi.hoisted(() => ({
  mockUseSwarmBoard: vi.fn<
    (opts: unknown) => {
      board: AntigravitySwarmBoard | null
      loading: boolean
      refreshing: boolean
      error: string | null
      refresh: () => Promise<void>
    }
  >(() => ({
    board: null,
    loading: false,
    refreshing: false,
    error: null,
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
    board: null,
    loading: false,
    refreshing: false,
    error: null,
    refresh: vi.fn(async () => {}),
  })),
}))
vi.mock("@/hooks/use-antigravity-swarm-board", () => ({
  useAntigravitySwarmBoard: (opts: unknown) => mockUseSwarmBoard(opts),
}))
vi.mock("@/hooks/use-antigravity-teamwork-board", () => ({
  useAntigravityTeamworkBoard: (opts: unknown) => mockUseTeamworkBoard(opts),
}))

// Both viewers reach the runtime provider tree / the conversation API. Stub
// them to sentinels that report what they were pointed at — this file is about
// ownership and lifetime, not about what a transcript renders.
vi.mock("./sub-agent-session-dialog", () => ({
  SubAgentSessionDialog: ({
    open,
    childConversationId,
    identity,
  }: {
    open: boolean
    childConversationId: number
    identity: { assistantName: string | null }
  }) =>
    open ? (
      <div
        data-testid="delegation-viewer"
        data-conversation-id={childConversationId}
        data-assistant-name={identity.assistantName ?? ""}
      />
    ) : null,
}))
vi.mock("./subagent-session-dialog", () => ({
  SubagentSessionDialog: ({
    open,
    sessionId,
    instance,
    live,
  }: {
    open: boolean
    sessionId: string
    instance?: string
    live: boolean
  }) =>
    open ? (
      <div
        data-testid="agent-session-viewer"
        data-session-id={sessionId}
        data-instance={instance}
        data-live={String(live)}
      />
    ) : null,
}))
vi.mock("./inline-subagent-session-dialog", () => ({
  InlineSubagentSessionDialog: ({
    open,
    part,
    agentType,
  }: {
    open: boolean
    part: AdaptedToolCallPart
    agentType: string
  }) =>
    open ? (
      <div
        data-testid="inline-agent-viewer"
        data-call-id={part.toolCallId}
        data-agent-type={agentType}
        data-state={part.state}
        data-output={part.output ?? ""}
      />
    ) : null,
}))
vi.mock("./swarm-board-drawer", () => ({
  SwarmBoardDrawer: ({
    open,
    sessionId,
    liveHint,
  }: {
    open: boolean
    sessionId: string
    liveHint?: boolean
  }) =>
    open ? (
      <div
        data-testid="swarm-board-viewer"
        data-session-id={sessionId}
        data-live={String(Boolean(liveHint))}
      />
    ) : null,
}))
vi.mock("./teamwork-board-drawer", () => ({
  TeamworkBoardDrawer: ({
    open,
    sessionId,
    liveHint,
  }: {
    open: boolean
    sessionId: string
    liveHint?: boolean
  }) =>
    open ? (
      <div
        data-testid="teamwork-board-viewer"
        data-session-id={sessionId}
        data-live={String(Boolean(liveHint))}
      />
    ) : null,
}))

// The file viewer reads the workspace file-tab store. Stub the BODY but keep a
// real `Drawer` around it: a plain `<div>` sentinel would still "open", so a
// stacking assertion against it would pass even if the panel were rendered as a
// sibling of the transcript's drawer instead of inside it — the exact
// regression the host placement exists to prevent.
vi.mock("@/components/files/file-viewer-drawer", () => ({
  FileViewerDrawer: ({
    open,
    request,
  }: {
    open: boolean
    request: { path: string; line: number | null }
  }) => (
    <Drawer open={open} swipeDirection="right">
      <DrawerContent>
        <DrawerTitle>
          <span data-testid="file-viewer" data-path={request.path}>
            {request.path}
            {request.line ? `:${request.line}` : ""}
          </span>
        </DrawerTitle>
      </DrawerContent>
    </Drawer>
  ),
}))

// The delegation branch re-derives its model from the raw source; drive that
// resolution directly rather than booting the connection/binding stores.
vi.mock("@/hooks/use-delegation-card-model", () => ({
  useDelegationCardModel: (source: { parentToolUseId: string }) => ({
    agentType: "codex",
    identity: {
      agentType: "codex",
      assistantId: 3,
      assistantName: "Reviewer",
    },
    task: "do the thing",
    taskId: null,
    status: "running",
    errorCode: undefined,
    // Derived from the source, so the assertion below proves the viewer is
    // still resolving from it after the opener is gone.
    childConversationId: Number(source.parentToolUseId.replace("tool-", "")),
    childConnectionId: "child-1",
    hasModel: true,
  }),
}))

/** A stand-in for a delegation card: opens the viewer, then can be unmounted
 *  the way virtua unmounts a row that scrolled out of the buffer. */
function OpenerCard({ toolUseId }: { toolUseId: string }) {
  const host = useSessionViewerHost()
  return (
    <button
      type="button"
      onClick={() =>
        host?.open({
          kind: "delegation",
          source: { parentToolUseId: toolUseId },
        })
      }
    >
      open {toolUseId}
    </button>
  )
}

/** A stand-in for a file badge in a tool card. */
function FileOpener() {
  const host = useSessionViewerHost()
  return (
    <button
      type="button"
      onClick={() =>
        host?.open({ kind: "file", path: "/repo/docs/plan.md", line: 12 })
      }
    >
      open file
    </button>
  )
}

function Harness({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(true)
  return (
    <SessionViewerHost>
      <button type="button" onClick={() => setMounted(false)}>
        scroll away
      </button>
      {mounted ? children : null}
    </SessionViewerHost>
  )
}

describe("SessionViewerHost", () => {
  it("keeps the viewer open after the card that opened it unmounts", () => {
    render(
      <Harness>
        <OpenerCard toolUseId="tool-42" />
      </Harness>
    )

    act(() => {
      screen.getByText("open tool-42").click()
    })
    expect(screen.getByTestId("delegation-viewer")).toHaveAttribute(
      "data-conversation-id",
      "42"
    )
    // The drawer is titled with who ran the task, re-resolved here.
    expect(screen.getByTestId("delegation-viewer")).toHaveAttribute(
      "data-assistant-name",
      "Reviewer"
    )

    // Virtualization, simulated: the row goes away.
    act(() => {
      screen.getByText("scroll away").click()
    })

    expect(screen.queryByText("open tool-42")).not.toBeInTheDocument()
    // Still open, and still resolving from the source it was handed.
    expect(screen.getByTestId("delegation-viewer")).toHaveAttribute(
      "data-conversation-id",
      "42"
    )
  })

  it("hosts the standalone agent-session viewer too", () => {
    function GrokOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "agentSession",
              sessionId: "sess-7",
              agentType: "grok",
              instance: "grok@work",
              live: true,
            })
          }
        >
          open grok
        </button>
      )
    }

    render(
      <Harness>
        <GrokOpener />
      </Harness>
    )
    act(() => {
      screen.getByText("open grok").click()
    })
    act(() => {
      screen.getByText("scroll away").click()
    })

    const viewer = screen.getByTestId("agent-session-viewer")
    expect(viewer).toHaveAttribute("data-session-id", "sess-7")
    expect(viewer).toHaveAttribute("data-instance", "grok@work")
    expect(viewer).toHaveAttribute("data-live", "true")
  })

  it.each([42, -408])(
    "stops the docked child's polling on its account's update under runtime %i",
    async (runtimeId) => {
      const { publishTranscriptInsights, retractTranscriptInsights } =
        await import("@/stores/transcript-insights-store")
      function Dock() {
        return (
          useSessionViewerHost()?.renderInPanel?.(
            {
              kind: "agentSession",
              agentType: "codex",
              instance: "codex@work",
              sessionId: "child-42",
              live: true,
            },
            42
          ) ?? null
        )
      }
      const publish = (instance: "codex@personal" | "codex@work") =>
        act(() => {
          publishTranscriptInsights(runtimeId, "owner-99", {
            nav: {
              count: 1,
              entries: [],
              earlier: null,
              revealingTurnId: null,
              currentTurnId: null,
              running: null,
            },
            plan: { entries: [], streaming: false },
            subAgents: [
              {
                kind: "agentSession",
                agentType: "codex",
                sessionId: "child-42",
                key: "child",
                parentToolUseId: "parent",
                instance,
                subagentType: null,
                description: null,
                prompt: null,
                status: "completed",
                live: false,
              },
            ],
            actions: { selectNavEntry: vi.fn(), retryEarlierNav: vi.fn() },
          })
        })
      try {
        render(
          <SessionViewerHost conversationId={runtimeId}>
            <Dock />
          </SessionViewerHost>
        )
        const viewer = screen.getByTestId("agent-session-viewer")
        publish("codex@personal")
        expect(viewer).toHaveAttribute("data-live", "true")
        publish("codex@work")
        expect(viewer).toHaveAttribute("data-live", "false")
      } finally {
        act(() => retractTranscriptInsights(runtimeId, "owner-99"))
      }
    }
  )

  it("remounts the dock for a different account with the same native session id", () => {
    function Dock({ instance }: { instance: string }) {
      return (
        useSessionViewerHost()?.renderInPanel?.(
          {
            kind: "agentSession",
            agentType: "codex",
            instance,
            sessionId: "same-id",
            live: false,
          },
          99
        ) ?? null
      )
    }
    const view = (instance: string) => (
      <SessionViewerHost conversationId={99}>
        <Dock instance={instance} />
      </SessionViewerHost>
    )
    const { rerender } = render(view("codex@work"))
    const first = screen.getByTestId("agent-session-viewer")
    rerender(view("codex@personal"))
    expect(first).not.toBeInTheDocument()
    expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
      "data-instance",
      "codex@personal"
    )
  })

  it("renders nothing until something asks for a viewer", () => {
    render(
      <Harness>
        <OpenerCard toolUseId="tool-1" />
      </Harness>
    )
    expect(screen.queryByTestId("delegation-viewer")).not.toBeInTheDocument()
    expect(screen.queryByTestId("agent-session-viewer")).not.toBeInTheDocument()
    expect(screen.queryByTestId("file-viewer")).not.toBeInTheDocument()
  })

  it("hosts the file viewer, so it STACKS on the drawer the transcript is in", async () => {
    // The situation this branch exists for: a transcript being read inside a
    // side panel (the task board's session viewer, a canvas card's drawer),
    // where the workspace file column is off screen entirely.
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent>
          <DrawerTitle>Task session</DrawerTitle>
          <Harness>
            <FileOpener />
          </Harness>
        </DrawerContent>
      </Drawer>
    )

    act(() => {
      screen.getByText("open file").click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(screen.getByTestId("file-viewer")).toHaveAttribute(
      "data-path",
      "/repo/docs/plan.md"
    )
    expect(screen.getByTestId("file-viewer")).toHaveTextContent(
      "/repo/docs/plan.md:12"
    )

    // Descendant, not sibling: Base UI only stacks through
    // `DialogRootContext`, and the marker on the transcript's own popup is the
    // only proof the panel landed inside its React tree.
    const popups = Array.from(
      document.querySelectorAll("[data-slot=drawer-popup]")
    )
    const parent = popups.find((p) => p.textContent?.includes("Task session"))
    expect(parent).toHaveAttribute("data-nested-drawer-open")
  })

  it("replaces an open session viewer rather than opening a second panel", () => {
    // One slot, not one per kind — two same-width panels at the same level
    // would flatly cover one another.
    render(
      <Harness>
        <OpenerCard toolUseId="tool-9" />
        <FileOpener />
      </Harness>
    )

    act(() => {
      screen.getByText("open tool-9").click()
    })
    expect(screen.getByTestId("delegation-viewer")).toBeInTheDocument()

    act(() => {
      screen.getByText("open file").click()
    })
    expect(screen.queryByTestId("delegation-viewer")).not.toBeInTheDocument()
    expect(screen.getByTestId("file-viewer")).toBeInTheDocument()
  })

  it("reports no host outside a provider, so cards keep their own drawer", () => {
    function Probe() {
      const host = useSessionViewerHost()
      return <span data-testid="probe">{host === null ? "none" : "host"}</span>
    }
    render(<Probe />)
    expect(screen.getByTestId("probe")).toHaveTextContent("none")
  })

  it("hosts childConversation and inlineAgent viewers too", () => {
    const child = {
      id: 160,
      agent_type: "antigravity",
      assistant_id: null,
      assistant_name: "Workflow Translator",
      bot_uid: null,
    } as unknown as DbConversationSummary
    const part: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "claude-inline-1",
      toolName: "agent",
      input: "{}",
      state: "output-available",
      output: "done",
    }
    function Openers() {
      const host = useSessionViewerHost()
      return (
        <>
          <button
            type="button"
            onClick={() =>
              host?.open({ kind: "childConversation", conversation: child })
            }
          >
            open db child
          </button>
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "inlineAgent",
                part,
                agentType: "claude_code",
              })
            }
          >
            open inline
          </button>
        </>
      )
    }
    render(
      <Harness>
        <Openers />
      </Harness>
    )
    act(() => {
      screen.getByText("open db child").click()
    })
    expect(screen.getByTestId("delegation-viewer")).toHaveAttribute(
      "data-conversation-id",
      "160"
    )
    act(() => {
      screen.getByText("open inline").click()
    })
    expect(screen.queryByTestId("delegation-viewer")).not.toBeInTheDocument()
    const inline = screen.getByTestId("inline-agent-viewer")
    expect(inline).toHaveAttribute("data-call-id", "claude-inline-1")
    expect(inline).toHaveAttribute("data-agent-type", "claude_code")
  })

  it.each([false, true])(
    "streams live inline updates for a saved draft with docked=%s",
    async (docked) => {
      const { publishTranscriptInsights, retractTranscriptInsights } =
        await import("@/stores/transcript-insights-store")
      const initialPart: AdaptedToolCallPart = {
        type: "tool-call",
        toolCallId: "claude-live-1",
        toolName: "agent",
        input: '{"description":"Audit auth"}',
        state: "input-available",
      }
      const updatedPart: AdaptedToolCallPart = {
        ...initialPart,
        state: "output-available",
        output: "All auth checks verified",
      }

      function LiveInlineOpener() {
        const host = useSessionViewerHost()
        if (docked) {
          return (
            host?.renderInPanel?.(
              {
                kind: "inlineAgent",
                part: initialPart,
                agentType: "claude_code",
              },
              42
            ) ?? null
          )
        }
        return (
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "inlineAgent",
                part: initialPart,
                agentType: "claude_code",
              })
            }
          >
            open live inline
          </button>
        )
      }

      try {
        render(
          <SessionViewerHost conversationId={-408}>
            <LiveInlineOpener />
          </SessionViewerHost>
        )

        if (!docked)
          act(() => {
            screen.getByText("open live inline").click()
          })
        expect(screen.getByTestId("inline-agent-viewer")).toHaveAttribute(
          "data-state",
          "input-available"
        )

        act(() => {
          publishTranscriptInsights(-408, "owner-99", {
            nav: {
              count: 1,
              entries: [],
              earlier: null,
              revealingTurnId: null,
              currentTurnId: null,
              running: null,
            },
            plan: { entries: [], streaming: false },
            subAgents: [
              {
                kind: "inlineAgent",
                key: "claude-live-1:inline",
                parentToolUseId: "claude-live-1",
                agentType: "claude_code",
                subagentType: "Explore",
                description: "Audit auth",
                prompt: null,
                status: "completed",
                part: updatedPart,
              },
            ],
            actions: {
              selectNavEntry: vi.fn(),
              retryEarlierNav: vi.fn(),
            },
          })
        })

        const inline = screen.getByTestId("inline-agent-viewer")
        expect(inline).toHaveAttribute("data-state", "output-available")
        expect(inline).toHaveAttribute(
          "data-output",
          "All auth checks verified"
        )
      } finally {
        act(() => retractTranscriptInsights(-408, "owner-99"))
      }
    }
  )

  it("keeps the swarmBoard viewer open when the opener unmounts", () => {
    function SwarmOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "swarmBoard",
              sessionId: "sw-sess-1",
              liveHint: true,
            })
          }
        >
          open swarm
        </button>
      )
    }

    function Harness({ show }: { show: boolean }) {
      return (
        <SessionViewerHost>{show ? <SwarmOpener /> : null}</SessionViewerHost>
      )
    }

    const { rerender } = render(<Harness show />)
    act(() => {
      screen.getByText("open swarm").click()
    })
    expect(screen.getByTestId("swarm-board-viewer")).toHaveAttribute(
      "data-session-id",
      "sw-sess-1"
    )
    expect(screen.getByTestId("swarm-board-viewer")).toHaveAttribute(
      "data-live",
      "true"
    )

    rerender(<Harness show={false} />)
    expect(screen.getByTestId("swarm-board-viewer")).toHaveAttribute(
      "data-session-id",
      "sw-sess-1"
    )
  })

  it("updates swarmBoard liveHint from transcript insights when the round ends", async () => {
    const { publishTranscriptInsights, retractTranscriptInsights } =
      await import("@/stores/transcript-insights-store")

    function LiveSwarmOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "swarmBoard",
              sessionId: "sw-live-1",
              liveHint: true,
            })
          }
        >
          open live swarm
        </button>
      )
    }

    try {
      act(() => {
        publishTranscriptInsights(101, "owner-101", {
          nav: {
            count: 1,
            entries: [],
            earlier: null,
            revealingTurnId: null,
            currentTurnId: null,
            running: { turnId: "t1" },
          },
          plan: { entries: [], streaming: true },
          actions: {
            selectNavEntry: vi.fn(),
            retryEarlierNav: vi.fn(),
          },
        })
      })

      render(
        <SessionViewerHost conversationId={101}>
          <LiveSwarmOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open live swarm").click()
      })
      expect(screen.getByTestId("swarm-board-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )

      act(() => {
        publishTranscriptInsights(101, "owner-101", {
          nav: {
            count: 1,
            entries: [],
            earlier: null,
            revealingTurnId: null,
            currentTurnId: null,
            running: null,
          },
          plan: { entries: [], streaming: false },
          actions: {
            selectNavEntry: vi.fn(),
            retryEarlierNav: vi.fn(),
          },
        })
      })
      expect(screen.getByTestId("swarm-board-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
    } finally {
      act(() => retractTranscriptInsights(101, "owner-101"))
    }
  })

  it("updates directly opened swarm agentSession live flag when board status changes", () => {
    const WORKER_ID = "worker-conv-1"
    const SWARM_SESSION = "swarm-parent-1"

    function DirectSwarmMemberOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "agentSession",
              sessionId: WORKER_ID,
              agentType: "antigravity",
              subagentType: "reviewer",
              swarmSessionId: SWARM_SESSION,
              live: true,
            })
          }
        >
          open member session
        </button>
      )
    }

    try {
      mockUseSwarmBoard.mockReturnValue({
        board: {
          swarm_id: "sw-1",
          title: "Swarm",
          created_at: null,
          backend: "file",
          members: [
            {
              name: "reviewer",
              conversation_id: WORKER_ID,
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
          plan: null,
          posts: [],
          total_posts: 0,
        },
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })

      const { rerender } = render(
        <SessionViewerHost>
          <DirectSwarmMemberOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open member session").click()
      })
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )

      mockUseSwarmBoard.mockReturnValue({
        board: {
          swarm_id: "sw-1",
          title: "Swarm",
          created_at: null,
          backend: "file",
          members: [
            {
              name: "reviewer",
              conversation_id: WORKER_ID,
              role: "worker",
              added_by: "coordinator",
              status: "killed",
              phase: "KILLED",
              desired_state: "KILLED",
              wake_mode: null,
              model: "gemini-4-neon",
              workspace_mode: "share",
              killed: true,
              last_read_seq: 1,
              wait_since: null,
            },
          ],
          plan: null,
          posts: [],
          total_posts: 0,
        },
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })

      rerender(
        <SessionViewerHost>
          <DirectSwarmMemberOpener />
        </SessionViewerHost>
      )
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
    } finally {
      mockUseSwarmBoard.mockReset()
      mockUseSwarmBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })
    }
  })

  it("opens TeamworkBoardDrawer and updates teamwork member live flag when member finishes", () => {
    const PARENT_ID = "10000001-0000-4000-8000-000000000001"
    const PEER_ID = "10000005-0000-4000-8000-000000000005"

    function TeamworkOpener() {
      const host = useSessionViewerHost()
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "teamworkBoard",
                sessionId: PARENT_ID,
                liveHint: true,
              })
            }
          >
            open teamwork board
          </button>
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "agentSession",
                sessionId: PEER_ID,
                agentType: "antigravity",
                teamworkSessionId: PARENT_ID,
                live: true,
              })
            }
          >
            open teamwork member
          </button>
        </div>
      )
    }

    try {
      mockUseTeamworkBoard.mockReturnValue({
        board: {
          runs: [
            {
              sentinel_id: "10000002-0000-4000-8000-000000000002",
              title: "Teamwork",
              mission: null,
              phase: "running",
              route: null,
              verdict: null,
              created_at: null,
              updated_at: null,
              delivered_files: [],
              members: [
                {
                  conversation_id: PEER_ID,
                  parent_conversation_id: null,
                  tier: "peer",
                  agent_name: "teamwork_spec_miner",
                  role: "Spec Miner",
                  status: "working",
                  status_detail: null,
                  milestone: null,
                  owned_files: null,
                  step_count: 10,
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

      const { rerender } = render(
        <SessionViewerHost>
          <TeamworkOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open teamwork board").click()
      })
      expect(screen.getByTestId("teamwork-board-viewer")).toHaveAttribute(
        "data-session-id",
        PARENT_ID
      )

      act(() => {
        screen.getByText("open teamwork member").click()
      })
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )

      mockUseTeamworkBoard.mockReturnValue({
        board: {
          runs: [
            {
              sentinel_id: "10000002-0000-4000-8000-000000000002",
              title: "Teamwork",
              mission: null,
              phase: "completed",
              route: null,
              verdict: "PASS",
              created_at: null,
              updated_at: null,
              delivered_files: [],
              members: [
                {
                  conversation_id: PEER_ID,
                  parent_conversation_id: null,
                  tier: "peer",
                  agent_name: "teamwork_spec_miner",
                  role: "Spec Miner",
                  status: "completed",
                  status_detail: "PASS",
                  milestone: null,
                  owned_files: null,
                  step_count: 125,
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

      rerender(
        <SessionViewerHost>
          <TeamworkOpener />
        </SessionViewerHost>
      )
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
    } finally {
      mockUseTeamworkBoard.mockReset()
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })
    }
  })

  it("preserves live transcript updates and keeps polling while fallback teamwork board is not yet on disk", () => {
    const PARENT_ID = "10000001-0000-4000-8000-000000000001"
    const SENTINEL_ID = "10000002-0000-4000-8000-000000000002"

    function FallbackSentinelOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "agentSession",
              sessionId: SENTINEL_ID,
              agentType: "antigravity",
              teamworkSessionId: PARENT_ID,
              live: true,
            })
          }
        >
          open fallback sentinel
        </button>
      )
    }

    try {
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })

      render(
        <SessionViewerHost>
          <FallbackSentinelOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open fallback sentinel").click()
      })

      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )
      expect(mockUseTeamworkBoard).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: PARENT_ID,
          active: true,
          memberConversationId: SENTINEL_ID,
        })
      )
    } finally {
      mockUseTeamworkBoard.mockReset()
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })
    }
  })

  it("keeps live=false for completed conversation:// links and stops polling once an active target settles", () => {
    const COMPLETED_ID = "88888888-8888-4888-8888-888888888888"
    const SENTINEL_ID = "10000002-0000-4000-8000-000000000002"

    function ConversationLinkOpener() {
      const host = useSessionViewerHost()
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "agentSession",
                sessionId: COMPLETED_ID,
                agentType: "antigravity",
                resolveLiveFromTarget: true,
                live: false,
              })
            }
          >
            open completed link
          </button>
          <button
            type="button"
            onClick={() =>
              host?.open({
                kind: "agentSession",
                sessionId: SENTINEL_ID,
                agentType: "antigravity",
                resolveLiveFromTarget: true,
                live: false,
              })
            }
          >
            open active sentinel link
          </button>
        </div>
      )
    }

    try {
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })

      const { rerender } = render(
        <SessionViewerHost>
          <ConversationLinkOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open completed link").click()
      })
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
      expect(mockUseTeamworkBoard).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: COMPLETED_ID,
          active: true,
          memberConversationId: COMPLETED_ID,
          awaitUnmatchedMember: false,
        })
      )

      mockUseTeamworkBoard.mockReturnValue({
        board: {
          runs: [
            {
              sentinel_id: SENTINEL_ID,
              title: "Running Teamwork",
              mission: null,
              phase: "running",
              route: null,
              verdict: null,
              created_at: null,
              updated_at: null,
              delivered_files: [],
              members: [
                {
                  conversation_id: SENTINEL_ID,
                  parent_conversation_id: null,
                  tier: "sentinel",
                  agent_name: "teamwork",
                  role: "Sentinel",
                  status: "waiting",
                  status_detail: null,
                  milestone: null,
                  owned_files: null,
                  step_count: 12,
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

      act(() => {
        screen.getByText("open active sentinel link").click()
      })
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )

      mockUseTeamworkBoard.mockReturnValue({
        board: {
          runs: [
            {
              sentinel_id: SENTINEL_ID,
              title: "Completed Teamwork",
              mission: null,
              phase: "completed",
              route: null,
              verdict: "PASS",
              created_at: null,
              updated_at: null,
              delivered_files: [],
              members: [
                {
                  conversation_id: SENTINEL_ID,
                  parent_conversation_id: null,
                  tier: "sentinel",
                  agent_name: "teamwork",
                  role: "Sentinel",
                  status: "completed",
                  status_detail: null,
                  milestone: null,
                  owned_files: null,
                  step_count: 50,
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

      rerender(
        <SessionViewerHost>
          <ConversationLinkOpener />
        </SessionViewerHost>
      )
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
    } finally {
      mockUseTeamworkBoard.mockReset()
      mockUseTeamworkBoard.mockReturnValue({
        board: null,
        loading: false,
        refreshing: false,
        error: null,
        refresh: vi.fn(async () => {}),
      })
    }
  })

  it("ignores stale detail.in_flight_user_turn_id when the transcript reports completion for a conversation:// target", () => {
    const TARGET_EXT_ID = "77777777-7777-4777-8777-777777777777"
    const TARGET_CONV_ID = 4242

    function RuntimeTargetOpener() {
      const host = useSessionViewerHost()
      return (
        <button
          type="button"
          onClick={() =>
            host?.open({
              kind: "agentSession",
              sessionId: TARGET_EXT_ID,
              agentType: "antigravity",
              resolveLiveFromTarget: true,
              live: false,
            })
          }
        >
          open runtime target
        </button>
      )
    }

    try {
      useConversationRuntimeStore.getState().actions.reset()
      useConversationRuntimeStore
        .getState()
        .actions.setExternalId(TARGET_CONV_ID, TARGET_EXT_ID)
      const snapshot = (ended: boolean) =>
        transcriptFromSnapshot(
          {
            seq: ended ? 2 : 1,
            turns: [
              {
                turn_id: "t1",
                attempt: 1,
                stop_reason: ended ? "end_turn" : undefined,
              },
            ],
            items: [],
            session: {},
          },
          "conn-target"
        )
      useConversationRuntimeStore
        .getState()
        .actions.setTranscript(TARGET_CONV_ID, snapshot(false))
      // Simulate a mid-turn persisted detail snapshot carrying in_flight_user_turn_id.
      const prevSession = useConversationRuntimeStore
        .getState()
        .byConversationId.get(TARGET_CONV_ID)!
      const nextMap = new Map(
        useConversationRuntimeStore.getState().byConversationId
      )
      nextMap.set(TARGET_CONV_ID, {
        ...prevSession,
        detail: {
          summary: {
            id: TARGET_CONV_ID,
            folder_id: 1,
            title: "Mid-turn target",
            title_locked: false,
            agent_type: "antigravity",
            external_id: TARGET_EXT_ID,
            status: "in_progress",
            kind: "regular",
            git_branch: null,
            assistant_id: undefined,
            assistant_name: undefined,
            bot_uid: undefined,
            model: null,
            parent_id: null,
            message_count: 1,
            child_count: 0,
            pinned_at: null,
            created_at: "2026-12-19T20:00:00Z",
            updated_at: "2026-12-19T20:00:00Z",
          },
          turns: [
            {
              id: "u1",
              role: "user",
              blocks: [{ type: "text", text: "Hello" }],
              timestamp: "2026-12-19T20:00:00Z",
            },
          ],
          session_stats: null,
          in_flight_user_turn_id: "u1",
        },
      })
      useConversationRuntimeStore.setState({ byConversationId: nextMap })

      render(
        <SessionViewerHost>
          <RuntimeTargetOpener />
        </SessionViewerHost>
      )

      act(() => {
        screen.getByText("open runtime target").click()
      })
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "true"
      )

      // The settled transcript supersedes the old detail
      // (including its stale in_flight_user_turn_id: "u1").
      act(() => {
        useConversationRuntimeStore
          .getState()
          .actions.setTranscript(TARGET_CONV_ID, snapshot(true))
      })

      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(TARGET_CONV_ID)?.detail?.in_flight_user_turn_id
      ).toBe("u1")
      expect(screen.getByTestId("agent-session-viewer")).toHaveAttribute(
        "data-live",
        "false"
      )
    } finally {
      act(() => {
        useConversationRuntimeStore.getState().actions.reset()
      })
    }
  })
})
