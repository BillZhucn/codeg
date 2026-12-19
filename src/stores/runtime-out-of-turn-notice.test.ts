/**
 * Coverage for the out-of-turn content notice — the pill that offers to
 * re-read the transcript after an agent ran a turn CODEG never started.
 *
 * The flag is armed from the wire (per streamed token, so idempotence is a
 * performance contract as much as a correctness one) and disarmed by the read
 * that covers it. The interesting half is the disarm: only a SUCCESSFUL detail
 * response has actually re-parsed the transcript, so a failed load must leave
 * the pill standing — it is the user's only route back to that content.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
}))

const { getFolderConversation } = await import("@/lib/api")
const mockGet = vi.mocked(getFolderConversation)

const CID = 42

function detail(): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "code_buddy",
      title: null,
      title_locked: false,
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "ext-1",
      message_count: 1,
      child_count: 0,
      created_at: new Date(1_700_000_000_000).toISOString(),
      updated_at: new Date(1_700_000_001_000).toISOString(),
      pinned_at: null,
    },
    turns: [
      {
        id: "turn-0",
        role: "assistant",
        blocks: [{ type: "text", text: "drained" }],
        timestamp: new Date(1_700_000_001_000).toISOString(),
      },
    ],
    session_stats: null,
    transcript_watermark: null,
    in_flight_user_turn_id: null,
    turns_offset: 0,
    turns_total: 1,
    assistant_turns_before_offset: 0,
    prefix_hash: null,
    uncovered_prefix_max_ts: null,
  }
}

function emptySession(conversationId: number): ConversationRuntimeSession {
  return {
    conversationId,
    externalId: "ext-1",
    dbConversationId: null,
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
  }
}

function seed(overrides: Partial<ConversationRuntimeSession> = {}): void {
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, { ...emptySession(CID), ...overrides }]]),
  })
}

function session(): ConversationRuntimeSession | undefined {
  return useConversationRuntimeStore.getState().byConversationId.get(CID)
}

function actions() {
  return useConversationRuntimeStore.getState().actions
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  resetConversationRuntimeStore()
  mockGet.mockReset()
})

describe("markOutOfTurnContent", () => {
  it("arms the pill", () => {
    seed()
    actions().markOutOfTurnContent(CID)
    expect(session()?.pendingOutOfTurnContent).toBe(true)
  })

  it("is referentially idempotent once armed", () => {
    seed()
    actions().markOutOfTurnContent(CID)
    const armed = useConversationRuntimeStore.getState().byConversationId

    // Called once per streamed token for the whole drain: a repeat must not
    // allocate a new map/session, or every token re-renders the thread.
    actions().markOutOfTurnContent(CID)
    expect(useConversationRuntimeStore.getState().byConversationId).toBe(armed)
  })

  it("does not resurrect a session whose tab already closed", () => {
    resetConversationRuntimeStore()
    actions().markOutOfTurnContent(CID)
    expect(
      useConversationRuntimeStore.getState().byConversationId.has(CID)
    ).toBe(false)
  })
})

describe("disarming", () => {
  it("clears once the refetch it offers lands", async () => {
    seed({ pendingOutOfTurnContent: true })
    mockGet.mockResolvedValue(detail())

    actions().refetchDetail(CID, { preserveLive: true })
    await flush()

    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.detail?.turns.map((t) => t.id)).toEqual(["turn-0"])
  })

  it("stays armed when the refetch fails", async () => {
    seed({ pendingOutOfTurnContent: true })
    mockGet.mockRejectedValue(new Error("transcript unreadable"))

    actions().refetchDetail(CID, { preserveLive: true })
    await flush()

    // Nothing was re-parsed, so the content is still unrendered and the pill
    // is the only way back to it.
    expect(session()?.detailError).toBe("transcript unreadable")
    expect(session()?.pendingOutOfTurnContent).toBe(true)
  })

  it("survives the draft→real row migration from either side", () => {
    const armedOnDraft = { ...emptySession(-9), pendingOutOfTurnContent: true }
    const plainTarget = emptySession(CID)
    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [-9, armedOnDraft],
        [CID, plainTarget],
      ]),
    })
    actions().migrateConversation(-9, CID)
    expect(session()?.pendingOutOfTurnContent).toBe(true)

    // And the other way round: the merge spreads `from` over `to`, so without
    // an explicit OR the target's own pill would be dropped on the floor.
    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [-9, emptySession(-9)],
        [CID, { ...emptySession(CID), pendingOutOfTurnContent: true }],
      ]),
    })
    actions().migrateConversation(-9, CID)
    expect(session()?.pendingOutOfTurnContent).toBe(true)
  })

  it("clears on any successful load, not just the one the pill triggered", async () => {
    seed({ pendingOutOfTurnContent: true })
    mockGet.mockResolvedValue(detail())

    // A cold open re-parses the same transcript, so it covers the same bytes.
    actions().fetchDetail(CID)
    await flush()

    expect(session()?.pendingOutOfTurnContent).toBe(false)
  })
})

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
    timestamp: new Date(1_700_000_000_000 + offsetSec * 1000).toISOString(),
  }
}

function detailWithTurns(
  turns: MessageTurn[],
  overrides: Partial<DbConversationDetail> = {}
): DbConversationDetail {
  return {
    ...detail(),
    summary: {
      ...detail().summary,
      agent_type: "antigravity",
      message_count: turns.length,
    },
    turns,
    turns_offset: 0,
    turns_total: turns.length,
    ...overrides,
  }
}

describe("retireLocalTurns on out-of-turn reload", () => {
  it("clears pre-click localTurns and stale anchors once the re-read lands", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-42-1", "assistant", "second reply", 3),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "second prompt", 2),
      makeTurn("agy-1", "assistant", "second reply", 3),
      makeTurn("agy-bg-1", "assistant", "background swarm update", 4),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: promotedRound,
      pendingOutOfTurnContent: true,
      historyAssistantBaseline: 1,
      batchBoundaryIndex: 2,
      batchBoundaryPrefixHash: "prev-hash",
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.batchBoundaryIndex).toBeNull()
    expect(session()?.historyAssistantBaseline).toBeNull()
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
    ])
  })

  it("retires pre-click localTurns while keeping an in-flight turn and re-anchoring", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-42-1", "assistant", "second reply", 3),
    ]
    const inFlightPrompt = makeTurn("opt-2", "user", "third prompt", 5)
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "second prompt", 2),
      makeTurn("agy-1", "assistant", "second reply", 3),
      makeTurn("agy-bg-1", "assistant", "background swarm update", 4),
      inFlightPrompt,
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: promotedRound,
      optimisticTurns: [inFlightPrompt],
      liveMessage: {
        id: "live-42-2",
        role: "assistant",
        content: [{ type: "text", text: "streaming reply" }],
        startedAt: 1_700_000_006_000,
      },
      pendingOutOfTurnContent: true,
      historyAssistantBaseline: 1,
      batchBoundaryIndex: 2,
      batchBoundaryPrefixHash: "prev-hash",
    })
    mockGet.mockResolvedValue(
      detailWithTurns(diskTurns, { in_flight_user_turn_id: "opt-2" })
    )

    actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["opt-2"])
    expect(session()?.liveMessage?.id).toBe("live-42-2")
    expect(session()?.batchBoundaryIndex).toBe(5)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "opt-2",
      "live-42-live-42-2",
    ])
  })

  it("keeps turns that complete while the refetch is still in flight", async () => {
    let resolveFetch: (d: DbConversationDetail) => void = () => {}
    mockGet.mockImplementation(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFetch = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const preClickLocal = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-42-1", "assistant", "second reply", 3),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: preClickLocal,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    // A new turn starts and completes before the disk read resolves.
    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "third prompt", 5),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "third reply" }],
      startedAt: 1_700_000_006_000,
    })

    resolveFetch(
      detailWithTurns([
        ...initialHistory,
        makeTurn("agy-2-user", "user", "second prompt", 2),
        makeTurn("agy-1", "assistant", "second reply", 3),
        makeTurn("agy-bg-1", "assistant", "background update", 4),
      ])
    )
    await request
    await flush()

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
  })

  it("leaves localTurns and the notice armed when the refetch fails", async () => {
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-42-1", "assistant", "second reply", 3),
    ]
    seed({
      detail: detailWithTurns([makeTurn("turn-0", "user", "first prompt", 0)]),
      localTurns: promotedRound,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockRejectedValue(new Error("read failed"))

    actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(session()?.detailError).toBe("read failed")
    expect(session()?.pendingOutOfTurnContent).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])
  })

  it("keeps pre-click localTurns when the backend returns an empty transcript", async () => {
    const promotedRound = [
      makeTurn("opt-1", "user", "second prompt", 2),
      makeTurn("live-42-1", "assistant", "second reply", 3),
    ]
    seed({
      detail: detailWithTurns([makeTurn("turn-0", "user", "first prompt", 0)]),
      localTurns: promotedRound,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns([]))

    actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])
  })
})
