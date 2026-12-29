import { describe, it, expect, vi } from "vitest"
import { adaptMessageTurn } from "./adapters/ai-elements-adapter"
import { getFolderConversation, getFolderConversationTurns } from "./api"
import { hydrateToolWindow, type ToolWindow } from "./compact-tool-history"
import type { MessageTurn } from "./types"

const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call }) }))

const labels = {
  attachedResources: "Files",
  toolCallFailed: "Failed",
  pageHandoffName: () => "Browser",
}

function sample(id: string | null): ToolWindow<{ turns: MessageTurn[] }> {
  return {
    turns: [
      {
        id: "turn-1",
        timestamp: "2026-10-12T02:00:00Z",
        role: "assistant",
        blocks: [
          { type: "text", text: "Tests are blocked. Check the build host." },
          {
            type: "tool_use",
            tool_use_id: id,
            tool_name: "Agent",
            input_preview: "{}",
          },
          {
            type: "tool_result",
            tool_use_id: id,
            output_preview: "Child report",
            is_error: false,
            agent_stats: { total_tokens: 94 },
          },
          { type: "text", text: "Summary" },
        ],
      },
    ],
    compact_tools_v1: [
      [
        0,
        2,
        ["Read", null, "", false, "Bash", "{}", null, true],
        [
          "thinking",
          "Reasoning",
          null,
          "tool_call",
          null,
          0,
          "text",
          "Child status",
          null,
          "tool_call",
          null,
          1,
        ],
      ],
    ],
  }
}

describe("windowed tool payloads", () => {
  it.each(["t0", null])(
    "keeps prose and counts, expands nested lists only when read (%s)",
    async (id) => {
      call.mockResolvedValueOnce(sample(id))
      const result = await getFolderConversation(5, { tailTurns: 120 })
      expect(call).toHaveBeenLastCalledWith("get_folder_conversation", {
        conversationId: 5,
        tailTurns: 120,
        compactTools: true,
      })
      expect(result).not.toHaveProperty("compact_tools_v1")
      const adapted = adaptMessageTurn(result.turns[0], labels)
      const part = adapted.content.find((item) => item.type === "tool-call")
      if (part?.type !== "tool-call" || !part.agentStats)
        throw new Error("Missing child")
      const stats = part.agentStats
      expect(stats.total_tokens).toBe(94)
      expect(
        adapted.content
          .filter((item) => item.type === "text")
          .map((p) => p.text)
      ).toEqual(["Tests are blocked. Check the build host.", "Summary"])
      expect(
        Object.getOwnPropertyDescriptor(stats, "timeline")?.get
      ).toBeTypeOf("function")
      expect(part.agentTranscript).toEqual([
        { type: "thinking", text: "Reasoning" },
        { type: "tool_call", childIndex: 0 },
        { type: "text", text: "Child status" },
        { type: "tool_call", childIndex: 1 },
      ])
      expect(
        Object.getOwnPropertyDescriptor(stats, "tool_calls")?.get
      ).toBeTypeOf("function")
      expect(stats.tool_calls).toEqual([
        { tool_name: "Read", output_preview: "", is_error: false },
        { tool_name: "Bash", input_preview: "{}", is_error: true },
      ])
      expect(part.agentTranscript).toBe(stats.timeline)
      expect(
        Object.getOwnPropertyDescriptor(stats, "timeline")?.get
      ).toBeUndefined()
    }
  )

  it("uses page-local coordinates and preserves live transcript precedence", async () => {
    const data = sample("a")
    const result = data.turns[0].blocks[2]
    if (result.type !== "tool_result") throw new Error("Missing block")
    result.agent_transcript = [{ type: "text", text: "Latest" }]
    call.mockResolvedValueOnce({ ...data, turns_offset: 42 })
    const page = await getFolderConversationTurns(7, 43, 1)
    expect(call).toHaveBeenLastCalledWith("get_folder_conversation_turns", {
      conversationId: 7,
      beforeIndex: 43,
      limit: 1,
      compactTools: true,
    })
    const adapted = adaptMessageTurn(page.turns[0], labels)
    const part = adapted.content.find((item) => item.type === "tool-call")
    if (part?.type !== "tool-call") throw new Error("Missing part")
    expect(part.agentTranscript).toBe(result.agent_transcript)
    expect(
      Object.getOwnPropertyDescriptor(part.agentStats!, "timeline")?.get
    ).toBeTypeOf("function")
    Object.freeze(part.agentStats)
    expect(part.agentStats?.timeline).toHaveLength(4)
    expect(
      JSON.parse(JSON.stringify(page)).turns[0].blocks[2].agent_stats.tool_calls
    ).toHaveLength(2)
  })

  it("leaves export requests and legacy responses untouched", async () => {
    const old = { turns: [] }
    call.mockResolvedValue(old)
    expect(await getFolderConversation(5)).toBe(old)
    expect(call).toHaveBeenLastCalledWith("get_folder_conversation", {
      conversationId: 5,
    })
    expect(await getFolderConversation(5, { fromIndex: 0 })).toBe(old)
  })

  it("rejects broken locations rather than binding a child to the wrong block", () => {
    const data = sample("t0")
    data.compact_tools_v1![0][1] = 0
    expect(() => hydrateToolWindow(data)).toThrow("Invalid compact tool window")
  })
})
