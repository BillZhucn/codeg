import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { AntigravitySwarmBoard } from "@/lib/types"
import { SwarmBoardDrawer } from "./swarm-board-drawer"

const { mockUseSwarmBoard, mockRefresh } = vi.hoisted(() => ({
  mockRefresh: vi.fn(async () => {}),
  mockUseSwarmBoard: vi.fn(),
}))

vi.mock("@/hooks/use-antigravity-swarm-board", () => ({
  useAntigravitySwarmBoard: (opts: unknown) => mockUseSwarmBoard(opts),
}))

vi.mock("./subagent-session-dialog", () => ({
  SubagentSessionDialog: ({
    open,
    sessionId,
    subagentType,
    live,
  }: {
    open: boolean
    sessionId: string
    subagentType?: string | null
    live?: boolean
  }) =>
    open ? (
      <div
        data-testid="stacked-subagent-dialog"
        data-session-id={sessionId}
        data-subagent-type={subagentType ?? ""}
        data-live={String(Boolean(live))}
      />
    ) : null,
}))

const SESSION_ID = "f0ce739e-0ea2-4490-954c-d9787729a57e"
const WORKER_A_ID = "22222222-2222-2222-2222-222222222222"

const SAMPLE_BOARD: AntigravitySwarmBoard = {
  swarm_id: "sw-1",
  title: "PR Audit Swarm",
  created_at: "2026-12-13T00:00:00Z",
  backend: "file",
  members: [
    {
      name: "coordinator",
      conversation_id: SESSION_ID,
      role: "coordinator",
      added_by: null,
      status: "waiting",
      phase: "RUNNING",
      desired_state: "RUNNING",
      wake_mode: "mentions",
      model: "claude-opus-5-5",
      workspace_mode: "inherit",
      killed: false,
      last_read_seq: 3,
      wait_since: null,
    },
    {
      name: "worker-a",
      conversation_id: WORKER_A_ID,
      role: "worker",
      added_by: "coordinator",
      status: "working",
      phase: "RUNNING",
      desired_state: "RUNNING",
      wake_mode: "working",
      model: "gemini-4-neon",
      workspace_mode: "share",
      killed: false,
      last_read_seq: 2,
      wait_since: null,
    },
    {
      name: "worker-b",
      conversation_id: "33333333-3333-3333-3333-333333333333",
      role: "worker",
      added_by: "coordinator",
      status: "killed",
      phase: "KILLED",
      desired_state: "KILLED",
      wake_mode: null,
      model: "gemini-4-hydrogen",
      workspace_mode: "inherit",
      killed: true,
      last_read_seq: 1,
      wait_since: null,
    },
  ],
  plan: {
    goal_title: "Audit swarm UX",
    goal_line: "Verify panel and board",
    tasks: {
      "worker-a": "Check frontend drawer",
      "worker-b": "Check parser safety",
    },
    threads: [
      {
        id: "t1",
        title: "Frontend",
        goal: "Ship SwarmBoardDrawer",
        tasks: ["Build overview tab", "Build board tab"],
      },
    ],
  },
  posts: [
    {
      seq: 1,
      agent: "coordinator",
      text: "Briefing @worker-a to inspect drawer state",
      time: "2026-12-13T00:01:00Z",
      kind: "brief",
    },
    {
      seq: 2,
      agent: "worker-b",
      text: "Parser checks completed without issues",
      time: "2026-12-13T00:02:00Z",
      kind: null,
    },
    {
      seq: 3,
      agent: "worker-a",
      text: "Overview and filter chips verified",
      time: "2026-12-13T00:03:00Z",
      kind: null,
    },
  ],
  total_posts: 5,
}

beforeEach(() => {
  mockRefresh.mockClear()
  mockUseSwarmBoard.mockReset()
  mockUseSwarmBoard.mockReturnValue({
    board: SAMPLE_BOARD,
    loading: false,
    refreshing: false,
    error: null,
    refresh: mockRefresh,
  })
})

