import type {
  AgentExecutionStats,
  AgentToolCall,
  AgentTranscriptEntry,
  MessageTurn,
} from "./types"

// Indices are local to the returned window. The optional side table travels
// with the response, so expanding work cannot read a different revision.
export type ToolWindow<T> = T & {
  compact_tools_v1?: [number, number, unknown[], unknown[]][]
}

function decodeCalls(flat: unknown[]): AgentToolCall[] {
  const calls: AgentToolCall[] = []
  for (let i = 0; i < flat.length; i += 4) {
    const name = flat[i],
      input = flat[i + 1],
      output = flat[i + 2],
      error = flat[i + 3]
    if (
      typeof name !== "string" ||
      (input !== null && typeof input !== "string") ||
      (output !== null && typeof output !== "string") ||
      typeof error !== "boolean"
    )
      throw new Error("Invalid compact tool call")
    calls.push({
      tool_name: name,
      ...(input === null ? {} : { input_preview: input }),
      ...(output === null ? {} : { output_preview: output }),
      is_error: error,
    })
  }
  return calls
}

function decodeTimeline(flat: unknown[]): AgentTranscriptEntry[] {
  const entries: AgentTranscriptEntry[] = []
  for (let i = 0; i < flat.length; i += 3) {
    const type = flat[i],
      text = flat[i + 1],
      index = flat[i + 2]
    if (
      type === "tool_call" &&
      typeof index === "number" &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      text === null
    ) {
      entries.push({ type, childIndex: index })
    } else if (
      (type === "text" || type === "thinking") &&
      typeof text === "string" &&
      index === null
    ) {
      entries.push({ type, text })
    } else {
      throw new Error("Invalid compact tool timeline")
    }
  }
  return entries
}

// The only references held by a reader belong to this single field, never
// to the response or the rest of the conversation. Drop flat on first use.
// Freezing a snapshot must not make it unreadable.
function defer<T>(
  stats: AgentExecutionStats,
  key: "tool_calls" | "timeline",
  flat: unknown[],
  decode: (values: unknown[]) => T[]
) {
  if (!flat.length) return
  let source: unknown[] | undefined = flat
  let value: T[] | undefined
  Object.defineProperty(stats, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (source) {
        value = decode(source)
        source = undefined
        if (Object.getOwnPropertyDescriptor(stats, key)?.configurable) {
          Object.defineProperty(stats, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          })
        }
      }
      return value
    },
  })
}

export function hydrateToolWindow<T extends { turns: MessageTurn[] }>(
  result: ToolWindow<T>
): T {
  const records = result.compact_tools_v1
  if (!records) return result
  for (const [row, column, calls, timeline] of records) {
    const block = result.turns[row]?.blocks[column]
    if (
      !Number.isSafeInteger(row) ||
      !Number.isSafeInteger(column) ||
      result.turns[row]?.role !== "assistant" ||
      block?.type !== "tool_result" ||
      !block.agent_stats ||
      !Array.isArray(calls) ||
      !Array.isArray(timeline) ||
      calls.length % 4 !== 0 ||
      timeline.length % 3 !== 0 ||
      "tool_calls" in block.agent_stats ||
      "timeline" in block.agent_stats
    )
      throw new Error("Invalid compact tool window")
    defer(block.agent_stats, "tool_calls", calls, decodeCalls)
    defer(block.agent_stats, "timeline", timeline, decodeTimeline)
  }
  delete result.compact_tools_v1
  return result
}
