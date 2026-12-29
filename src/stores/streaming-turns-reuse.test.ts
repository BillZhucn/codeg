import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  LiveContentBlock,
  LiveMessage,
  ToolCallInfo,
} from "@/contexts/acp-connections-context"
import {
  buildStreamingTurnsFromLiveMessage,
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "./conversation-runtime-store"

function bash(
  id: string,
  status: "in_progress" | "completed",
  output: string | null = null
): LiveContentBlock {
  const info: ToolCallInfo = {
    tool_call_id: id,
    title: "`pnpm test`",
    kind: "execute",
    status,
    content: output,
    raw_input: JSON.stringify({ command: "pnpm test" }),
    raw_output_chunks: [],
    raw_output_total_bytes: 0,
    locations: null,
    meta: { claudeCode: { toolName: "Bash" } },
    images: [],
  }
  return { type: "tool_call", info }
}

function message(content: LiveContentBlock[]): LiveMessage {
  return { id: "m1", role: "assistant", content, startedAt: 1_700_000_000_000 }
}

afterEach(() => {
  resetConversationRuntimeStore()
})

describe("buildStreamingTurnsFromLiveMessage — successive batches", () => {
  // Three rounds: words and a finished call each, then the round being written.
  const settled: LiveContentBlock[] = [
    { type: "text", text: "Running the first suite." },
    bash("t1", "completed", "1 passed"),
    { type: "text", text: "Now the second." },
    bash("t2", "completed", "2 passed"),
  ]

  it("hands back the rounds that did not change as the objects it built", () => {
    const first = buildStreamingTurnsFromLiveMessage(
      1,
      message([...settled, { type: "text", text: "And the" }])
    )
    const second = buildStreamingTurnsFromLiveMessage(
      1,
      message([...settled, { type: "text", text: "And the third." }])
    )
    expect(second.turns).toHaveLength(3)
    expect(second.turns[0]).toBe(first.turns[0])
    expect(second.turns[1]).toBe(first.turns[1])
    // The round being written is new, and reads as written.
    expect(second.turns[2]).not.toBe(first.turns[2])
    expect(second.turns[2]!.blocks).toEqual([
      { type: "text", text: "And the third." },
    ])
    expect(second.inProgressToolCallIds).toBe(first.inProgressToolCallIds)
  })

  it("hands back the whole list when nothing changed", () => {
    const content = [...settled, bash("t3", "in_progress", "running…")]
    const first = buildStreamingTurnsFromLiveMessage(1, message(content))
    const second = buildStreamingTurnsFromLiveMessage(1, message([...content]))
    expect(second.turns).toBe(first.turns)
    expect(second.inProgressToolCallIds).toBe(first.inProgressToolCallIds)
  })

  it("rebuilds a round once one of its calls lands", () => {
    const running = buildStreamingTurnsFromLiveMessage(
      1,
      message([...settled, bash("t3", "in_progress", "running…")])
    )
    const landed = buildStreamingTurnsFromLiveMessage(
      1,
      message([...settled, bash("t3", "completed", "3 passed")])
    )
    // The call joins the second round: no words came between the two calls.
    expect(landed.turns).toHaveLength(2)
    expect(landed.turns[0]).toBe(running.turns[0])
    expect(landed.turns[1]).not.toBe(running.turns[1])
    expect(landed.inProgressToolCallIds).not.toBe(running.inProgressToolCallIds)
    expect([...landed.inProgressToolCallIds]).toEqual([])
    const blocks = landed.turns[1]!.blocks
    expect(blocks[blocks.length - 1]).toMatchObject({
      type: "tool_result",
      output_preview: "3 passed",
    })
  })

  it("keeps each live message's rounds apart", () => {
    const content = [...settled]
    const first = buildStreamingTurnsFromLiveMessage(1, message(content))
    const other = buildStreamingTurnsFromLiveMessage(2, message(content))
    expect(other.turns[0]).not.toBe(first.turns[0])
    expect(other.turns[0]!.id).not.toBe(first.turns[0]!.id)
  })

  it.each(["text", "thinking"] as const)(
    "updates just the last %s block without revisiting tools",
    (type) => {
      let visits = 0
      const call = bash("running", "in_progress", "partial")
      if (call.type !== "tool_call") throw new Error("expected a tool call")
      const info = call.info
      const tool: LiveContentBlock = {
        type: "tool_call",
        get info() {
          visits++
          return info
        },
      }
      const start = type === "thinking" ? "" : "first"
      const prefix = [...settled, tool]
      const first = buildStreamingTurnsFromLiveMessage(
        1,
        message([...prefix, { type, text: start }])
      )
      expect(visits).toBeGreaterThan(0)
      visits = 0
      const second = buildStreamingTurnsFromLiveMessage(
        1,
        message([...prefix, { type, text: start + "more" }])
      )
      expect(visits).toBe(0)
      expect(second.turns[0]).toBe(first.turns[0])
      expect(second.inProgressToolCallIds).toBe(first.inProgressToolCallIds)
      expect([...second.inProgressToolCallIds]).toEqual(["running"])
      const original = first.turns[first.turns.length - 1].blocks
      const updated = second.turns[second.turns.length - 1].blocks
      expect(original[original.length - 1]).toEqual({ type, text: start })
      expect(updated[updated.length - 1]).toEqual({
        type,
        text: start + "more",
      })
    }
  )

  it("rebuilds a tool update in the same batch as a prose delta", () => {
    const before = buildStreamingTurnsFromLiveMessage(
      1,
      message([
        bash("t", "in_progress", "running"),
        { type: "text", text: "Answer" },
      ])
    )
    const after = buildStreamingTurnsFromLiveMessage(
      1,
      message([
        bash("t", "completed", "done"),
        { type: "text", text: "Answer." },
      ])
    )
    expect(before.turns).toHaveLength(1)
    expect(after.turns).toHaveLength(2)
    expect(after.turns[0].blocks[1]).toMatchObject({
      type: "tool_result",
      output_preview: "done",
    })
    expect(after.inProgressToolCallIds.size).toBe(0)
  })

  it("preserves the start of prose joined across a subagent interruption", () => {
    const prefix: LiveContentBlock[] = [
      { type: "text", text: "Hello " },
      { type: "thinking", parentToolUseId: "child", text: "private" },
    ]
    for (const text of ["wo", "world"]) {
      const { turns } = buildStreamingTurnsFromLiveMessage(
        1,
        message([...prefix, { type: "text", text }])
      )
      expect(turns[0].blocks).toEqual([{ type: "text", text: "Hello " + text }])
    }
  })

  it("rebuilds with stable earlier turns when WeakRef is unavailable", () => {
    vi.stubGlobal("WeakRef", undefined)
    try {
      const first = buildStreamingTurnsFromLiveMessage(
        1,
        message([...settled, { type: "text", text: "old" }])
      )
      const next = buildStreamingTurnsFromLiveMessage(
        1,
        message([...settled, { type: "text", text: "new" }])
      )
      expect(next.turns[0]).toBe(first.turns[0])
      expect(next.turns[2].blocks).toEqual([{ type: "text", text: "new" }])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("matches a fresh build after steering, snapshot rewrites and empty text", () => {
    const steer: LiveContentBlock = {
      type: "steering",
      id: "steer",
      text: "new task",
      createdAt: "2026-01-01T00:00:00Z",
    }
    const frames: LiveMessage[] = [
      message([...settled, steer, { type: "text", text: "new" }]),
      message([...settled, steer, { type: "text", text: "new reply" }]),
      message([...settled, steer, { type: "text", text: "" }]),
      message([...settled, steer, { type: "thinking", text: "" }]),
      message([{ type: "text", text: "after compaction" }]),
      { ...message([{ type: "text", text: "replacement" }]), startedAt: 100 },
    ]
    for (const frame of frames) {
      const actual = buildStreamingTurnsFromLiveMessage(1, frame)
      resetConversationRuntimeStore()
      expect(actual).toEqual(buildStreamingTurnsFromLiveMessage(1, frame))
    }
  })
})

describe("streaming build cache lifetime", () => {
  function stream(conversationId: number, id = "m1") {
    const live = { ...message([{ type: "text", text: "reply" }]), id }
    const actions = useConversationRuntimeStore.getState().actions
    actions.setLiveMessage(conversationId, live, true)
    const turn = getTimelineTurns(conversationId)[0].turn
    return { actions, live, turn }
  }

  it("releases a closed session's build without invalidating another live stream", () => {
    const closed = stream(1)
    const active = stream(11)
    closed.actions.removeConversation(1)

    expect(useConversationRuntimeStore.getState().byConversationId.has(1)).toBe(
      false
    )
    expect(
      buildStreamingTurnsFromLiveMessage(1, closed.live).turns[0]
    ).not.toBe(closed.turn)
    expect(buildStreamingTurnsFromLiveMessage(11, active.live).turns[0]).toBe(
      active.turn
    )
  })

  it("keeps the active build across unrelated session updates", () => {
    const active = stream(1)
    active.actions.setExternalId(1, "session-1")

    expect(getTimelineTurns(1)[0].turn).toBe(active.turn)
  })

  it("promotes the completed reply but retires its streaming-only cache", () => {
    const finished = stream(1)
    finished.actions.completeTurn(1)

    const session = useConversationRuntimeStore
      .getState()
      .byConversationId.get(1)
    expect(session?.localTurns[0]).toBe(finished.turn)
    expect(session?.liveMessage).toBeNull()
    expect(
      buildStreamingTurnsFromLiveMessage(1, finished.live).turns[0]
    ).not.toBe(finished.turn)
  })

  it("retires the previous message's build when a new live message takes over", () => {
    const previous = stream(1)
    const current = stream(1, "m2")

    expect(
      buildStreamingTurnsFromLiveMessage(1, previous.live).turns[0]
    ).not.toBe(previous.turn)
    expect(buildStreamingTurnsFromLiveMessage(1, current.live).turns[0]).toBe(
      current.turn
    )
  })

  it("clears builds on the public store reset", () => {
    const previous = stream(1)
    previous.actions.reset()

    expect(useConversationRuntimeStore.getState().byConversationId.size).toBe(0)
    expect(
      buildStreamingTurnsFromLiveMessage(1, previous.live).turns[0]
    ).not.toBe(previous.turn)
  })

  it("releases the old conversation's build when its session migrates", () => {
    const previous = stream(1)
    previous.actions.migrateConversation(1, 2)

    expect(useConversationRuntimeStore.getState().byConversationId.has(1)).toBe(
      false
    )
    expect(getTimelineTurns(2)[0].turn.id).toBe("live-2-m1")
    expect(
      buildStreamingTurnsFromLiveMessage(1, previous.live).turns[0]
    ).not.toBe(previous.turn)
  })
})
