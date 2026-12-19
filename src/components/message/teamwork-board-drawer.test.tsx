import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { AntigravityTeamworkBoard } from "@/lib/types"
import { TeamworkBoardDrawer } from "./teamwork-board-drawer"

const { mockUseTeamworkBoard, mockRefresh } = vi.hoisted(() => ({
  mockRefresh: vi.fn(async () => {}),
  mockUseTeamworkBoard: vi.fn(),
}))

vi.mock("@/hooks/use-antigravity-teamwork-board", () => ({
  useAntigravityTeamworkBoard: (opts: unknown) => mockUseTeamworkBoard(opts),
}))

vi.mock("./subagent-session-dialog", () => ({
  SubagentSessionDialog: ({
    open,
    sessionId,
    subagentType,
    description,
    live,
  }: {
    open: boolean
    sessionId: string
    subagentType?: string | null
    description?: string | null
    live?: boolean
  }) =>
    open ? (
      <div
        data-testid="stacked-subagent-dialog"
        data-session-id={sessionId}
        data-subagent-type={subagentType ?? ""}
        data-description={description ?? ""}
        data-live={String(Boolean(live))}
      />
    ) : null,
}))

const ROOT_SESSION = "10000001-0000-4000-8000-000000000001"
const SENTINEL_ID = "10000002-0000-4000-8000-000000000002"
const PEER_ID = "10000005-0000-4000-8000-000000000005"

const SAMPLE_BOARD: AntigravityTeamworkBoard = {
  runs: [
    {
      sentinel_id: SENTINEL_ID,
      title: "Sample App Design Proposal",
      mission: "Analyze reference repositories and draft architecture.",
      phase: "running",
      route: "General (teamwork_orchestrator)",
      verdict: "PASS",
      created_at: "2026-12-19T10:02:43Z",
      updated_at: "2026-12-19T10:25:00Z",
      delivered_files: ["`01-repo-research.md`"],
      members: [
        {
          conversation_id: SENTINEL_ID,
          parent_conversation_id: ROOT_SESSION,
          tier: "sentinel",
          agent_name: "teamwork",
          role: "Sentinel",
          status: "waiting",
          status_detail: null,
          milestone: null,
          owned_files: null,
          step_count: 28,
          last_modified_time: "2026-12-19T10:20:00Z",
        },
        {
          conversation_id: PEER_ID,
          parent_conversation_id: "10000004-0000-4000-8000-000000000004",
          tier: "peer",
          agent_name: "teamwork_spec_miner",
          role: "Spec Miner & Repo Researcher",
          status: "working",
          status_detail: "In Progress",
          milestone: "M1",
          owned_files: "SPEC.md",
          step_count: 125,
          last_modified_time: "2026-12-19T10:25:00Z",
        },
      ],
      documents: [
        {
          key: "briefing",
          title: "Briefing",
          file_name: "BRIEFING.md",
          content: "Sentinel working memory text",
        },
        {
          key: "spec",
          title: "Spec",
          file_name: "SPEC.md",
          content: "Verified empirical findings text",
        },
      ],
    },
  ],
}

beforeEach(() => {
  mockRefresh.mockClear()
  mockUseTeamworkBoard.mockReset()
  mockUseTeamworkBoard.mockReturnValue({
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

describe("TeamworkBoardDrawer", () => {
  it("renders mission, deliverables, member roster, and opens member transcript on click", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TeamworkBoardDrawer
          sessionId={ROOT_SESSION}
          liveHint
          open
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )

    expect(
      screen.getByRole("heading", { name: "Sample App Design Proposal" })
    ).toBeInTheDocument()
    expect(
      screen.getByText("Analyze reference repositories and draft architecture.")
    ).toBeInTheDocument()
    expect(screen.getByText("Spec Miner & Repo Researcher")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(`teamwork-board-member-${PEER_ID}`))
    const dialog = screen.getByTestId("stacked-subagent-dialog")
    expect(dialog).toHaveAttribute("data-session-id", PEER_ID)
    expect(dialog).toHaveAttribute("data-subagent-type", "teamwork_spec_miner")
    expect(dialog).toHaveAttribute("data-live", "true")
  })

  it("switches to Artifacts tab and switches between persisted Teamwork documents", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TeamworkBoardDrawer
          sessionId={ROOT_SESSION}
          open
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByRole("tab", { name: /Artifacts/i }))
    expect(screen.getByText("Sentinel working memory text")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Spec" }))
    expect(
      screen.getByText("Verified empirical findings text")
    ).toBeInTheDocument()
  })
})
