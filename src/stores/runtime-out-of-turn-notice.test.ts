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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  getPromptDraftWireProjection,
  normalizePromptTextAndResources,
} from "@/lib/prompt-draft"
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

afterEach(() => {
  vi.useRealTimers()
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
      batchBoundaryIndex: 2,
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
    vi.useFakeTimers()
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

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await request

    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])
  })

  it("retries on flush race until disk covers newly completed foreground turns", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const promotedRounds = [
      makeTurn("opt-1", "user", "p1", 2),
      makeTurn("live-42-1", "assistant", "r1", 3),
      makeTurn("opt-2", "user", "p2", 4),
      makeTurn("live-42-2", "assistant", "r2", 5),
    ]
    const round1OnDisk = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
    ]
    const round2PromptOnly = [
      ...round1OnDisk,
      makeTurn("agy-3-user", "user", "p2", 4),
    ]
    const fullDisk = [
      ...round2PromptOnly,
      makeTurn("agy-2", "assistant", "r2", 5),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: promotedRounds,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet
      .mockResolvedValueOnce(detailWithTurns(round1OnDisk))
      .mockResolvedValueOnce(detailWithTurns(round2PromptOnly))
      .mockResolvedValueOnce(detailWithTurns(fullDisk))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    // Attempt 0 misses round 2: keep all local turns and stay armed/loading.
    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
      "opt-2",
      "live-42-2",
    ])
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.pendingOutOfTurnContent).toBe(true)

    // Retry 1 (+500ms) ends at round 2's prompt without its reply yet.
    await vi.advanceTimersByTimeAsync(500)
    await flush()
    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
      "opt-2",
      "live-42-2",
    ])
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.pendingOutOfTurnContent).toBe(true)

    // Retry 2 (+1500ms) covers both rounds: retire atomically with zero dupes.
    await vi.advanceTimersByTimeAsync(1500)
    await request
    expect(mockGet).toHaveBeenCalledTimes(3)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "agy-3-user",
      "agy-2",
    ])
  })

  it("re-snapshots and retires a round that completes during the retry wait", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const round1Local = [
      makeTurn("opt-1", "user", "p1", 2),
      makeTurn("live-42-1", "assistant", "r1", 3),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: round1Local,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(detailWithTurns(initialHistory))
    mockGet.mockResolvedValueOnce(
      detailWithTurns([
        ...initialHistory,
        makeTurn("agy-2-user", "user", "p1", 2),
        makeTurn("agy-1", "assistant", "r1", 3),
        makeTurn("agy-3-user", "user", "p2", 4),
        makeTurn("agy-2", "assistant", "r2", 5),
      ])
    )

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()
    expect(mockGet).toHaveBeenCalledTimes(1)

    // A second round completes while waiting for the first retry.
    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "p2", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "r2" }],
      startedAt: 1_700_000_005_000,
    })

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-3-user",
      "agy-2",
    ])
  })

  it("cancels pending retry timers when the conversation is removed", async () => {
    vi.useFakeTimers()
    const initialHistory = [makeTurn("turn-0", "user", "first prompt", 0)]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 1,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(initialHistory))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()
    expect(mockGet).toHaveBeenCalledTimes(1)

    actions().removeConversation(CID)
    await request
    await vi.runAllTimersAsync()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()).toBeUndefined()
  })

  it("reloads immediately after a persisted reply-less cancelled turn", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localTurns = [
      makeTurn("opt-1", "user", "p1", 2),
      makeTurn("live-42-1", "assistant", "r1", 3),
      makeTurn("opt-2", "user", "cancelled prompt", 4),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      makeTurn("agy-3-user", "user", "cancelled prompt", 4),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "agy-3-user",
    ])
  })

  it("accepts non-empty detail on exhaustion when a cancelled prompt never persisted", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localTurns = [
      makeTurn("opt-1", "user", "p1", 2),
      makeTurn("live-42-1", "assistant", "r1", 3),
      makeTurn("opt-2", "user", "never persisted", 4),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await request

    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-2"])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "opt-2",
    ])
  })

  it("keeps an unpersisted cancelled prompt before another completed round without duplicating the later round", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localTurns = [
      makeTurn("opt-cancel", "user", "never persisted", 2),
      makeTurn("opt-2", "user", "later prompt", 4),
      makeTurn("live-42-2", "assistant", "later reply", 5),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-bg-1", "assistant", "background update", 3),
      makeTurn("agy-2-user", "user", "later prompt", 4),
      makeTurn("agy-2", "assistant", "later reply", 5),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await request

    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
      "opt-cancel",
    ])
  })

  it("disambiguates duplicate prompt text using reply presence when retiring covered rounds", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localTurns = [
      makeTurn("opt-cancel", "user", "continue", 2),
      makeTurn("opt-2", "user", "continue", 4),
      makeTurn("live-42-2", "assistant", "later reply", 5),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-bg-1", "assistant", "background update", 3),
      makeTurn("agy-2-user", "user", "continue", 4),
      makeTurn("agy-2", "assistant", "later reply", 5),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await request

    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
      "opt-cancel",
    ])
  })

  it("does not let an unrelated background prompt cover an unpersisted cancelled prompt", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("cron-user", "user", "cron task prompt", 3),
      makeTurn("cron-reply", "assistant", "cron done", 4),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [makeTurn("opt-cancel", "user", "cancelled foreground", 2)],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    // Attempt 0 must not retire the cancelled prompt on count alone.
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.detailLoading).toBe(true)

    await vi.runAllTimersAsync()
    await request

    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "cron-user",
      "cron-reply",
      "opt-cancel",
    ])
  })

  it("preserves an unpersisted cancelled prompt when batchBoundaryIndex is null", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const diskTurns = [
      ...initialHistory,
      makeTurn("agy-bg-1", "assistant", "background update", 3),
      makeTurn("agy-2-user", "user", "later prompt", 4),
      makeTurn("agy-2", "assistant", "later reply", 5),
    ]
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        makeTurn("opt-cancel", "user", "never persisted", 2),
        makeTurn("opt-2", "user", "later prompt", 4),
        makeTurn("live-42-2", "assistant", "later reply", 5),
      ],
      batchBoundaryIndex: null,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-cancel",
      "opt-2",
      "live-42-2",
    ])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "agy-bg-1"
    )
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "opt-cancel"
    )
  })

  it("does not let an older matching prompt cover a cancelled local prompt when batchBoundaryIndex is null", async () => {
    const diskTurns = [
      makeTurn("old-user", "user", "continue", 0),
      makeTurn("old-reply", "assistant", "old reply", 1),
    ]
    seed({
      detail: null,
      localTurns: [makeTurn("opt-cancel", "user", "continue", 10)],
      batchBoundaryIndex: null,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(detailWithTurns(diskTurns))

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.detailError).toBeNull()
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "old-user",
      "old-reply",
      "opt-cancel",
    ])
  })

  it("advances and preserves a verifiable batch anchor after partial retirement so later rounds retire cleanly", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-bg-1", "assistant", "background update", 3),
      makeTurn("agy-2-user", "user", "later prompt", 4),
      makeTurn("agy-2", "assistant", "later reply", 5),
    ]
    const secondDiskTurns = [
      ...firstDiskTurns,
      makeTurn("agy-3-user", "user", "third prompt", 6),
      makeTurn("agy-3", "assistant", "third reply", 7),
      makeTurn("agy-bg-2", "assistant", "second background update", 8),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-cancel", "user", "never persisted", 2),
        makeTurn("opt-2", "user", "later prompt", 4),
        makeTurn("live-42-2", "assistant", "later reply", 5),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 5,
        prefix_hash: "cbf29ce484222325",
      })
    )

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.batchBoundaryIndex).toBe(5)
    expect(typeof session()?.batchBoundaryPrefixHash).toBe("string")
    expect(session()?.batchBoundaryPrefixHash).not.toBeNull()
    expect(session()?.historyAssistantBaseline).toBe(3)

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-3", "user", "third prompt", 6),
      "tok-3"
    )
    actions().completeTurn(CID, {
      id: "live-42-3",
      role: "assistant",
      content: [{ type: "text", text: "third reply" }],
      startedAt: 1_700_000_007_000,
    })
    actions().markOutOfTurnContent(CID)
    expect(session()?.batchBoundaryIndex).toBe(5)

    mockGet.mockResolvedValue(
      detailWithTurns(secondDiskTurns, {
        turns_offset: 0,
        turns_total: 8,
        prefix_hash: "cbf29ce484222325",
      })
    )
    const secondRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await secondRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.batchBoundaryIndex).toBe(8)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
      "agy-3-user",
      "agy-3",
      "agy-bg-2",
      "opt-cancel",
    ])
  })

  it("recovers a valid batch boundary after an unknown-boundary reload so later rounds retire cleanly", async () => {
    vi.useFakeTimers()
    const firstDiskTurns = [
      makeTurn("old-user", "user", "continue", 0),
      makeTurn("old-reply", "assistant", "old reply", 1),
    ]
    const secondDiskTurns = [
      ...firstDiskTurns,
      makeTurn("agy-2-user", "user", "fresh prompt", 12),
      makeTurn("agy-2", "assistant", "fresh reply", 13),
      makeTurn("agy-bg-1", "assistant", "background update", 14),
    ]
    seed({
      detail: null,
      localTurns: [makeTurn("opt-cancel", "user", "continue", 10)],
      batchBoundaryIndex: null,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(detailWithTurns(firstDiskTurns))

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.batchBoundaryIndex).toBe(2)
    expect(session()?.historyAssistantBaseline).toBe(1)

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "fresh prompt", 12),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "fresh reply" }],
      startedAt: 1_700_000_013_000,
    })
    actions().markOutOfTurnContent(CID)

    mockGet.mockResolvedValue(detailWithTurns(secondDiskTurns))
    const secondRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await secondRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.batchBoundaryIndex).toBe(5)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "old-user",
      "old-reply",
      "agy-2-user",
      "agy-2",
      "agy-bg-1",
      "opt-cancel",
    ])
  })

  it("keeps the batch anchor at a surviving mid-fetch turn's stamped prompt so the next reload retires it", async () => {
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const round1Local = [
      makeTurn("opt-1", "user", "p1", 2),
      makeTurn("live-42-1", "assistant", "r1", 3),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: round1Local,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    // Round 2 starts and completes while the first reload is still in flight.
    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "p2", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "r2" }],
      startedAt: 1_700_000_005_000,
    })
    expect(session()?.optimisticTurns).toEqual([])

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      makeTurn("opt-2", "user", "p2", 4),
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: "opt-2",
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    // Subsequent reload once round 2's reply flushes retires round 2 cleanly.
    const secondDiskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      makeTurn("agy-3-user", "user", "p2", 4),
      makeTurn("agy-2", "assistant", "r2", 5),
      makeTurn("agy-bg-2", "assistant", "second background update", 6),
    ]
    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(secondDiskTurns, {
        turns_offset: 0,
        turns_total: 8,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "agy-3-user",
      "agy-2",
      "agy-bg-2",
    ])
  })

  it("keeps the batch anchor at a surviving mid-fetch turn's parser-id prompt without an in-flight stamp", async () => {
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "p2", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "r2" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      makeTurn("agy-3-user", "user", "p2", 4),
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    const secondDiskTurns = [
      ...firstDiskTurns,
      makeTurn("agy-2", "assistant", "r2", 5),
    ]
    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(secondDiskTurns, {
        turns_offset: 0,
        turns_total: 7,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
      "agy-3-user",
      "agy-2",
    ])
  })

  it("stops before an ambiguous unretired round so a later distinct round cannot push the batch boundary past it", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localTurns = [
      makeTurn("opt-1", "user", "continue", 2),
      makeTurn("live-42-1", "assistant", "partial", 3),
      makeTurn("opt-2", "user", "continue", 4),
      makeTurn("live-42-2", "assistant", "full", 5),
      makeTurn("opt-3", "user", "distinct", 6),
      makeTurn("live-42-3", "assistant", "distinct reply", 7),
    ]
    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-2-user", "user", "continue", 4),
      makeTurn("agy-1", "assistant", "full", 5),
      makeTurn("agy-3-user", "user", "distinct", 6),
      makeTurn("agy-3", "assistant", "distinct reply", 7),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
      })
    )

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await firstRequest

    expect(session()?.batchBoundaryIndex).toBe(2)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
      "opt-2",
      "live-42-2",
      "opt-3",
      "live-42-3",
    ])

    const secondDiskTurns = [
      ...initialHistory,
      makeTurn("agy-1-user", "user", "continue", 2),
      makeTurn("agy-0", "assistant", "partial", 3),
      makeTurn("agy-2-user", "user", "continue", 4),
      makeTurn("agy-1", "assistant", "full", 5),
      makeTurn("agy-3-user", "user", "distinct", 6),
      makeTurn("agy-3", "assistant", "distinct reply", 7),
    ]
    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValue(
      detailWithTurns(secondDiskTurns, {
        turns_offset: 0,
        turns_total: 8,
        prefix_hash: "cbf29ce484222325",
      })
    )

    const secondRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await secondRequest

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-1-user",
      "agy-0",
      "agy-2-user",
      "agy-1",
      "agy-3-user",
      "agy-3",
    ])
  })

  it("preserves a cancelled partial round when a mid-fetch duplicate prompt completes and persists first", async () => {
    vi.useFakeTimers()
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const singlePersisted = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-2-user", "user", "continue", 4),
        makeTurn("agy-2", "assistant", "full", 5),
      ],
      {
        turns_offset: 0,
        turns_total: 4,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    mockGet
      .mockImplementationOnce(
        () =>
          new Promise<DbConversationDetail>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValue(singlePersisted)

    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "continue", 2),
        makeTurn("live-42-1", "assistant", "partial", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "continue", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "full" }],
      startedAt: 1_700_000_005_000,
    })

    resolveFirst(singlePersisted)
    await vi.runAllTimersAsync()
    await request

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(2)
  })

  it("retries and retires both duplicate-prompt rounds once a mid-fetch duplicate also flushes", async () => {
    vi.useFakeTimers()
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const round1Persisted = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-1-user", "user", "continue", 2),
        makeTurn("agy-1", "assistant", "r1", 3),
        makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      ],
      {
        turns_offset: 0,
        turns_total: 5,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    const bothPersisted = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-1-user", "user", "continue", 2),
        makeTurn("agy-1", "assistant", "r1", 3),
        makeTurn("agy-bg-1", "assistant", "background update", 3.5),
        makeTurn("agy-2-user", "user", "continue", 4),
        makeTurn("agy-2", "assistant", "r2", 5),
      ],
      {
        turns_offset: 0,
        turns_total: 7,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    mockGet
      .mockImplementationOnce(
        () =>
          new Promise<DbConversationDetail>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValueOnce(bothPersisted)

    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "continue", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "continue", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "r2" }],
      startedAt: 1_700_000_005_000,
    })

    resolveFirst(round1Persisted)
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
      "opt-2",
      "live-42-live-42-2",
    ])

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
  })

  it("does not let an unstamped in-flight duplicate prompt falsely retire an unpersisted cancelled round", async () => {
    vi.useFakeTimers()
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const singlePersisted = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-2-user", "user", "continue", 4),
        makeTurn("agy-2", "assistant", "full", 5),
      ],
      {
        turns_offset: 0,
        turns_total: 4,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    mockGet
      .mockImplementationOnce(
        () =>
          new Promise<DbConversationDetail>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValue(singlePersisted)

    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "continue", 2),
        makeTurn("live-42-1", "assistant", "partial", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "continue", 4),
      "tok-2"
    )

    resolveFirst(singlePersisted)
    await vi.runAllTimersAsync()
    await request

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])
    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["opt-2"])
    expect(session()?.batchBoundaryIndex).toBe(2)
  })

  it("does not retire a cancelled duplicate prompt against an unflushed later round's persisted prompt", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const promptOnly = detailWithTurns(
      [...initialHistory, makeTurn("agy-2-user", "user", "continue", 4)],
      {
        turns_offset: 0,
        turns_total: 3,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    const fullReply = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-2-user", "user", "continue", 4),
        makeTurn("agy-2", "assistant", "r2", 5),
      ],
      {
        turns_offset: 0,
        turns_total: 4,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    mockGet.mockResolvedValueOnce(promptOnly).mockResolvedValue(fullReply)

    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-cancel", "user", "continue", 2),
        makeTurn("opt-2", "user", "continue", 4),
        makeTurn("live-42-2", "assistant", "r2", 5),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-cancel",
      "opt-2",
      "live-42-2",
    ])

    await vi.runAllTimersAsync()
    await request

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["opt-cancel"])
    expect(session()?.batchBoundaryIndex).toBe(4)
  })

  it("retries instead of retiring a completed local reply against a partial persisted sub-turn", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const toolBlocks: MessageTurn["blocks"] = [
      {
        type: "tool_use",
        tool_use_id: "call-1",
        tool_name: "read_file",
        input_preview: "a.ts",
      },
      {
        type: "tool_result",
        tool_use_id: "call-1",
        output_preview: "ok",
        is_error: false,
      },
    ]
    const localTurns: MessageTurn[] = [
      makeTurn("opt-1", "user", "p1", 2),
      {
        id: "live-tool",
        role: "assistant",
        blocks: toolBlocks,
        timestamp: new Date(1_700_000_003_000).toISOString(),
      },
      makeTurn("live-final", "assistant", "final answer", 4),
    ]
    const partialDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("oc-1-user", "user", "p1", 2),
        {
          id: "oc-1-tool",
          role: "assistant",
          blocks: toolBlocks,
          timestamp: new Date(1_700_000_003_000).toISOString(),
        },
      ],
      { in_flight_user_turn_id: null }
    )
    const fullDisk = detailWithTurns(
      [
        ...partialDisk.turns,
        makeTurn("oc-1-final", "assistant", "final answer", 4),
      ],
      { in_flight_user_turn_id: null }
    )
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns,
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(partialDisk).mockResolvedValueOnce(fullDisk)

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.pendingOutOfTurnContent).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-tool",
      "live-final",
    ])

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "oc-1-final"
    )
  })

  it("waits for a mid-fetch round's final answer when the first read only parsed its partial sub-turn", async () => {
    vi.useFakeTimers()
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const toolBlocks: MessageTurn["blocks"] = [
      {
        type: "tool_use",
        tool_use_id: "call-2",
        tool_name: "read_file",
        input_preview: "b.ts",
      },
      {
        type: "tool_result",
        tool_use_id: "call-2",
        output_preview: "ok",
        is_error: false,
      },
    ]
    const partialDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("agy-1-user", "user", "p1", 2),
        makeTurn("agy-1", "assistant", "r1", 3),
        makeTurn("oc-2-user", "user", "p2", 4),
        {
          id: "oc-2-tool",
          role: "assistant",
          blocks: toolBlocks,
          timestamp: new Date(1_700_000_005_000).toISOString(),
        },
      ],
      { in_flight_user_turn_id: null }
    )
    const fullDisk = detailWithTurns(
      [
        ...partialDisk.turns,
        makeTurn("oc-2-final", "assistant", "final answer", 6),
      ],
      { in_flight_user_turn_id: null }
    )
    mockGet
      .mockImplementationOnce(
        () =>
          new Promise<DbConversationDetail>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValueOnce(fullDisk)

    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "p2", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [
        {
          type: "tool_call",
          info: {
            tool_call_id: "call-2",
            title: "read_file",
            status: "completed",
            kind: "read",
            content: "ok",
            raw_input: "b.ts",
            raw_output_chunks: ["ok"],
            raw_output_total_bytes: 2,
            locations: null,
            meta: null,
            images: [],
          },
        },
        { type: "text", text: "final answer" },
      ],
      startedAt: 1_700_000_005_000,
    })

    resolveFirst(partialDisk)
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toContain("opt-2")

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "oc-2-final"
    )
  })

  it("does not retire a local reply when disk only holds a truncated text prefix", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const partialDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("gem-1-user", "user", "p1", 2),
        makeTurn("gem-1", "assistant", "Hello world,", 3),
      ],
      { in_flight_user_turn_id: null }
    )
    const fullDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("gem-1-user", "user", "p1", 2),
        makeTurn(
          "gem-1",
          "assistant",
          "Hello world, complete final answer.",
          3
        ),
      ],
      { in_flight_user_turn_id: null }
    )
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn(
          "live-42-1",
          "assistant",
          "Hello world, complete final answer.",
          3
        ),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(partialDisk).mockResolvedValueOnce(fullDisk)

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
  })

  it("does not retire a reply ending in a tool call before its tool result persists", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localReply: MessageTurn = {
      id: "live-42-1",
      role: "assistant",
      blocks: [
        { type: "text", text: "Running check" },
        {
          type: "tool_use",
          tool_use_id: "call-1",
          tool_name: "bash",
          input_preview: "ls",
        },
        {
          type: "tool_result",
          tool_use_id: "call-1",
          output_preview: "ok",
          is_error: false,
        },
      ],
      timestamp: new Date(1_700_000_003_000).toISOString(),
    }
    const missingResultDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("oc-1-user", "user", "p1", 2),
        {
          id: "oc-1",
          role: "assistant",
          blocks: [
            { type: "text", text: "Running check" },
            {
              type: "tool_use",
              tool_use_id: "call-1",
              tool_name: "bash",
              input_preview: "ls",
            },
          ],
          timestamp: new Date(1_700_000_003_000).toISOString(),
        },
      ],
      { in_flight_user_turn_id: null }
    )
    const completeWithBgDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("oc-1-user", "user", "p1", 2),
        {
          id: "oc-1",
          role: "assistant",
          blocks: localReply.blocks,
          timestamp: new Date(1_700_000_003_000).toISOString(),
        },
        makeTurn("oc-bg-1", "assistant", "background update", 4),
      ],
      { in_flight_user_turn_id: null }
    )
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [makeTurn("opt-1", "user", "p1", 2), localReply],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet
      .mockResolvedValueOnce(missingResultDisk)
      .mockResolvedValueOnce(completeWithBgDisk)

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detailLoading).toBe(false)
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "oc-bg-1"
    )
  })

  it("preserves the batch anchor for a surviving prompt-less reply until its persisted counterpart completes", async () => {
    vi.useFakeTimers()
    const initialHistory = [makeTurn("turn-0", "user", "viewer prompt", 0)]
    const incompleteDisk = detailWithTurns(
      [...initialHistory, makeTurn("oc-1", "assistant", "Hello world,", 1)],
      {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    const completeDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("oc-1", "assistant", "Hello world, complete final answer.", 1),
      ],
      {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      }
    )
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 1,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn(
          "live-42-1",
          "assistant",
          "Hello world, complete final answer.",
          1
        ),
      ],
      batchBoundaryIndex: 1,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValue(incompleteDisk)

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await vi.runAllTimersAsync()
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual(["live-42-1"])
    expect(session()?.batchBoundaryIndex).toBe(1)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValue(completeDisk)

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "oc-1",
    ])
  })

  it("counts images embedded in persisted tool results as equivalent to live image_generation blocks", async () => {
    vi.useFakeTimers()
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localImageReply: MessageTurn = {
      id: "live-42-1",
      role: "assistant",
      blocks: [
        {
          type: "image_generation",
          image: { data: "abc", mime_type: "image/png" },
          status: "completed",
        },
        {
          type: "image_generation",
          image: { data: "def", mime_type: "image/png" },
          status: "completed",
        },
      ],
      timestamp: new Date(1_700_000_003_000).toISOString(),
    }
    const withoutImagesDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("claude-1-user", "user", "read pdf", 2),
        {
          id: "claude-1-tool",
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              tool_use_id: "toolu_1",
              tool_name: "Read",
              input_preview: "doc.pdf",
            },
          ],
          timestamp: new Date(1_700_000_003_000).toISOString(),
        },
      ],
      { in_flight_user_turn_id: null }
    )
    const withImagesDisk = detailWithTurns(
      [
        ...initialHistory,
        makeTurn("claude-1-user", "user", "read pdf", 2),
        {
          id: "claude-1-tool-with-images",
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              tool_use_id: "toolu_1",
              tool_name: "Read",
              input_preview: "doc.pdf",
            },
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              output_preview: null,
              is_error: false,
              images: [
                { data: "abc", mime_type: "image/png" },
                { data: "def", mime_type: "image/png" },
              ],
            },
          ],
          timestamp: new Date(1_700_000_003_000).toISOString(),
        },
      ],
      { in_flight_user_turn_id: null }
    )
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [makeTurn("opt-1", "user", "read pdf", 2), localImageReply],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet
      .mockResolvedValueOnce(withoutImagesDisk)
      .mockResolvedValueOnce(withImagesDisk)

    const request = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detailLoading).toBe(true)
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-1",
      "live-42-1",
    ])

    await vi.advanceTimersByTimeAsync(500)
    await request

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toContain(
      "claude-1-tool-with-images"
    )
  })

  it("matches image prompts regardless of live [image, text] vs persisted [text, image] block order", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const imgBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      uri: null,
    }
    const localPrompt: MessageTurn = {
      id: "opt-1",
      role: "user",
      blocks: [imgBlock, { type: "text", text: "describe this" }],
      timestamp: new Date(1_700_000_002_000).toISOString(),
    }
    const persistedPrompt: MessageTurn = {
      id: "agy-2-user",
      role: "user",
      blocks: [{ type: "text", text: "describe this" }, imgBlock],
      timestamp: new Date(1_700_000_002_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        localPrompt,
        makeTurn("live-42-1", "assistant", "it is a screenshot", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(
      detailWithTurns([
        ...initialHistory,
        persistedPrompt,
        makeTurn("agy-1", "assistant", "it is a screenshot", 3),
        makeTurn("agy-bg-1", "assistant", "swarm update", 4),
      ])
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
    ])
  })

  it("keeps the batch anchor at a surviving mid-fetch image prompt persisted in [text, image] order", async () => {
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const imgBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      uri: null,
    }
    const localMidFetchPrompt: MessageTurn = {
      id: "opt-2",
      role: "user",
      blocks: [imgBlock, { type: "text", text: "check image" }],
      timestamp: new Date(1_700_000_004_000).toISOString(),
    }
    const persistedMidFetchPrompt: MessageTurn = {
      id: "agy-2-user",
      role: "user",
      blocks: [{ type: "text", text: "check image" }, imgBlock],
      timestamp: new Date(1_700_000_004_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(CID, localMidFetchPrompt, "tok-2")
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "looks good" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-1-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      persistedMidFetchPrompt,
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [...firstDiskTurns, makeTurn("agy-2", "assistant", "looks good", 5)],
        {
          turns_offset: 0,
          turns_total: 7,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-1-user",
      "agy-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
    ])
  })

  it("reanchors an optimistic-only survivor when retiring the last local round against an unstamped parser-id prompt", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-1-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      makeTurn("agy-2-user", "user", "p2", 4),
      makeTurn("agy-2", "assistant", "r2", 5),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      optimisticTurns: [makeTurn("opt-2", "user", "p2", 4)],
      liveMessage: {
        id: "live-42-2",
        role: "assistant",
        content: [{ type: "text", text: "r2" }],
        startedAt: 1_700_000_005_000,
      },
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 7,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["opt-2"])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "r2" }],
      startedAt: 1_700_000_005_000,
    })
    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [
          ...firstDiskTurns,
          makeTurn("agy-bg-2", "assistant", "second background update", 6),
        ],
        {
          turns_offset: 0,
          turns_total: 8,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-1-user",
      "agy-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
      "agy-bg-2",
    ])
  })

  it("matches image-only prompts when local display text holds a synthetic placeholder and wire_prompt_text is empty", async () => {
    const imgBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      uri: null,
    }
    expect(
      getPromptDraftWireProjection({
        blocks: [imgBlock],
        displayText: "Attached 1 attachment",
      })
    ).toEqual({ text: "", resources: [] })
    expect(
      getPromptDraftWireProjection({
        blocks: [{ type: "text", text: "  hello\n\nworld  " }],
        displayText: "hello world",
      })
    ).toEqual({ text: "hello world", resources: [] })

    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localPrompt: MessageTurn = {
      id: "opt-1",
      role: "user",
      blocks: [imgBlock, { type: "text", text: "Attached 1 attachment" }],
      timestamp: new Date(1_700_000_002_000).toISOString(),
      wire_prompt_text: "",
    }
    const persistedPrompt: MessageTurn = {
      id: "agy-2-user",
      role: "user",
      blocks: [imgBlock],
      timestamp: new Date(1_700_000_002_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        localPrompt,
        makeTurn("live-42-1", "assistant", "nice picture", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(
      detailWithTurns([
        ...initialHistory,
        persistedPrompt,
        makeTurn("agy-1", "assistant", "nice picture", 3),
        makeTurn("agy-bg-1", "assistant", "swarm update", 4),
      ])
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-2-user",
      "agy-1",
      "agy-bg-1",
    ])
  })

  it("reanchors a surviving image-only prompt with wire_prompt_text against a persisted image-only turn", async () => {
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const imgBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      uri: null,
    }
    const localMidFetchPrompt: MessageTurn = {
      id: "opt-2",
      role: "user",
      blocks: [imgBlock, { type: "text", text: "Attached 1 attachment" }],
      timestamp: new Date(1_700_000_004_000).toISOString(),
      wire_prompt_text: "",
    }
    const persistedMidFetchPrompt: MessageTurn = {
      id: "agy-2-user",
      role: "user",
      blocks: [imgBlock],
      timestamp: new Date(1_700_000_004_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(CID, localMidFetchPrompt, "tok-2")
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "image reply" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("agy-1-user", "user", "p1", 2),
      makeTurn("agy-1", "assistant", "r1", 3),
      makeTurn("agy-bg-1", "assistant", "background update", 3.5),
      persistedMidFetchPrompt,
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [...firstDiskTurns, makeTurn("agy-2", "assistant", "image reply", 5)],
        {
          turns_offset: 0,
          turns_total: 7,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "agy-1-user",
      "agy-1",
      "agy-bg-1",
      "agy-2-user",
      "agy-2",
    ])
  })

  it("matches prompts with embedded text resources against persisted <context> projections", async () => {
    const uri = "https://example.com/page"
    const projection = getPromptDraftWireProjection({
      blocks: [
        { type: "text", text: "summarize this" },
        {
          type: "resource",
          uri,
          text: "Browser page snapshot\n```\n<div id='x'>hi</div>\n```",
        },
      ],
      displayText: "summarize this [Page snapshot](codeg://embedded/1)",
    })
    expect(projection).toEqual({
      text: "summarize this",
      resources: [uri],
    })
    expect(
      normalizePromptTextAndResources([
        `summarize this${uri}\n<context ref="${uri}">\nBrowser page snapshot\n</context>`,
      ])
    ).toEqual(projection)
    expect(
      normalizePromptTextAndResources([
        "summarize this",
        uri,
        `<context ref="${uri}">\nBrowser page snapshot\n</context>`,
      ])
    ).toEqual(projection)
    expect(
      normalizePromptTextAndResources([
        uri,
        `${uri}\n<context ref="${uri}">\nBrowser page snapshot\n</context>`,
      ])
    ).toEqual({ text: uri, resources: [uri] })
    expect(
      normalizePromptTextAndResources([
        `${uri}\n<context ref="${uri}">\n1\n</context>`,
        uri,
        `<context ref="${uri}">\n2\n</context>`,
      ])
    ).toEqual({ text: "", resources: [uri, uri] })

    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localPrompt: MessageTurn = {
      id: "opt-1",
      role: "user",
      blocks: [
        {
          type: "text",
          text: "summarize this [Page snapshot](codeg://embedded/1)",
        },
      ],
      timestamp: new Date(1_700_000_002_000).toISOString(),
      wire_prompt_text: projection.text,
      wire_prompt_resources: projection.resources,
    }
    const persistedPrompt: MessageTurn = {
      id: "acp-2-user",
      role: "user",
      blocks: [
        { type: "text", text: "summarize this" },
        {
          type: "text",
          text: `${uri}\n<context ref="${uri}">\nBrowser page snapshot\n</context>`,
        },
      ],
      timestamp: new Date(1_700_000_002_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory),
      localTurns: [
        localPrompt,
        makeTurn("live-42-1", "assistant", "summary ready", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })
    mockGet.mockResolvedValueOnce(
      detailWithTurns([
        ...initialHistory,
        persistedPrompt,
        makeTurn("acp-1", "assistant", "summary ready", 3),
        makeTurn("acp-bg-1", "assistant", "swarm update", 4),
      ])
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "acp-2-user",
      "acp-1",
      "acp-bg-1",
    ])
  })

  it("matches and reanchors prompts carrying non-image blob resources projected as attachment markers", async () => {
    const uri = "clipboard://doc.pdf-1"
    const projection = getPromptDraftWireProjection({
      blocks: [
        {
          type: "resource",
          uri,
          mime_type: "application/pdf",
          blob: "JVBERi0=",
        },
        { type: "text", text: "review this" },
      ],
      displayText: "[doc.pdf](codeg://embedded/2) review this",
    })
    expect(projection).toEqual({
      text: `[${uri}](${uri}) review this`,
      resources: [],
    })

    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const localMidFetchPrompt: MessageTurn = {
      id: "opt-2",
      role: "user",
      blocks: [
        { type: "text", text: "[doc.pdf](codeg://embedded/2) review this" },
      ],
      timestamp: new Date(1_700_000_004_000).toISOString(),
      wire_prompt_text: projection.text,
    }
    const persistedMidFetchPrompt: MessageTurn = {
      id: "acp-2-user",
      role: "user",
      blocks: [
        { type: "text", text: `[${uri}](${uri})` },
        { type: "text", text: "review this" },
      ],
      timestamp: new Date(1_700_000_004_000).toISOString(),
    }
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "p1", 2),
        makeTurn("live-42-1", "assistant", "r1", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(CID, localMidFetchPrompt, "tok-2")
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "pdf reply" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("acp-1-user", "user", "p1", 2),
      makeTurn("acp-1", "assistant", "r1", 3),
      makeTurn("acp-bg-1", "assistant", "background update", 3.5),
      persistedMidFetchPrompt,
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [...firstDiskTurns, makeTurn("acp-2", "assistant", "pdf reply", 5)],
        {
          turns_offset: 0,
          turns_total: 7,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "acp-1-user",
      "acp-1",
      "acp-bg-1",
      "acp-2-user",
      "acp-2",
    ])
  })

  it("retires a rewritten prompt after clearing stale wire_prompt_text and wire_prompt_resources", async () => {
    const uri = "https://example.com/page"
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    const imgBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mime_type: "image/png",
      uri: null,
    }
    const localPrompt: MessageTurn = {
      id: "opt-rw-1",
      role: "user",
      blocks: [imgBlock, { type: "text", text: "Attached 1 attachment" }],
      timestamp: new Date(1_700_000_002_000).toISOString(),
      wire_prompt_text: "",
      wire_prompt_resources: [uri],
    }
    const rewrittenTurn: MessageTurn = {
      id: "opt-rw-1",
      role: "user",
      blocks: [
        imgBlock,
        { type: "text", text: "rewritten prompt from extension" },
      ],
      timestamp: localPrompt.timestamp,
    }
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: false,
    })

    actions().appendOptimisticTurn(CID, localPrompt, localPrompt.id)
    actions().appendViewerUserTurn(CID, rewrittenTurn, {
      rewrite: { sendId: "sr-1", extensions: ["acme.board"] },
    })

    const afterRewrite = useConversationRuntimeStore.getState()
    const storedOpt = session()?.optimisticTurns[0]
    expect(storedOpt?.blocks).toEqual(rewrittenTurn.blocks)
    expect(storedOpt?.wire_prompt_text).toBeUndefined()
    expect(storedOpt?.wire_prompt_resources).toBeUndefined()

    // Repeated rewrite echo is strictly idempotent once stale metadata is gone.
    actions().appendViewerUserTurn(CID, rewrittenTurn, {
      rewrite: { sendId: "sr-1", extensions: ["acme.board"] },
    })
    expect(useConversationRuntimeStore.getState()).toBe(afterRewrite)

    actions().completeTurn(CID, {
      id: "live-rw-1",
      role: "assistant",
      content: [{ type: "text", text: "rewritten reply" }],
      startedAt: 1_700_000_003_000,
    })
    actions().markOutOfTurnContent(CID)

    const persistedRewritten: MessageTurn = {
      id: "acp-rw-user",
      role: "user",
      blocks: [
        { type: "text", text: "rewritten prompt from extension" },
        imgBlock,
      ],
      timestamp: localPrompt.timestamp,
    }
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [
          ...initialHistory,
          persistedRewritten,
          makeTurn("acp-rw-1", "assistant", "rewritten reply", 3),
          makeTurn("acp-bg-1", "assistant", "swarm update", 4),
        ],
        {
          turns_offset: 0,
          turns_total: 5,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "acp-rw-user",
      "acp-rw-1",
      "acp-bg-1",
    ])
  })

  it("clears stale wire metadata on replacesCopy even when visible blocks match and reanchors mid-fetch", async () => {
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    // Visible blocks already equal the replacement copy, while wire_prompt_text
    // stayed stale. replacesCopy must still strip the stale metadata.
    const localHeld: MessageTurn = {
      id: "opt-held-1",
      role: "user",
      blocks: [{ type: "text", text: "held display copy" }],
      timestamp: new Date(1_700_000_002_000).toISOString(),
      wire_prompt_text: "stale original wire text",
      wire_prompt_resources: ["https://example.com/stale"],
    }
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        localHeld,
        makeTurn("live-held-1", "assistant", "held reply", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    actions().appendViewerUserTurn(
      CID,
      {
        id: "opt-held-1",
        role: "user",
        blocks: [{ type: "text", text: "held display copy" }],
        timestamp: localHeld.timestamp,
      },
      { replacesCopy: true }
    )
    expect(session()?.localTurns[0]?.wire_prompt_text).toBeUndefined()
    expect(session()?.localTurns[0]?.wire_prompt_resources).toBeUndefined()

    // Mid-fetch rewrite tail re-anchoring: second optimistic prompt carries
    // stale wire metadata, gets rewritten before the first reload resolves,
    // anchors at index 5, then retires cleanly on the next reload.
    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    const midFetchOriginal: MessageTurn = {
      id: "opt-rw-2",
      role: "user",
      blocks: [{ type: "text", text: "Attached 1 attachment" }],
      timestamp: new Date(1_700_000_004_000).toISOString(),
      wire_prompt_text: "",
      wire_prompt_resources: ["https://example.com/old"],
    }
    const midFetchRewritten: MessageTurn = {
      id: "opt-rw-2",
      role: "user",
      blocks: [{ type: "text", text: "rewritten mid-fetch prompt" }],
      timestamp: midFetchOriginal.timestamp,
    }
    actions().appendOptimisticTurn(CID, midFetchOriginal, "tok-rw-2")
    actions().appendViewerUserTurn(CID, midFetchRewritten, {
      rewrite: { sendId: "sr-2", extensions: ["acme.board"] },
    })
    actions().completeTurn(CID, {
      id: "live-rw-2",
      role: "assistant",
      content: [{ type: "text", text: "mid-fetch reply" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("acp-held-user", "user", "held display copy", 2),
      makeTurn("acp-held-1", "assistant", "held reply", 3),
      makeTurn("acp-bg-1", "assistant", "background update", 3.5),
      makeTurn("acp-rw-2-user", "user", "rewritten mid-fetch prompt", 4),
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-rw-2",
      "live-42-live-rw-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [
          ...firstDiskTurns,
          makeTurn("acp-rw-2", "assistant", "mid-fetch reply", 5),
        ],
        {
          turns_offset: 0,
          turns_total: 7,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "acp-held-user",
      "acp-held-1",
      "acp-bg-1",
      "acp-rw-2-user",
      "acp-rw-2",
    ])
  })

  it("waits for persisted tool_result output before retiring a cancelled OpenCode tool-ending reply", async () => {
    vi.useFakeTimers()
    try {
      const initialHistory = [
        makeTurn("turn-0", "user", "first prompt", 0),
        makeTurn("turn-1", "assistant", "first reply", 1),
      ]
      const localReply: MessageTurn = {
        id: "live-42-1",
        role: "assistant",
        blocks: [
          { type: "text", text: "Let me run the tests" },
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "npm test",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: "all tests passed",
            is_error: false,
          },
        ],
        timestamp: new Date(1_700_000_003_000).toISOString(),
      }
      const runningToolDisk = detailWithTurns(
        [
          ...initialHistory,
          makeTurn("oc-1-user", "user", "run tests", 2),
          {
            id: "oc-1",
            role: "assistant",
            blocks: [
              { type: "text", text: "Let me run the tests" },
              {
                type: "tool_use",
                tool_use_id: "call_1",
                tool_name: "bash",
                input_preview: "npm test",
                status: null,
              },
              {
                type: "tool_result",
                tool_use_id: "call_1",
                output_preview: null,
                is_error: false,
              },
            ],
            timestamp: new Date(1_700_000_003_000).toISOString(),
          },
        ],
        { in_flight_user_turn_id: null }
      )
      const completeToolDisk = detailWithTurns(
        [
          ...initialHistory,
          makeTurn("oc-1-user", "user", "run tests", 2),
          {
            id: "oc-1",
            role: "assistant",
            blocks: [
              { type: "text", text: "Let me run the tests" },
              {
                type: "tool_use",
                tool_use_id: "call_1",
                tool_name: "bash",
                input_preview: "npm test",
                status: null,
              },
              {
                type: "tool_result",
                tool_use_id: "call_1",
                output_preview: "all tests passed",
                is_error: false,
              },
            ],
            timestamp: new Date(1_700_000_003_000).toISOString(),
          },
          makeTurn("oc-bg-1", "assistant", "background update", 4),
        ],
        { in_flight_user_turn_id: null }
      )
      seed({
        detail: detailWithTurns(initialHistory),
        localTurns: [makeTurn("opt-1", "user", "run tests", 2), localReply],
        batchBoundaryIndex: 2,
        pendingOutOfTurnContent: true,
      })
      mockGet
        .mockResolvedValueOnce(runningToolDisk)
        .mockResolvedValueOnce(completeToolDisk)

      const request = actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      await flush()

      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(session()?.detailLoading).toBe(true)
      expect(session()?.localTurns.map((t) => t.id)).toEqual([
        "opt-1",
        "live-42-1",
      ])
      expect(session()?.pendingOutOfTurnContent).toBe(true)

      await vi.advanceTimersByTimeAsync(500)
      await request

      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(session()?.localTurns).toEqual([])
      expect(session()?.pendingOutOfTurnContent).toBe(false)
      expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
        "turn-0",
        "turn-1",
        "oc-1-user",
        "oc-1",
        "oc-bg-1",
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("rejects partial streaming tool output, per-id unpopulated trailing tools, and running subagent agent_stats, while retiring empty-output and reformatted tools", async () => {
    vi.useFakeTimers()
    try {
      const initialHistory = [
        makeTurn("turn-0", "user", "first prompt", 0),
        makeTurn("turn-1", "assistant", "first reply", 1),
      ]
      const makeLocalCase = (
        localBlocks: MessageTurn["blocks"],
        partialDiskBlocks: MessageTurn["blocks"],
        completeDiskBlocks: MessageTurn["blocks"]
      ) => {
        resetConversationRuntimeStore()
        mockGet.mockReset()
        seed({
          detail: detailWithTurns(initialHistory),
          localTurns: [
            makeTurn("opt-1", "user", "p1", 2),
            {
              id: "live-42-1",
              role: "assistant",
              blocks: localBlocks,
              timestamp: new Date(1_700_000_003_000).toISOString(),
            },
          ],
          batchBoundaryIndex: 2,
          pendingOutOfTurnContent: true,
        })
        mockGet
          .mockResolvedValueOnce(
            detailWithTurns(
              [
                ...initialHistory,
                makeTurn("oc-1-user", "user", "p1", 2),
                {
                  id: "oc-1",
                  role: "assistant",
                  blocks: partialDiskBlocks,
                  timestamp: new Date(1_700_000_003_000).toISOString(),
                },
              ],
              { in_flight_user_turn_id: null }
            )
          )
          .mockResolvedValueOnce(
            detailWithTurns(
              [
                ...initialHistory,
                makeTurn("oc-1-user", "user", "p1", 2),
                {
                  id: "oc-1",
                  role: "assistant",
                  blocks: completeDiskBlocks,
                  timestamp: new Date(1_700_000_003_000).toISOString(),
                },
              ],
              { in_flight_user_turn_id: null }
            )
          )
      }

      // Sub-case A: partial streaming prefix without exit_code/is_error waits.
      makeLocalCase(
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "run",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: "step 1\nstep 2 done",
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "run",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: "step 1",
            is_error: false,
            exit_code: null,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "run",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: "step 1\nstep 2 done",
            is_error: false,
            exit_code: 0,
          },
        ]
      )
      let req = actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      await flush()
      expect(session()?.localTurns.map((t) => t.id)).toEqual([
        "opt-1",
        "live-42-1",
      ])
      await vi.advanceTimersByTimeAsync(500)
      await req
      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(session()?.localTurns).toEqual([])

      // Sub-case B: per-ID mismatch even when populatedToolResults both equal 1.
      makeLocalCase(
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "a",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: null,
            is_error: false,
          },
          {
            type: "tool_use",
            tool_use_id: "call_2",
            tool_name: "bash",
            input_preview: "b",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            output_preview: "ok",
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "a",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: null,
            is_error: false,
            exit_code: 0,
          },
          {
            type: "tool_use",
            tool_use_id: "call_2",
            tool_name: "bash",
            input_preview: "b",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            output_preview: null,
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "call_1",
            tool_name: "bash",
            input_preview: "a",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            output_preview: null,
            is_error: false,
            exit_code: 0,
          },
          {
            type: "tool_use",
            tool_use_id: "call_2",
            tool_name: "bash",
            input_preview: "b",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            output_preview: "ok",
            is_error: false,
          },
        ]
      )
      req = actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      await flush()
      expect(session()?.localTurns.map((t) => t.id)).toEqual([
        "opt-1",
        "live-42-1",
      ])
      await vi.advanceTimersByTimeAsync(500)
      await req
      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(session()?.localTurns).toEqual([])

      // Sub-case C: OpenCode running subagent with child tool calls must wait.
      makeLocalCase(
        [
          {
            type: "tool_use",
            tool_use_id: "task_1",
            tool_name: "Agent",
            input_preview: "inspect",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "task_1",
            output_preview: "done",
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "task_1",
            tool_name: "Agent",
            input_preview: "inspect",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "task_1",
            output_preview: null,
            is_error: false,
            agent_stats: {
              status: "running",
              tool_calls: [
                {
                  tool_name: "read",
                  input_preview: null,
                  output_preview: "x",
                  is_error: false,
                },
              ],
            },
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "task_1",
            tool_name: "Agent",
            input_preview: "inspect",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "task_1",
            output_preview: "done",
            is_error: false,
            agent_stats: {
              status: "completed",
              tool_calls: [
                {
                  tool_name: "read",
                  input_preview: null,
                  output_preview: "x",
                  is_error: false,
                },
              ],
            },
          },
        ]
      )
      req = actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      await flush()
      expect(session()?.localTurns.map((t) => t.id)).toEqual([
        "opt-1",
        "live-42-1",
      ])
      await vi.advanceTimersByTimeAsync(500)
      await req
      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(session()?.localTurns).toEqual([])

      // Sub-case D: empty-output and reformatted tools retire on first reload.
      makeLocalCase(
        [
          {
            type: "tool_use",
            tool_use_id: "empty_1",
            tool_name: "bash",
            input_preview: "true",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "empty_1",
            output_preview: null,
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "empty_1",
            tool_name: "bash",
            input_preview: "true",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "empty_1",
            output_preview: null,
            is_error: false,
          },
        ],
        []
      )
      await actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(session()?.localTurns).toEqual([])

      makeLocalCase(
        [
          {
            type: "tool_use",
            tool_use_id: "read_1",
            tool_name: "read",
            input_preview: "a.ts",
            status: "completed",
          },
          {
            type: "tool_result",
            tool_use_id: "read_1",
            output_preview: "raw file text",
            is_error: false,
          },
        ],
        [
          {
            type: "tool_use",
            tool_use_id: "read_1",
            tool_name: "read",
            input_preview: "a.ts",
            status: null,
          },
          {
            type: "tool_result",
            tool_use_id: "read_1",
            output_preview: '{"type":"read_output"}',
            is_error: false,
          },
        ],
        []
      )
      await actions().refetchDetail(CID, {
        preserveLive: true,
        retireLocalTurns: true,
      })
      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(session()?.localTurns).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("retires and reanchors Claude MCP prompt rounds matching /mcp:server:prompt against persisted /mcp__server__prompt", async () => {
    const cases: Array<[string, string]> = [
      ["/mcp:probe:greet world", "/mcp__probe__greet world"],
      ["/mcp:probe:greet \t ", "/mcp__probe__greet"],
      ["/mcp:my.server-1:do.it x", "/mcp__my_server-1__do.it x"],
      ["/mcp:caf\u{e9}:p", "/mcp__caf___p"],
      ["/mcp:\u{1F600}:p", "/mcp______p"],
      ["/mcp:srv:a:b c", "/mcp__srv__a:b c"],
      ["/mcp:probe:greet line1\nline2", "/mcp__probe__greet line1 line2"],
      [" /mcp:probe:greet x", "/mcp:probe:greet x"],
      ["/mcp:probe", "/mcp:probe"],
      ["/mcp::greet", "/mcp::greet"],
      ["/mcp:probe: x", "/mcp:probe: x"],
    ]
    for (const [input, expected] of cases) {
      expect(normalizePromptTextAndResources([input])).toEqual({
        text: expected,
        resources: [],
      })
      expect(
        getPromptDraftWireProjection({
          blocks: [{ type: "text", text: input }],
          displayText: input,
        })
      ).toEqual({ text: expected, resources: [] })
    }

    let resolveFirst: (detail: DbConversationDetail) => void = () => {}
    mockGet.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveFirst = resolve
        })
    )
    const initialHistory = [
      makeTurn("turn-0", "user", "first prompt", 0),
      makeTurn("turn-1", "assistant", "first reply", 1),
    ]
    seed({
      detail: detailWithTurns(initialHistory, {
        turns_offset: 0,
        turns_total: 2,
        prefix_hash: "cbf29ce484222325",
      }),
      localTurns: [
        makeTurn("opt-1", "user", "/mcp:probe:greet world", 2),
        makeTurn("live-42-1", "assistant", "hello world", 3),
      ],
      batchBoundaryIndex: 2,
      pendingOutOfTurnContent: true,
    })

    const firstRequest = actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    actions().appendOptimisticTurn(
      CID,
      makeTurn("opt-2", "user", "/mcp:my.server-1:do.it x", 4),
      "tok-2"
    )
    actions().completeTurn(CID, {
      id: "live-42-2",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      startedAt: 1_700_000_005_000,
    })

    const firstDiskTurns = [
      ...initialHistory,
      makeTurn("cc-1-user", "user", "/mcp__probe__greet world", 2),
      makeTurn("cc-1", "assistant", "hello world", 3),
      makeTurn("cc-bg-1", "assistant", "background update", 3.5),
      makeTurn("cc-2-user", "user", "/mcp__my_server-1__do.it x", 4),
    ]
    resolveFirst(
      detailWithTurns(firstDiskTurns, {
        turns_offset: 0,
        turns_total: 6,
        prefix_hash: "cbf29ce484222325",
        in_flight_user_turn_id: null,
      })
    )
    await firstRequest

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-2",
      "live-42-live-42-2",
    ])
    expect(session()?.batchBoundaryIndex).toBe(5)

    actions().markOutOfTurnContent(CID)
    mockGet.mockResolvedValueOnce(
      detailWithTurns(
        [...firstDiskTurns, makeTurn("cc-2", "assistant", "done", 5)],
        {
          turns_offset: 0,
          turns_total: 7,
          prefix_hash: "cbf29ce484222325",
          in_flight_user_turn_id: null,
        }
      )
    )

    await actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })

    expect(session()?.localTurns).toEqual([])
    expect(session()?.pendingOutOfTurnContent).toBe(false)
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "turn-0",
      "turn-1",
      "cc-1-user",
      "cc-1",
      "cc-bg-1",
      "cc-2-user",
      "cc-2",
    ])
  })
})
