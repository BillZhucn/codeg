// @vitest-environment node
import { it, expect } from "vitest"
import { hydrateToolWindow, type ToolWindow } from "./compact-tool-history"
import type { AgentToolCall, MessageTurn } from "./types"

type Page = ToolWindow<{ turns: MessageTurn[] }>
const MiB = 1024 * 1024

// Each page includes terminal text and a nested agent's mixed transcript.
// Exercise the decoder with long histories a page at a time. The byte
// target is the total legacy JSON read, not one giant retained object.
function fixture() {
  const calls: AgentToolCall[] = []
  const rows: unknown[] = []
  const mixed: unknown[] = []
  for (let i = 0; i < 500; i++) {
    const input = JSON.stringify({ file: "src/" + i + ".ts" })
    const output = "line " + i + " " + "x".repeat(1900)
    calls.push({
      tool_name: "Read",
      input_preview: input,
      output_preview: output,
      is_error: false,
    })
    rows.push("Read", input, output, false)
    mixed.push("tool_call", null, i, "text", "checked " + i, null)
  }
  const make = (compact: boolean) => {
    const wire: Page = {
      turns: [
        {
          id: "reply",
          role: "assistant",
          timestamp: "2026-12-25T10:20:00Z",
          blocks: [
            { type: "text", text: "Please check the intermediate result." },
            {
              type: "tool_result",
              tool_use_id: "t",
              is_error: false,
              output_preview: "500 files",
              agent_stats: {
                total_tool_use_count: 500,
                ...(compact
                  ? {}
                  : {
                      tool_calls: calls,
                      timeline: calls.flatMap((_, i) => [
                        { type: "tool_call" as const, childIndex: i },
                        { type: "text" as const, text: "checked " + i },
                      ]),
                    }),
              },
            },
            { type: "text", text: "Finished." },
          ],
        },
      ],
    }
    if (compact) wire.compact_tools_v1 = [[0, 1, rows, mixed]]
    return JSON.stringify(wire)
  }
  return [make(false), make(true)]
}

it.skipIf(process.env.CODEG_HISTORY_BENCH !== "1")(
  "measures cold and fully expanded pages without writing transcripts",
  () => {
    const wire = fixture()
    const sizes = wire.map((s) => Buffer.byteLength(s))
    expect(sizes[1]).toBeLessThan(sizes[0])
    expect(hydrateToolWindow(JSON.parse(wire[1]))).toEqual(JSON.parse(wire[0]))
    for (const total of [1, 10, 100, 400]) {
      const pages = Math.max(1, Math.round((total * MiB) / sizes[0]))
      const times = [[], [], [], []] as number[][]
      for (let i = 0; i < pages; i++) {
        for (const variant of i % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now()
          const page: Page = variant
            ? hydrateToolWindow(JSON.parse(wire[1]))
            : JSON.parse(wire[0])
          const block = page.turns[0].blocks[1]
          if (
            block.type !== "tool_result" ||
            block.agent_stats?.total_tool_use_count !== 500
          )
            throw new Error("Missing summary")
          times[variant].push(performance.now() - start)
          const stats = block.agent_stats
          if (
            stats.timeline?.length !== 1000 ||
            stats.tool_calls?.[499]?.output_preview !==
              "line 499 " + "x".repeat(1900)
          )
            throw new Error("Incomplete expanded data")
          times[2 + variant].push(performance.now() - start)
        }
      }
      const ms = times.map((series) =>
        Number(series.reduce((a, b) => a + b, 0).toFixed(2))
      )
      console.log(
        "PAGE_REPLAY",
        JSON.stringify({
          targetMiB: total,
          pages,
          bytes: sizes.map((n) => n * pages),
          summaryMs: ms.slice(0, 2),
          expandedTotalMs: ms.slice(2),
        })
      )
    }
  },
  60000
)
