/**
 * Google Antigravity re-encodes uploaded prompt images as JPEG on disk while
 * live client turns and viewer echoes retain the original MIME type and bytes.
 *
 * These tests pin agent-aware matching in `conversation-runtime-store`:
 * - `APPEND_VIEWER_USER_TURN` trailing-user dedup tolerates re-encoded images
 *   for `antigravity`, while staying byte-strict for other agents.
 * - `collectSteeredPersistedCopyIds` suppresses a re-encoded persisted copy of
 *   an image-bearing mid-turn steer for `antigravity` (bounded by timestamp),
 *   while keeping other agents byte-strict.
 * - Out-of-turn reload (`retireLocalTurns: true`) retires a promoted
 *   Antigravity image round against its re-encoded persisted copy.
 * - Unseen turn-end resync (`holdsUnseenTurnReply`) recognizes an Antigravity
 *   re-encoded image prompt when `batchBoundaryIndex` is null.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LiveMessage } from "@/contexts/acp-connections-context"
import type {
  AgentType,
  ContentBlock,
  DbConversationDetail,
  MessageTurn,
} from "@/lib/types"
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

const CID = 177
const SESSION = "agy-sess-177"
const T0 = Date.parse("2026-12-24T21:00:00.000Z")
const iso = (offsetSec: number) => new Date(T0 + offsetSec * 1000).toISOString()

function imageBlock(mimeType: string, data: string): ContentBlock {
  return { type: "image", mime_type: mimeType, data, uri: null }
}

function userTurn(
  id: string,
  blocks: ContentBlock[],
  offsetSec = 0
): MessageTurn {
  return { id, role: "user", blocks, timestamp: iso(offsetSec) }
}

function assistantTurn(id: string, text: string, offsetSec = 1): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [{ type: "text", text }],
    timestamp: iso(offsetSec),
  }
}

function makeDetail(
  agentType: AgentType,
  turns: MessageTurn[],
  inFlightUserTurnId: string | null = null,
  syntheticTimestampTurnIds?: string[]
): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: agentType,
      title: null,
      title_locked: false,
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: SESSION,
      message_count: turns.length,
      child_count: 0,
      created_at: iso(-10),
      updated_at: iso(10),
      pinned_at: null,
    },
    turns,
    session_stats: null,
    transcript_watermark: null,
    ...(syntheticTimestampTurnIds
      ? { synthetic_timestamp_turn_ids: syntheticTimestampTurnIds }
      : {}),
    in_flight_user_turn_id: inFlightUserTurnId,
    turns_offset: 0,
    turns_total: turns.length,
    assistant_turns_before_offset: 0,
    prefix_hash: null,
    uncovered_prefix_max_ts: null,
  }
}

function seed(overrides: Partial<ConversationRuntimeSession> = {}): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: SESSION,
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

const session = () =>
  useConversationRuntimeStore.getState().byConversationId.get(CID)
const actions = () => useConversationRuntimeStore.getState().actions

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

describe("APPEND_VIEWER_USER_TURN trailing-user dedup", () => {
  it("deduplicates re-encoded trailing image prompt for antigravity", () => {
    seed({
      detail: makeDetail("antigravity", [
        userTurn(
          "agy-0-user",
          [
            { type: "text", text: "looks like a bug" },
            imageBlock("image/jpeg", "JPEG_1"),
            imageBlock("image/jpeg", "JPEG_2"),
          ],
          1
        ),
      ]),
    })

    actions().appendViewerUserTurn(
      CID,
      userTurn(
        "msg-live",
        [
          { type: "text", text: "looks like a bug" },
          imageBlock("image/png", "PNG_1"),
          imageBlock("image/png", "PNG_2"),
        ],
        2
      )
    )

    expect(session()?.optimisticTurns).toEqual([])
    expect(getTimelineTurns(CID).map((t) => t.turn.id)).toEqual(["agy-0-user"])
  })

  it("keeps byte-strict matching for claude_code", () => {
    seed({
      detail: makeDetail("claude_code", [
        userTurn(
          "turn-0",
          [
            { type: "text", text: "looks like a bug" },
            imageBlock("image/jpeg", "JPEG_1"),
          ],
          1
        ),
      ]),
    })

    actions().appendViewerUserTurn(
      CID,
      userTurn(
        "msg-live",
        [
          { type: "text", text: "looks like a bug" },
          imageBlock("image/png", "PNG_1"),
        ],
        2
      )
    )

    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["msg-live"])
  })

  it("does not deduplicate antigravity when image count differs", () => {
    seed({
      detail: makeDetail("antigravity", [
        userTurn(
          "agy-0-user",
          [
            { type: "text", text: "looks like a bug" },
            imageBlock("image/jpeg", "JPEG_1"),
          ],
          1
        ),
      ]),
    })

    actions().appendViewerUserTurn(
      CID,
      userTurn(
        "msg-live",
        [
          { type: "text", text: "looks like a bug" },
          imageBlock("image/png", "PNG_1"),
          imageBlock("image/png", "PNG_2"),
        ],
        2
      )
    )

    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual(["msg-live"])
  })
})

describe("steered mid-turn image suppression", () => {
  function steeredLiveMessage(createdAtOffsetSec: number): LiveMessage {
    return {
      id: "lm-1",
      role: "assistant",
      startedAt: T0,
      content: [
        { type: "text", text: "first half" },
        {
          type: "steering",
          noteId: "n-1",
          text: "also check this",
          blocks: [
            { type: "text", text: "also check this" },
            imageBlock("image/png", "PNG_STEER"),
          ],
          createdAt: iso(createdAtOffsetSec),
        },
        { type: "text", text: "second half" },
      ],
    }
  }

  it("hides re-encoded persisted mid-turn image steer for antigravity while honoring timestamp gate", () => {
    seed({
      detail: makeDetail(
        "antigravity",
        [
          // Earlier round with identical caption + 1 image predating steer time: must stay visible.
          userTurn(
            "agy-0-user",
            [
              { type: "text", text: "also check this" },
              imageBlock("image/jpeg", "JPEG_OLD"),
            ],
            -10
          ),
          assistantTurn("agy-0", "old reply", -5),
          userTurn("agy-2-user", [{ type: "text", text: "main prompt" }], 0),
          assistantTurn("agy-1", "first half", 1),
          userTurn(
            "agy-4-user",
            [
              { type: "text", text: "also check this" },
              imageBlock("image/jpeg", "JPEG_STEER"),
            ],
            12
          ),
        ],
        "agy-2-user"
      ),
      liveMessage: steeredLiveMessage(10),
    })

    const ids = getTimelineTurns(CID).map((t) => t.turn.id)
    expect(ids).toContain("agy-0-user")
    expect(ids).not.toContain("agy-4-user")
  })

  it("does not hide a synthetic-timestamped older re-encoded image turn during mid-turn steer", () => {
    seed({
      detail: makeDetail(
        "antigravity",
        [
          userTurn(
            "agy-0-user",
            [
              { type: "text", text: "also check this" },
              imageBlock("image/jpeg", "JPEG_OLD"),
            ],
            // Synthetic `Utc::now()` fallback puts an earlier round >= steer time.
            15
          ),
          assistantTurn("agy-0", "old reply", 15),
          userTurn("agy-2-user", [{ type: "text", text: "main prompt" }], 0),
          assistantTurn("agy-1", "first half", 1),
        ],
        "agy-2-user",
        ["agy-0-user"]
      ),
      liveMessage: steeredLiveMessage(10),
    })

    const ids = getTimelineTurns(CID).map((t) => t.turn.id)
    expect(ids).toContain("agy-0-user")
  })

  it("does not hide mismatched image bytes for claude_code mid-turn steer", () => {
    seed({
      detail: makeDetail(
        "claude_code",
        [
          userTurn("u0", [{ type: "text", text: "main prompt" }], 0),
          assistantTurn("a0", "first half", 1),
          userTurn(
            "u1",
            [
              { type: "text", text: "also check this" },
              imageBlock("image/jpeg", "JPEG_STEER"),
            ],
            12
          ),
        ],
        "u0"
      ),
      liveMessage: steeredLiveMessage(10),
    })

    expect(getTimelineTurns(CID).map((t) => t.turn.id)).toContain("u1")
  })
})

describe("out-of-turn reload retirement", () => {
  it("retires a promoted antigravity image round against its re-encoded persisted copy", async () => {
    const initialHistory = [
      userTurn("agy-0-user", [{ type: "text", text: "first" }], 0),
      assistantTurn("agy-0", "first reply", 1),
    ]
    const promotedRound = [
      // Optimistic draft emits [image..., text].
      userTurn(
        "opt-1",
        [
          imageBlock("image/png", "PNG_1"),
          { type: "text", text: "look at this" },
        ],
        2
      ),
      assistantTurn("live-177-1", "done", 3),
    ]
    const diskTurns = [
      ...initialHistory,
      // Parser emits [text, image...] with re-encoded JPEG bytes.
      userTurn(
        "agy-2-user",
        [
          { type: "text", text: "look at this" },
          imageBlock("image/jpeg", "JPEG_1"),
        ],
        2
      ),
      assistantTurn("agy-1", "done", 3),
    ]

    seed({
      detail: makeDetail("antigravity", initialHistory),
      localTurns: promotedRound,
      pendingOutOfTurnContent: true,
      historyAssistantBaseline: 1,
      batchBoundaryIndex: 2,
      batchBoundaryPrefixHash: "prev-hash",
    })
    mockGet.mockResolvedValue(makeDetail("antigravity", diskTurns))

    actions().refetchDetail(CID, {
      preserveLive: true,
      retireLocalTurns: true,
    })
    await flush()

    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((entry) => entry.turn.id)).toEqual([
      "agy-0-user",
      "agy-0",
      "agy-2-user",
      "agy-1",
    ])
  })
})

describe("unseen turn-end resync", () => {
  it("recognizes an antigravity re-encoded image prompt when batchBoundaryIndex is null", async () => {
    vi.useFakeTimers()
    seed({
      optimisticTurns: [
        userTurn(
          "opt-u1",
          [
            imageBlock("image/png", "PNG_1"),
            { type: "text", text: "fix scroll bug" },
          ],
          0
        ),
      ],
      liveMessage: {
        id: "lm-1",
        role: "assistant",
        content: [{ type: "text", text: "Partial reply" }],
        startedAt: T0,
      },
      syncState: "awaiting_persist",
      activeTurnToken: "tok-1",
      batchBoundaryIndex: null,
      historyAssistantBaseline: null,
    })
    mockGet.mockResolvedValue(
      makeDetail("antigravity", [
        userTurn(
          "agy-0-user",
          [
            { type: "text", text: "fix scroll bug" },
            imageBlock("image/jpeg", "JPEG_1"),
          ],
          1
        ),
        assistantTurn("agy-0", "Complete persisted reply", 2),
      ])
    )

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((t) => t.turn.id)).toEqual([
      "agy-0-user",
      "agy-0",
    ])
  })

  it("recognizes an image-only antigravity prompt whose optimistic copy carries a placeholder", async () => {
    vi.useFakeTimers()
    seed({
      optimisticTurns: [
        {
          id: "opt-u2",
          role: "user",
          blocks: [
            imageBlock("image/png", "PNG_ONLY"),
            { type: "text", text: "Attached 1 attachment" },
          ],
          wire_prompt_text: "",
          timestamp: iso(0),
        },
      ],
      liveMessage: {
        id: "lm-2",
        role: "assistant",
        content: [{ type: "text", text: "Partial reply" }],
        startedAt: T0,
      },
      syncState: "awaiting_persist",
      activeTurnToken: "tok-2",
      batchBoundaryIndex: null,
      historyAssistantBaseline: null,
    })
    mockGet.mockResolvedValue(
      makeDetail("antigravity", [
        userTurn("agy-0-user", [imageBlock("image/jpeg", "JPEG_ONLY")], 1),
        assistantTurn("agy-0", "Complete image-only reply", 2),
      ])
    )

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((t) => t.turn.id)).toEqual([
      "agy-0-user",
      "agy-0",
    ])
  })

  it("does not accept an older re-encoded image round when batchBoundaryIndex is null", async () => {
    vi.useFakeTimers()
    seed({
      optimisticTurns: [
        {
          id: "opt-u3",
          role: "user",
          blocks: [
            imageBlock("image/png", "PNG_NEW"),
            { type: "text", text: "Attached 1 attachment" },
          ],
          wire_prompt_text: "",
          timestamp: iso(0),
        },
      ],
      liveMessage: {
        id: "lm-3",
        role: "assistant",
        content: [{ type: "text", text: "New partial reply" }],
        startedAt: T0,
      },
      syncState: "awaiting_persist",
      activeTurnToken: "tok-3",
      batchBoundaryIndex: null,
      historyAssistantBaseline: null,
    })
    mockGet
      .mockResolvedValueOnce(
        makeDetail("antigravity", [
          userTurn("agy-0-user", [imageBlock("image/jpeg", "JPEG_OLD")], -10),
          assistantTurn("agy-0", "Old reply", -5),
        ])
      )
      .mockResolvedValueOnce(
        makeDetail("antigravity", [
          userTurn("agy-0-user", [imageBlock("image/jpeg", "JPEG_OLD")], -10),
          assistantTurn("agy-0", "Old reply", -5),
          userTurn("agy-2-user", [imageBlock("image/jpeg", "JPEG_NEW")], 1),
          assistantTurn("agy-1", "New persisted reply", 2),
        ])
      )

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    // Still showing the promoted round — the older image round must not replace it.
    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-u3",
      "live-177-lm-3",
    ])

    await vi.advanceTimersByTimeAsync(500)
    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(getTimelineTurns(CID).map((t) => t.turn.id)).toEqual([
      "agy-0-user",
      "agy-0",
      "agy-2-user",
      "agy-1",
    ])
  })

  it("fails closed when a relaxed image round lacks a parseable timestamp", async () => {
    vi.useFakeTimers()
    seed({
      optimisticTurns: [
        {
          id: "opt-u4",
          role: "user",
          blocks: [
            imageBlock("image/png", "PNG_NEW"),
            { type: "text", text: "Attached 1 attachment" },
          ],
          wire_prompt_text: "",
          timestamp: iso(0),
        },
      ],
      liveMessage: {
        id: "lm-4",
        role: "assistant",
        content: [{ type: "text", text: "New partial reply" }],
        startedAt: T0,
      },
      syncState: "awaiting_persist",
      activeTurnToken: "tok-4",
      batchBoundaryIndex: null,
      historyAssistantBaseline: null,
    })
    mockGet.mockResolvedValue(
      makeDetail("antigravity", [
        {
          id: "agy-0-user",
          role: "user",
          blocks: [imageBlock("image/jpeg", "JPEG_UNKNOWN_TS")],
          timestamp: "",
        },
        assistantTurn("agy-0", "Old reply", -5),
      ])
    )

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-u4",
      "live-177-lm-4",
    ])
  })

  it("fails closed when a relaxed image round carries a synthetic timestamp", async () => {
    vi.useFakeTimers()
    seed({
      optimisticTurns: [
        {
          id: "opt-u5",
          role: "user",
          blocks: [
            imageBlock("image/png", "PNG_NEW"),
            { type: "text", text: "Attached 1 attachment" },
          ],
          wire_prompt_text: "",
          timestamp: iso(0),
        },
      ],
      liveMessage: {
        id: "lm-5",
        role: "assistant",
        content: [{ type: "text", text: "New partial reply" }],
        startedAt: T0,
      },
      syncState: "awaiting_persist",
      activeTurnToken: "tok-5",
      batchBoundaryIndex: null,
      historyAssistantBaseline: null,
    })
    mockGet.mockResolvedValue(
      makeDetail(
        "antigravity",
        [
          userTurn("agy-0-user", [imageBlock("image/jpeg", "JPEG_OLD")], 5),
          assistantTurn("agy-0", "Old reply", 5),
        ],
        null,
        ["agy-0-user"]
      )
    )

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(session()?.localTurns.map((t) => t.id)).toEqual([
      "opt-u5",
      "live-177-lm-5",
    ])
  })
})