afterEach(() => {
  cleanup()
})

describe("SwarmBoardDrawer", () => {
  it("renders overview details, keeps coordinator non-clickable, and stacks member transcript on click", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SwarmBoardDrawer
          sessionId={SESSION_ID}
          liveHint
          open
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )

    expect(
      screen.getByRole("heading", { name: "PR Audit Swarm" })
    ).toBeInTheDocument()
    expect(screen.getByText("Audit swarm UX")).toBeInTheDocument()
    expect(screen.getByText("Verify panel and board")).toBeInTheDocument()
    expect(screen.getByText("Check frontend drawer")).toBeInTheDocument()

    const coordinatorRow = screen.getByTestId("swarm-board-member-coordinator")
    expect(coordinatorRow.tagName).toBe("DIV")

    const workerRow = screen.getByTestId("swarm-board-member-worker-a")
    expect(workerRow.tagName).toBe("BUTTON")
    fireEvent.click(workerRow)

    const stacked = screen.getByTestId("stacked-subagent-dialog")
    expect(stacked).toHaveAttribute("data-session-id", WORKER_A_ID)
    expect(stacked).toHaveAttribute("data-subagent-type", "worker-a")

    fireEvent.click(screen.getByRole("button", { name: "Refresh swarm board" }))
    expect(mockRefresh).toHaveBeenCalledTimes(1)
  })

  it("filters board posts by member/@mention and toggles sort order", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SwarmBoardDrawer sessionId={SESSION_ID} open onOpenChange={vi.fn()} />
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByRole("tab", { name: /Board/ }))
    expect(screen.getByText("Showing latest 3 of 5 posts")).toBeInTheDocument()

    const postsBeforeFilter = screen.getAllByTestId(/^swarm-board-post-/)
    expect(
      postsBeforeFilter.map((el) => el.getAttribute("data-testid"))
    ).toEqual([
      "swarm-board-post-3",
      "swarm-board-post-2",
      "swarm-board-post-1",
    ])

    fireEvent.click(screen.getByRole("button", { name: "Newest" }))
    const postsOldestFirst = screen.getAllByTestId(/^swarm-board-post-/)
    expect(
      postsOldestFirst.map((el) => el.getAttribute("data-testid"))
    ).toEqual([
      "swarm-board-post-1",
      "swarm-board-post-2",
      "swarm-board-post-3",
    ])

    fireEvent.click(screen.getByRole("button", { name: "@worker-a" }))
    const filteredPosts = screen.getAllByTestId(/^swarm-board-post-/)
    expect(filteredPosts.map((el) => el.getAttribute("data-testid"))).toEqual([
      "swarm-board-post-1",
      "swarm-board-post-3",
    ])
    expect(within(filteredPosts[0]).getByText("Brief")).toBeInTheDocument()
  })

  it("updates stacked member dialog live flag when current board status changes", () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SwarmBoardDrawer
          sessionId={SESSION_ID}
          liveHint
          open
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByTestId("swarm-board-member-worker-a"))
    expect(screen.getByTestId("stacked-subagent-dialog")).toHaveAttribute(
      "data-live",
      "true"
    )

    const updatedBoard: AntigravitySwarmBoard = {
      ...SAMPLE_BOARD,
      members: SAMPLE_BOARD.members.map((m) =>
        m.name === "worker-a"
          ? { ...m, status: "killed", phase: "KILLED", killed: true }
          : m
      ),
    }
    mockUseSwarmBoard.mockReturnValue({
      board: updatedBoard,
      loading: false,
      refreshing: false,
      error: null,
      refresh: mockRefresh,
    })

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SwarmBoardDrawer
          sessionId={SESSION_ID}
          liveHint={false}
          open
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId("stacked-subagent-dialog")).toHaveAttribute(
      "data-live",
      "false"
    )
  })
})
