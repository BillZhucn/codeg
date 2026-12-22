import type {
  ConnectionState,
  LiveContentBlock,
} from "@/contexts/acp-connections-context"
import { toolStatusUnsettled } from "@/lib/tool-call-lifecycle"
import type { MotionPhase, MatrixPhase } from "./session-matrix-frames"

type PhaseSource = Pick<
  ConnectionState,
  "status" | "delegatedChildren" | "backgroundTasks" | "liveMessage"
>

/** Only inspect the current tail. A completed tool must not resurrect the
 * text preceding it, and nested assistant tokens are not parent output. */
function tailPhase(blocks: readonly LiveContentBlock[]): MotionPhase | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block.type === "tool_call") {
      if (toolStatusUnsettled(block.info.status)) return "tool"
      continue
    }
    if (i !== blocks.length - 1) break
    if (block.type === "thinking" || block.type === "text") {
      if (block.parentToolUseId) return "team"
      if (block.text) return block.type === "thinking" ? "think" : "write"
    }
    break
  }
  return null
}

export function connectionPhase(conn?: PhaseSource): MotionPhase | null {
  if (!conn || (conn.status !== "prompting" && conn.status !== "connected"))
    return null
  if (
    conn.delegatedChildren.length ||
    conn.backgroundTasks.some((task) => task.kind === "agent")
  )
    return "team"
  if (conn.status === "prompting" && conn.liveMessage) {
    const phase = tailPhase(conn.liveMessage.content)
    if (phase) return phase
  }
  return conn.backgroundTasks.some((task) => task.kind === "shell")
    ? "tool"
    : null
}

/** Waiting is a live overlay. Reading a result clears only the unchecked
 * flag. Neither that nor a child still running changes the saved status. */
export function sessionPhase(
  status: string,
  waiting: boolean,
  unchecked: boolean
): MatrixPhase {
  if (waiting) return "wait"
  if (status === "in_progress") return "running"
  if (status === "cancelled") return unchecked ? "failed" : "cancel"
  if (unchecked) return "unread"
  return status === "completed" ? "done" : "review"
}
