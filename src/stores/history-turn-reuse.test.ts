import { afterEach, describe, expect, it, vi } from "vitest"
import { createMessageTurnAdapter } from "@/lib/adapters/ai-elements-adapter"
import { getFolderConversation } from "@/lib/api"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "./conversation-runtime-store"

vi.mock("@/lib/api", () => ({ getFolderConversation: vi.fn() }))

const cid = 42
const timestamp = "2026-12-01T00:00:00Z"

function turn(id: string): MessageTurn {
  return {
    id,
    role: "assistant",
    timestamp,
    blocks: [{ type: "text", text: id }],
  }
}

function history(): DbConversationDetail {
  const turns = [
    turn("a"),
    turn("b"),
    {
      ...turn("c"),
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t",
          tool_name: "bash",
          input_preview: "{}",
          meta: { approval: { pending: true } },
        },
        {
          type: "tool_result",
          tool_use_id: "t",
          output_preview: "ok",
          is_error: false,
          images: [{ data: "AAAA", mime_type: "image/png" }],
        },
      ],
    } satisfies MessageTurn,
    turn("d"),
  ]
  return {
    summary: {
      id: cid,
      folder_id: 1,
      title: null,
      title_locked: false,
      agent_type: "claude_code",
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "session",
      message_count: turns.length,
      child_count: 0,
      created_at: timestamp,
      updated_at: timestamp,
      pinned_at: null,
    },
    turns,
    turns_offset: 5,
    turns_total: 5 + turns.length,
    prefix_hash: "0123456789abcdef",
  }
}

async function refresh(detail: DbConversationDetail) {
  vi.mocked(getFolderConversation).mockResolvedValueOnce(detail)
  await useConversationRuntimeStore.getState().actions.refetchDetail(cid)
  const session = useConversationRuntimeStore
    .getState()
    .byConversationId.get(cid)
  if (!session?.detail || session.detailError) throw new Error("load failed")
  return session.detail
}

afterEach(() => {
  resetConversationRuntimeStore()
  vi.mocked(getFolderConversation).mockReset()
})

describe("history refresh", () => {
  it("keeps adapter hits for unchanged rows, including after an edit", async () => {
    const labels = {
      attachedResources: "attached",
      toolCallFailed: "failed",
      pageHandoffName: () => "",
    }
    const adapter = createMessageTurnAdapter()
    const adapt = () =>
      adapter.adapt(
        getTimelineTurns(cid).map((item) => item.turn),
        labels
      )
    const first = await refresh(history())
    const original = adapt()
    const wire = history()
    wire.transcript_watermark = 12
    const same = await refresh(wire)
    expect(same.turns).toBe(first.turns)
    expect(same.transcript_watermark).toBe(12)
    expect(wire.turns).not.toBe(first.turns)

    const edited = history()
    edited.turns[1].blocks = [{ type: "text", text: "edited" }]
    const updated = await refresh(edited)
    const rendered = adapt()
    expect(updated).toEqual(edited)
    expect(rendered[0]).toBe(original[0])
    expect(rendered[1]).not.toBe(original[1])
    expect(rendered[2]).toBe(original[2])
    expect(rendered[3]).toBe(original[3])
  })

  it("keeps every changed field even if ids and timestamps match", async () => {
    const original = await refresh(history())
    const changed = history()
    changed.turns[0].role = "user"
    changed.turns[1].usage = {
      input_tokens: 12,
      output_tokens: 5,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
    changed.turns[3].agent_message_id = "fork-here"
    const stats = await refresh(changed)
    expect(stats).toEqual(changed)
    expect(stats.turns[2]).toBe(original.turns[2])

    for (const change of ["approval", "result", "image"]) {
      const next = history()
      const [call, result] = next.turns[2].blocks
      if (call.type !== "tool_use" || result.type !== "tool_result") {
        throw new Error("expected a tool pair")
      }
      if (change === "approval") call.meta = { approval: { pending: false } }
      if (change === "result") result.output_preview = "no"
      if (change === "image")
        result.images = [{ data: "BBBB", mime_type: "image/png" }]
      const updated = await refresh(next)
      expect(updated.turns[2]).toBe(next.turns[2])
      expect(updated).toEqual(next)
      await refresh(history())
    }
  })

  it("never resurrects a removed suffix or reuses rows across a new prefix", async () => {
    const first = await refresh(history())
    const shorter = history()
    shorter.turns.splice(2)
    shorter.turns_total = 7
    const cut = await refresh(shorter)
    expect(cut.turns).toHaveLength(2)
    expect(cut.turns[0]).toBe(first.turns[0])
    const appended = await refresh(history())
    expect(appended.turns).toHaveLength(4)
    expect(appended.turns[0]).toBe(cut.turns[0])

    const compacted = history()
    compacted.prefix_hash = "0123456789abcdee"
    // A mismatch fetches the new tail before publishing the snapshot.
    vi.mocked(getFolderConversation).mockResolvedValueOnce(compacted)
    expect((await refresh(compacted)).turns).toBe(compacted.turns)
    const switched = history()
    switched.prefix_hash = compacted.prefix_hash
    switched.summary.external_id = "other"
    expect((await refresh(switched)).turns).toBe(switched.turns)
  })

  it("declines reuse for arbitrarily nested opaque metadata", async () => {
    function deepHistory() {
      const next = history()
      const call = next.turns[2].blocks[0]
      if (call.type !== "tool_use") throw new Error("expected a tool call")
      let meta: Record<string, unknown> = {}
      for (let i = 0; i < 100; i++) meta = { nested: meta }
      call.meta = meta
      return next
    }
    const previous = await refresh(deepHistory())
    const fresh = deepHistory()
    const updated = await refresh(fresh)
    expect(updated.turns[2]).toBe(fresh.turns[2])
    expect(updated.turns[3]).toBe(previous.turns[3])
  })
})
