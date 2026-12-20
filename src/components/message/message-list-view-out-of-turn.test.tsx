/**
 * Clicking the "load background activity" pill retires pre-click completed
 * `localTurns` once the fresh transcript lands (preventing duplicate/out-of-
 * order rounds across client and parser IDs) while keeping a newer in-flight
 * turn streaming at the bottom.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import type { ThreadRenderItem } from "./message-list-view"

const { stableT, rendered } = vi.hoisted(() => ({
  stableT: (key: string) => key,
  rendered: {
    rows: [] as { key: string; item: ThreadRenderItem }[],
  },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => stableT,
  useLocale: () => "en",
}))
vi.mock("@/stores/personal-agent-roster-store", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/stores/personal-agent-roster-store")
  >()),
  useRoster: () => null,
}))
vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
  getFolderConversationOutline: vi.fn(() => new Promise(() => {})),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
}))
vi.mock("@/components/message/virtualized-message-thread", () => ({
  VirtualizedMessageThread: ({
    items,
    getItemKey,
  }: {
    items: ThreadRenderItem[]
    getItemKey: (item: ThreadRenderItem, index: number) => string
  }) => {
    rendered.rows = items.map((item, index) => ({
      key: getItemKey(item, index),
      item,
    }))
    return null
  },
}))
vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageThreadScrollButton: () => null,
}))
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollToBottom: () => {} }),
}))
vi.mock("@/components/chat/agent-plan-overlay", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/chat/agent-plan-overlay")
  >()),
  AgentPlanOverlay: () => null,
}))
vi.mock("@/components/chat/sub-agent-overlay", () => ({
  SubAgentOverlay: () => null,
}))
vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/message/selection-action-bubble", () => ({
  SelectionActionBubble: () => null,
}))
vi.mock("@/components/message/use-transcript-known-invocations", () => ({
  useTranscriptKnownInvocations: () => null,
}))
vi.mock("@/hooks/use-model-labels", () => ({
  useModelLabels: () => (id: string | null | undefined) => id ?? null,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useChatAnimationsEnabled: () => false,
}))
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))

import { getFolderConversation } from "@/lib/api"
import { MessageListView } from "./message-list-view"

const mockGet = vi.mocked(getFolderConversation)

const CID = 41
const at = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

function makeTurn(
  id: string,
  role: MessageTurn["role"],
  text: string,
  offsetSec: number
): MessageTurn {
  return {
    id,
    role,
    blocks: [{ type: "text", text }],
    timestamp: at(offsetSec),
  }
}

function makeDetail(
  turns: MessageTurn[],
  overrides: Partial<DbConversationDetail> = {}
): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "antigravity",
      title: "Resume Swarm Project",
      title_locked: false,
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "ext-41",
      message_count: turns.length,
      child_count: 0,
      created_at: at(0),
      updated_at: at(turns.length),
      pinned_at: null,
    },
    turns,
    session_stats: null,
    turns_offset: 0,
    turns_total: turns.length,
    ...overrides,
  }
}

function seed(overrides: Partial<ConversationRuntimeSession> = {}): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: "ext-41",
    dbConversationId: CID,
    detail: null,
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    liveMessage: null,
    syncState: "idle",
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    historyAssistantBaseline: null,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
    ...overrides,
  }
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, session]]),
  })
}

function session(): ConversationRuntimeSession | undefined {
  return useConversationRuntimeStore.getState().byConversationId.get(CID)
}

function renderedTurnIds(): string[] {
  return rendered.rows.flatMap((row) =>
    row.item.kind === "turn" ? row.item.sourceTurns.map((t) => t.id) : []
  )
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  resetConversationRuntimeStore()
  rendered.rows = []
  mockGet.mockReset()
})

afterEach(() => {
  cleanup()
  resetConversationRuntimeStore()
})

describe("MessageListView: load background activity pill", () => {
  it("retires pre-click localTurns and renders disk turns once in chronological order", async () => {
    const initialHistory = [
      makeTurn("agy-0-user", "user", "first prompt", 0),
      makeTurn("agy-0", "assistant", "first reply", 1),
    ]
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-41-1", "assistant", "second reply", 3),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "second prompt", 2),
      makeTurn("agy-1", "assistant", "second reply", 3),
      makeTurn("agy-bg-1", "assistant", "background swarm result", 4),
    ]

    seed({
      detail: makeDetail(initialHistory),
      localTurns: promotedRound,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    let resolveFetch: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementation(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFetch = resolve
        })
    )

    render(
      <MessageListView
        conversationId={CID}
        imageRoot={null}
        agentType="antigravity"
        availableCommands={[]}
        connStatus="connected"
      />
    )

    const pill = screen.getByRole("button", { name: "loadBackgroundActivity" })
    fireEvent.click(pill)

    await act(async () => {
      resolveFetch(makeDetail(diskTurns))
      await flush()
    })

    expect(
      screen.queryByRole("button", { name: "loadBackgroundActivity" })
    ).toBeNull()
    expect(session()?.localTurns).toEqual([])
    expect(renderedTurnIds()).toEqual([
      "agy-0-user",
      "agy-0",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
    ])
  })

  it("keeps a newer streaming turn at the bottom while retiring earlier localTurns", async () => {
    const initialHistory = [
      makeTurn("agy-0-user", "user", "first prompt", 0),
      makeTurn("agy-0", "assistant", "first reply", 1),
    ]
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-41-1", "assistant", "second reply", 3),
    ]
    const activePrompt = makeTurn("opt-2", "user", "third prompt", 5)
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "second prompt", 2),
      makeTurn("agy-1", "assistant", "second reply", 3),
      makeTurn("agy-bg-1", "assistant", "background swarm result", 4),
    ]

    seed({
      detail: makeDetail(initialHistory),
      localTurns: promotedRound,
      optimisticTurns: [activePrompt],
      liveMessage: {
        id: "live-41-2",
        role: "assistant",
        content: [{ type: "text", text: "streaming reply" }],
        startedAt: Date.parse(at(6)),
      },
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    let resolveFetch: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementation(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFetch = resolve
        })
    )

    render(
      <MessageListView
        conversationId={CID}
        imageRoot={null}
        agentType="antigravity"
        availableCommands={[]}
        connStatus="prompting"
      />
    )

    const pill = screen.getByRole("button", { name: "loadBackgroundActivity" })
    fireEvent.click(pill)

    await act(async () => {
      resolveFetch(makeDetail(diskTurns))
      await flush()
    })

    expect(
      screen.queryByRole("button", { name: "loadBackgroundActivity" })
    ).toBeNull()
    expect(session()?.localTurns).toEqual([])
    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["opt-2"])
    expect(session()?.liveMessage?.id).toBe("live-41-2")
    expect(renderedTurnIds()).toEqual([
      "agy-0-user",
      "agy-0",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "opt-2",
      "live-41-live-41-2",
    ])
    const lastRow = rendered.rows[rendered.rows.length - 1]
    expect(lastRow?.item.kind).toBe("turn")
    if (lastRow?.item.kind === "turn") {
      expect(lastRow.item.phase).toBe("streaming")
      expect(lastRow.item.sourceTurns.map((t) => t.id)).toEqual([
        "live-41-live-41-2",
      ])
    }
  })
})
