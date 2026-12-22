import { toolStepKind } from "@/lib/activity/describe-tool-call"
import { extractJsonField, tryParseJson } from "@/lib/activity/json"
import type {
  AdaptedContentPart,
  AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"
import {
  isAsyncLaunchAckText,
  parseBackgroundTaskMarker,
} from "@/lib/background-agent"
import { parseResumeTaskId } from "@/lib/codeg-mcp-tool"
import {
  isShellToolName,
  parseCodexExternalSessionsFromMeta,
  resolveCodexExternalSessions,
} from "@/lib/codex-external-session"
import {
  classifyCollabOp,
  classifyCollabStatus,
  isCodexCollabInput,
  isCodexThreadId,
  mergeCollabAgentStatus,
  parseCollabToolInput,
  shortAgentId,
} from "@/lib/collab-tool"
import {
  isCodeModeDelegationCall,
  isDelegateToAgentToolName,
  isRefusedResume,
  parseDelegateTaskId,
  parseDelegationMeta,
} from "@/lib/delegation-card"
import {
  normalizeToolName,
  PARENT_TOOL_CALL_META_KEY,
} from "@/lib/tool-call-normalization"
import { fileNameOf, normalizeSlashPath } from "@/lib/file-path-display"
import type { DelegationCardSource } from "@/hooks/use-delegation-card-model"
import type { AgentType, DbConversationSummary, MessageTurn } from "@/lib/types"

export type SubAgentDisplayStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "launched"
  | "unknown"

/**
 * A native sub-agent that ran in its own standalone session on disk
 * (Codex `spawn_agent` / `collab_agent`, Antigravity `invoke_subagent` /
 * `run_workflow`, Grok `spawn_subagent`), viewable via `SubagentSessionDialog`.
 */
export interface AgentSessionSubAgentItem {
  kind: "agentSession"
  key: string
  parentToolUseId: string
  agentType: AgentType
  sessionId: string
  subagentType: string | null
  description: string | null
  prompt: string | null
  status: SubAgentDisplayStatus
  live: boolean
}

/**
 * A native sub-agent whose work is embedded inline on its tool call rather
 * than in a standalone child session file (e.g. Claude Code `Agent` / `Task`,
 * Cursor `task`, OpenCode `subagent`), viewable via
 * `InlineSubagentSessionDialog`.
 */
export interface InlineSubAgentItem {
  kind: "inlineAgent"
  key: string
  parentToolUseId: string
  agentType: AgentType
  subagentType: string | null
  description: string | null
  prompt: string | null
  status: SubAgentDisplayStatus
  /** Null when read from the unloaded history outline above the window. */
  part: AdaptedToolCallPart | null
  /** User turn id that owns this call when outlined above the window. */
  turnId?: string | null
  /** Global turn index of the owning user turn when outlined above the window. */
  turnIndex?: number | null
}

/**
 * Unified descriptor for every kind of sub-agent a session can run:
 * - `DelegationCardSource` (`codeg-mcp` `delegate_to_agent` / `resume_delegation`)
 * - `AgentSessionSubAgentItem` (standalone session on disk: Codex, agy, Grok)
 * - `InlineSubAgentItem` (inline transcript: Claude Code, Cursor, OpenCode…)
 */
export type SessionSubAgentItem =
  | DelegationCardSource
  | AgentSessionSubAgentItem
  | InlineSubAgentItem

export const EMPTY_SUB_AGENT_ITEMS: readonly SessionSubAgentItem[] = []

export function isDelegationSubAgent(
  item: SessionSubAgentItem
): item is DelegationCardSource {
  return !("kind" in item)
}

export function subAgentItemKey(item: SessionSubAgentItem): string {
  return isDelegationSubAgent(item) ? item.parentToolUseId : item.key
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return a == null && b == null
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

function sameInlinePart(
  a: AdaptedToolCallPart | null,
  b: AdaptedToolCallPart | null
): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  return (
    a.toolCallId === b.toolCallId &&
    a.toolName === b.toolName &&
    a.state === b.state &&
    (a.input ?? null) === (b.input ?? null) &&
    (a.output ?? null) === (b.output ?? null) &&
    (a.errorText ?? null) === (b.errorText ?? null) &&
    sameJsonValue(a.agentStats, b.agentStats) &&
    sameJsonValue(a.agentTranscript, b.agentTranscript) &&
    sameJsonValue(a.meta, b.meta)
  )
}

export function sameSubAgentItem(
  a: SessionSubAgentItem,
  b: SessionSubAgentItem
): boolean {
  if (a === b) return true
  if (isDelegationSubAgent(a)) {
    if (!isDelegationSubAgent(b)) return false
    return (
      a.parentToolUseId === b.parentToolUseId &&
      (a.taskIdHint ?? null) === (b.taskIdHint ?? null) &&
      (a.input ?? null) === (b.input ?? null) &&
      (a.output ?? null) === (b.output ?? null) &&
      (a.errorText ?? null) === (b.errorText ?? null) &&
      a.state === b.state &&
      sameJsonValue(a.meta, b.meta)
    )
  }
  if (isDelegationSubAgent(b) || a.kind !== b.kind) return false
  if (a.kind === "agentSession" && b.kind === "agentSession") {
    return (
      a.key === b.key &&
      a.parentToolUseId === b.parentToolUseId &&
      a.agentType === b.agentType &&
      a.sessionId === b.sessionId &&
      a.subagentType === b.subagentType &&
      a.description === b.description &&
      a.prompt === b.prompt &&
      a.status === b.status &&
      a.live === b.live
    )
  }
  if (a.kind === "inlineAgent" && b.kind === "inlineAgent") {
    return (
      a.key === b.key &&
      a.parentToolUseId === b.parentToolUseId &&
      a.agentType === b.agentType &&
      a.subagentType === b.subagentType &&
      a.description === b.description &&
      a.prompt === b.prompt &&
      a.status === b.status &&
      (a.turnId ?? null) === (b.turnId ?? null) &&
      (a.turnIndex ?? null) === (b.turnIndex ?? null) &&
      sameInlinePart(a.part, b.part)
    )
  }
  return false
}

interface WorkflowAgentMetaEntry {
  childSessionId: string
  role: string | null
  subagentType: string | null
}

function parseAntigravityWorkflowAgents(
  meta: Record<string, unknown> | null | undefined
): WorkflowAgentMetaEntry[] {
  if (!meta || typeof meta !== "object") return []
  const raw = meta.antigravityWorkflowAgents
  if (!Array.isArray(raw)) return []
  const out: WorkflowAgentMetaEntry[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const childSessionId = asText(obj.childSessionId)
    if (!childSessionId || seen.has(childSessionId)) continue
    seen.add(childSessionId)
    out.push({
      childSessionId,
      role: asText(obj.role),
      subagentType: asText(obj.subagentType),
    })
  }
  return out
}

function parseChildSessionFromMeta(
  meta: Record<string, unknown> | null | undefined,
  statsChildSessionId: string | null | undefined,
  codexAgentId: string | null
): { sessionId: string; agentType: AgentType } | null {
  const childOf = (key: string): string | null => {
    const raw = meta?.[key]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    return asText((raw as Record<string, unknown>).childSessionId)
  }
  const antigravity = childOf("antigravitySubagent")
  if (antigravity) return { sessionId: antigravity, agentType: "antigravity" }
  const grok = childOf("grokSubagentSession")
  if (grok) return { sessionId: grok, agentType: "grok" }
  const statsId = asText(statsChildSessionId)
  if (statsId) return { sessionId: statsId, agentType: "grok" }
  if (codexAgentId && isCodexThreadId(codexAgentId)) {
    return { sessionId: codexAgentId, agentType: "codex" }
  }
  const codexExternal = parseCodexExternalSessionsFromMeta(meta)[0]
  if (codexExternal) {
    return { sessionId: codexExternal.sessionId, agentType: "codex" }
  }
  return null
}

function extractCommandDescription(
  rawInput: string | null | undefined
): string | null {
  if (!rawInput) return null
  const parsed = tryParseJson(rawInput)
  return (
    asText(parsed?.description) ??
    asText(parsed?.toolSummary) ??
    asText(extractJsonField(rawInput, "description")) ??
    asText(extractJsonField(rawInput, "toolSummary"))
  )
}

function parseAgentFields(rawInput: string | null | undefined): {
  parsed: Record<string, unknown> | null
  subagentType: string | null
  description: string | null
  prompt: string | null
  codexLaunch: boolean
  codexState: string | null
  agentId: string | null
} {
  const parsed = rawInput ? tryParseJson(rawInput) : null
  const subagentType =
    asText(parsed?.subagent_type) ??
    asText(parsed?.agent_type) ??
    asText(parsed?.TypeName) ??
    asText(parsed?.subagentType) ??
    asText((parsed?.subagentType as { case?: unknown } | undefined)?.case) ??
    (rawInput ? asText(extractJsonField(rawInput, "subagent_type")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "agent_type")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "TypeName")) : null)
  const description =
    asText(parsed?.description) ??
    asText(parsed?.Description) ??
    asText(parsed?.Role) ??
    (rawInput ? asText(extractJsonField(rawInput, "description")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "Description")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "Role")) : null)
  const prompt =
    asText(parsed?.prompt) ??
    asText(parsed?.Prompt) ??
    (rawInput ? asText(extractJsonField(rawInput, "prompt")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "Prompt")) : null)
  const codexLaunch = parsed?.__codegCodexSubagentLaunch === true
  const codexState = asText(parsed?.__codegCodexSubagentState)
  const agentId =
    asText(parsed?.agent_id) ??
    (rawInput ? asText(extractJsonField(rawInput, "agent_id")) : null)
  return {
    parsed,
    subagentType,
    description,
    prompt,
    codexLaunch,
    codexState,
    agentId,
  }
}

function deriveAgentPartStatus(
  part: AdaptedToolCallPart,
  fields: ReturnType<typeof parseAgentFields>,
  runningBackgroundAgents?: ReadonlySet<string>
): { status: SubAgentDisplayStatus; live: boolean } {
  const isRunning =
    part.state === "input-available" || part.state === "input-streaming"
  const isError = part.state === "output-error"
  const bg = parseBackgroundTaskMarker(part.output)
  const hasGrokProgress =
    part.meta != null &&
    typeof part.meta === "object" &&
    part.meta.grokSubagentProgress != null
  const liveBg =
    (bg === null &&
      part.state === "output-available" &&
      isAsyncLaunchAckText(part.output)) ||
    (bg !== null &&
      bg.status == null &&
      (hasGrokProgress ||
        Boolean(runningBackgroundAgents?.has(part.toolCallId))))

  if (isRunning || liveBg) {
    return { status: "running", live: true }
  }
  if (isError) {
    return { status: "failed", live: false }
  }
  if (bg !== null) {
    if (bg.status == null) return { status: "launched", live: false }
    if (bg.status === "completed") return { status: "completed", live: false }
    if (bg.status === "cancelled" || bg.status === "canceled") {
      return { status: "cancelled", live: false }
    }
    return { status: "failed", live: false }
  }
  if (fields.codexLaunch) {
    if (fields.codexState === "completed") {
      return { status: "completed", live: false }
    }
    if (fields.codexState === "interrupted") {
      return { status: "cancelled", live: false }
    }
    return { status: "launched", live: false }
  }
  return { status: "completed", live: false }
}

function collabStatusToDisplay(raw: string | null): {
  status: SubAgentDisplayStatus
  live: boolean
} {
  const kind = classifyCollabStatus(raw)
  switch (kind) {
    case "pending":
    case "running":
      return { status: "running", live: true }
    case "completed":
    case "closed":
      return { status: "completed", live: false }
    case "interrupted":
      return { status: "cancelled", live: false }
    case "failed":
    case "notFound":
      return { status: "failed", live: false }
    default:
      return { status: "unknown", live: false }
  }
}

interface CollabThreadRecord {
  threadId: string
  toolCallId: string
  prompt: string | null
  statuses: (string | null)[]
  latestMessage: string | null
  unsettledCall: boolean
}

function collectParts(
  parts: readonly AdaptedContentPart[],
  agentType: AgentType,
  runningBackgroundAgents: ReadonlySet<string> | undefined,
  out: SessionSubAgentItem[],
  seenResumeTaskIds: Set<string>,
  codexCapsuleIndexByThread: Map<string, number>,
  collabByThread: Map<string, CollabThreadRecord>
): void {
  for (const part of parts) {
    if (part.type === "goal-run") {
      collectParts(
        part.items,
        agentType,
        runningBackgroundAgents,
        out,
        seenResumeTaskIds,
        codexCapsuleIndexByThread,
        collabByThread
      )
      continue
    }
    if (part.type !== "tool-call" || !part.toolCallId) continue
    // Ignore sub-agent inner tool calls streamed on the parent session.
    if (typeof part.meta?.[PARENT_TOOL_CALL_META_KEY] === "string") continue

    const norm = normalizeToolName(part.toolName)

    // 1. codeg-mcp delegate_to_agent / code-mode delegation / resume_delegation
    if (
      isDelegateToAgentToolName(norm) ||
      isCodeModeDelegationCall(norm, part.input ?? null)
    ) {
      out.push({
        parentToolUseId: part.toolCallId,
        input: part.input ?? null,
        output: part.output ?? null,
        errorText: part.errorText ?? null,
        state: part.state,
        meta: part.meta ?? null,
      })
      continue
    }
    if (norm === "resume_delegation") {
      if (isRefusedResume(part.output ?? null, part.errorText ?? null)) {
        continue
      }
      const taskId = parseResumeTaskId(part.input ?? null)
      if (!taskId || seenResumeTaskIds.has(taskId)) continue
      seenResumeTaskIds.add(taskId)
      out.push({
        parentToolUseId: part.toolCallId,
        taskIdHint: taskId,
        input: null,
        output: part.output ?? null,
        errorText: part.errorText ?? null,
        state: part.state,
        meta: part.meta ?? null,
      })
      continue
    }

    // 2. Antigravity `run_workflow` multi-agent fan-out
    const workflowAgents = parseAntigravityWorkflowAgents(part.meta)
    if (workflowAgents.length > 0) {
      const fields = parseAgentFields(part.input)
      const isRunning =
        part.state === "input-available" || part.state === "input-streaming"
      const isError = part.state === "output-error"
      const liveBg = Boolean(runningBackgroundAgents?.has(part.toolCallId))
      const live = isRunning || liveBg
      const status: SubAgentDisplayStatus = live
        ? "running"
        : isError
          ? "failed"
          : "completed"
      for (const child of workflowAgents) {
        out.push({
          kind: "agentSession",
          key: `${part.toolCallId}:wf:${child.childSessionId}`,
          parentToolUseId: part.toolCallId,
          agentType: "antigravity",
          sessionId: child.childSessionId,
          subagentType: child.subagentType,
          description: child.role ?? fields.description,
          prompt: child.role ? fields.description : null,
          status,
          live,
        })
      }
      continue
    }
    if (norm.toLowerCase() === "run_workflow") {
      const fields = parseAgentFields(part.input)
      const isRunning =
        part.state === "input-available" || part.state === "input-streaming"
      const isError = part.state === "output-error"
      const liveBg = Boolean(runningBackgroundAgents?.has(part.toolCallId))
      const live = isRunning || liveBg
      const status: SubAgentDisplayStatus = live
        ? "running"
        : isError
          ? "failed"
          : "completed"
      out.push({
        kind: "inlineAgent",
        key: `${part.toolCallId}:wf:wip`,
        parentToolUseId: part.toolCallId,
        agentType,
        subagentType: "workflow",
        description: runWorkflowFallbackDescription(
          part.input,
          fields.parsed,
          fields.description
        ),
        prompt: fields.prompt,
        status,
        part,
      })
      continue
    }

    // 3. Codex `collab_agent` (spawn / wait / close / resume)
    const stepKind = toolStepKind(part)
    if (stepKind === "collab-agent" || isCodexCollabInput(part.input)) {
      const info = parseCollabToolInput(part.input)
      if (!info) continue
      const opKind = classifyCollabOp(info.op)
      if (opKind === "list") continue
      const callUnsettled =
        part.state === "input-available" || part.state === "input-streaming"
      for (const agent of info.agents) {
        if (!isCodexThreadId(agent.threadId)) continue
        let rec = collabByThread.get(agent.threadId)
        if (!rec) {
          rec = {
            threadId: agent.threadId,
            toolCallId: part.toolCallId,
            prompt: info.prompt,
            statuses: [],
            latestMessage: null,
            unsettledCall: false,
          }
          collabByThread.set(agent.threadId, rec)
        }
        if (!rec.prompt && info.prompt && opKind === "spawn") {
          rec.prompt = info.prompt
        }
        rec.statuses.push(agent.status ?? info.status)
        if (agent.message) rec.latestMessage = agent.message
        if (callUnsettled) rec.unsettledCall = true
      }
      continue
    }

    // 4. Native `Agent` / `Task` sub-agents (Claude Code, Codex, agy, Grok…)
    if (stepKind === "agent") {
      const fields = parseAgentFields(part.input)
      const directChild = parseChildSessionFromMeta(
        part.meta,
        part.agentStats?.child_session_id,
        fields.codexLaunch || agentType === "codex" ? fields.agentId : null
      )
      const { status, live } = deriveAgentPartStatus(
        part,
        fields,
        runningBackgroundAgents
      )
      if (
        directChild &&
        !parseCodexExternalSessionsFromMeta(part.meta).length
      ) {
        const index = out.length
        if (directChild.agentType === "codex") {
          codexCapsuleIndexByThread.set(directChild.sessionId, index)
        }
        out.push({
          kind: "agentSession",
          key: `${part.toolCallId}:session:${directChild.sessionId}`,
          parentToolUseId: part.toolCallId,
          agentType: directChild.agentType,
          sessionId: directChild.sessionId,
          subagentType: fields.subagentType,
          description:
            fields.description ??
            (directChild.agentType === "codex"
              ? `#${shortAgentId(directChild.sessionId)}`
              : null),
          prompt: fields.prompt,
          status,
          live,
        })
      } else {
        const codexExternal = resolveCodexExternalSessions(part.meta, part)
        if (codexExternal.length > 0) {
          for (const ext of codexExternal) {
            const index = out.length
            codexCapsuleIndexByThread.set(ext.sessionId, index)
            out.push({
              kind: "agentSession",
              key: `${part.toolCallId}:session:${ext.sessionId}`,
              parentToolUseId: part.toolCallId,
              agentType: "codex",
              sessionId: ext.sessionId,
              subagentType:
                fields.subagentType ??
                (ext.origin === "companion" ? "codex:companion" : "codex:exec"),
              description:
                fields.description ?? `#${shortAgentId(ext.sessionId)}`,
              prompt: fields.prompt,
              status,
              live,
            })
          }
        } else if (directChild) {
          const index = out.length
          if (directChild.agentType === "codex") {
            codexCapsuleIndexByThread.set(directChild.sessionId, index)
          }
          out.push({
            kind: "agentSession",
            key: `${part.toolCallId}:session:${directChild.sessionId}`,
            parentToolUseId: part.toolCallId,
            agentType: directChild.agentType,
            sessionId: directChild.sessionId,
            subagentType: fields.subagentType,
            description:
              fields.description ??
              (directChild.agentType === "codex"
                ? `#${shortAgentId(directChild.sessionId)}`
                : null),
            prompt: fields.prompt,
            status,
            live,
          })
        } else {
          out.push({
            kind: "inlineAgent",
            key: `${part.toolCallId}:inline`,
            parentToolUseId: part.toolCallId,
            agentType,
            subagentType: fields.subagentType,
            description: fields.description,
            prompt: fields.prompt,
            status,
            part,
          })
        }
      }
      continue
    }

    // 5. Shell / command calls that spawned standalone Codex Companion or `codex exec` runs
    if (stepKind === "command" || isShellToolName(norm)) {
      const codexExternal = resolveCodexExternalSessions(part.meta, part)
      if (codexExternal.length > 0) {
        const isRunning =
          part.state === "input-available" || part.state === "input-streaming"
        const status: SubAgentDisplayStatus = isRunning
          ? "running"
          : part.state === "output-error"
            ? "failed"
            : "completed"
        const cmdDescription = extractCommandDescription(part.input)
        for (const ext of codexExternal) {
          const index = out.length
          codexCapsuleIndexByThread.set(ext.sessionId, index)
          out.push({
            kind: "agentSession",
            key: `${part.toolCallId}:codex:${ext.sessionId}`,
            parentToolUseId: part.toolCallId,
            agentType: "codex",
            sessionId: ext.sessionId,
            subagentType:
              ext.origin === "companion" ? "codex:companion" : "codex:exec",
            description: cmdDescription ?? `#${shortAgentId(ext.sessionId)}`,
            prompt: null,
            status,
            live: isRunning,
          })
        }
      }
    }
  }
}

function finalizeCollabThreads(
  out: SessionSubAgentItem[],
  codexCapsuleIndexByThread: ReadonlyMap<string, number>,
  collabByThread: ReadonlyMap<string, CollabThreadRecord>
): void {
  for (const [threadId, rec] of collabByThread) {
    const mergedRaw = mergeCollabAgentStatus(rec.statuses)
    const derived = collabStatusToDisplay(mergedRaw)
    const live = derived.live || rec.unsettledCall
    const status: SubAgentDisplayStatus =
      live && derived.status === "unknown" ? "running" : derived.status

    const existingIdx = codexCapsuleIndexByThread.get(threadId)
    if (existingIdx !== undefined) {
      const prev = out[existingIdx]
      if (prev && !isDelegationSubAgent(prev) && prev.kind === "agentSession") {
        // Upgrade launch-only capsule status once later wait/close ops report.
        const upgradedStatus =
          prev.status === "launched" || prev.status === "unknown"
            ? status !== "unknown"
              ? status
              : prev.status
            : prev.status
        out[existingIdx] = {
          ...prev,
          prompt: prev.prompt ?? rec.prompt ?? rec.latestMessage,
          status: upgradedStatus,
          live: prev.live || live,
        }
      }
      continue
    }

    out.push({
      kind: "agentSession",
      key: `collab:${threadId}`,
      parentToolUseId: rec.toolCallId,
      agentType: "codex",
      sessionId: threadId,
      subagentType: null,
      description: `#${shortAgentId(threadId)}`,
      prompt: rec.prompt ?? rec.latestMessage,
      status,
      live,
    })
  }
}

/**
 * Extract every sub-agent (delegations, standalone sub-agent sessions, inline
 * sub-agent runs, and multi-agent workflows) from an adapted parts list.
 */
export function extractPartsSubAgents(
  parts: readonly AdaptedContentPart[],
  agentType: AgentType = "claude_code",
  runningBackgroundAgents?: ReadonlySet<string>
): SessionSubAgentItem[] {
  const out: SessionSubAgentItem[] = []
  const codexCapsuleIndexByThread = new Map<string, number>()
  const collabByThread = new Map<string, CollabThreadRecord>()
  collectParts(
    parts,
    agentType,
    runningBackgroundAgents,
    out,
    new Set(),
    codexCapsuleIndexByThread,
    collabByThread
  )
  if (collabByThread.size > 0) {
    finalizeCollabThreads(out, codexCapsuleIndexByThread, collabByThread)
  }
  return out
}

/**
 * Extract sub-agents from an unloaded outline `MessageTurn` (history above the
 * loaded window, where `ToolUse` blocks and their `meta` survive while
 * `ToolResult` blocks are stripped).
 */
export function extractOutlineTurnSubAgents(
  turn: MessageTurn,
  agentType?: AgentType
): readonly SessionSubAgentItem[] {
  const out: SessionSubAgentItem[] = []
  const codexCapsuleIndexByThread = new Map<string, number>()
  const collabByThread = new Map<string, CollabThreadRecord>()

  for (const block of turn.blocks) {
    if (block.type !== "tool_use" || !block.tool_use_id) continue
    if (typeof block.meta?.[PARENT_TOOL_CALL_META_KEY] === "string") continue

    const rawName = block.tool_name
    const norm1 = normalizeToolName(rawName)
    if (
      isDelegateToAgentToolName(norm1) ||
      isCodeModeDelegationCall(norm1, block.input_preview)
    ) {
      if (parseDelegationMeta(block.meta) == null) continue
      out.push({
        parentToolUseId: block.tool_use_id,
        input: block.input_preview,
        output: null,
        errorText: null,
        state: "output-available",
        meta: block.meta ?? null,
      })
      continue
    }
    if (norm1 === "resume_delegation") {
      // Without ToolResult we cannot tell whether the resume was refused, and
      // the task is already listed under the turn that started it.
      continue
    }

    // Antigravity `run_workflow`
    const workflowAgents = parseAntigravityWorkflowAgents(block.meta)
    if (workflowAgents.length > 0) {
      const fields = parseAgentFields(block.input_preview)
      for (const child of workflowAgents) {
        out.push({
          kind: "agentSession",
          key: `${block.tool_use_id}:wf:${child.childSessionId}`,
          parentToolUseId: block.tool_use_id,
          agentType: "antigravity",
          sessionId: child.childSessionId,
          subagentType: child.subagentType,
          description: child.role ?? fields.description,
          prompt: child.role ? fields.description : null,
          status: "completed",
          live: false,
        })
      }
      continue
    }
    if (norm1.toLowerCase() === "run_workflow" && agentType) {
      const fields = parseAgentFields(block.input_preview)
      out.push({
        kind: "inlineAgent",
        key: `${block.tool_use_id}:wf:wip`,
        parentToolUseId: block.tool_use_id,
        agentType,
        subagentType: "workflow",
        description: runWorkflowFallbackDescription(
          block.input_preview,
          fields.parsed,
          fields.description
        ),
        prompt: fields.prompt,
        status: "completed",
        part: null,
      })
      continue
    }

    const norm2 = norm1.toLowerCase()

    if (norm2 === "collab_agent" || isCodexCollabInput(block.input_preview)) {
      const info = parseCollabToolInput(block.input_preview)
      if (!info || classifyCollabOp(info.op) === "list") continue
      for (const agent of info.agents) {
        if (!isCodexThreadId(agent.threadId)) continue
        let rec = collabByThread.get(agent.threadId)
        if (!rec) {
          rec = {
            threadId: agent.threadId,
            toolCallId: block.tool_use_id,
            prompt: info.prompt,
            statuses: [],
            latestMessage: null,
            unsettledCall: false,
          }
          collabByThread.set(agent.threadId, rec)
        }
        rec.statuses.push(agent.status ?? info.status)
        if (agent.message) rec.latestMessage = agent.message
      }
      continue
    }

    const fields =
      norm2 === "agent" || norm2 === "task"
        ? parseAgentFields(block.input_preview)
        : null
    if (fields && (norm2 === "agent" || fields.subagentType !== null)) {
      const codexExternal = parseCodexExternalSessionsFromMeta(block.meta)
      const childSession = parseChildSessionFromMeta(
        block.meta,
        null,
        fields.codexLaunch || agentType === "codex" ? fields.agentId : null
      )
      const status: SubAgentDisplayStatus = fields.codexLaunch
        ? fields.codexState === "completed"
          ? "completed"
          : fields.codexState === "interrupted"
            ? "cancelled"
            : "launched"
        : "completed"
      if (
        codexExternal.length > 0 &&
        (!childSession || childSession.agentType === "codex")
      ) {
        for (const ext of codexExternal) {
          const idx = out.length
          codexCapsuleIndexByThread.set(ext.sessionId, idx)
          out.push({
            kind: "agentSession",
            key: `${block.tool_use_id}:session:${ext.sessionId}`,
            parentToolUseId: block.tool_use_id,
            agentType: "codex",
            sessionId: ext.sessionId,
            subagentType:
              fields.subagentType ??
              (ext.origin === "companion" ? "codex:companion" : "codex:exec"),
            description:
              fields.description ?? `#${shortAgentId(ext.sessionId)}`,
            prompt: fields.prompt,
            status,
            live: false,
          })
        }
      } else if (childSession) {
        const idx = out.length
        if (childSession.agentType === "codex") {
          codexCapsuleIndexByThread.set(childSession.sessionId, idx)
        }
        out.push({
          kind: "agentSession",
          key: `${block.tool_use_id}:session:${childSession.sessionId}`,
          parentToolUseId: block.tool_use_id,
          agentType: childSession.agentType,
          sessionId: childSession.sessionId,
          subagentType: fields.subagentType,
          description:
            fields.description ??
            (childSession.agentType === "codex"
              ? `#${shortAgentId(childSession.sessionId)}`
              : null),
          prompt: fields.prompt,
          status,
          live: false,
        })
      } else if (agentType) {
        out.push({
          kind: "inlineAgent",
          key: `${block.tool_use_id}:inline`,
          parentToolUseId: block.tool_use_id,
          agentType,
          subagentType: fields.subagentType,
          description: fields.description,
          prompt: fields.prompt,
          status: "completed",
          part: null,
        })
      }
      continue
    }

    if (isShellToolName(norm1)) {
      const codexExternal = parseCodexExternalSessionsFromMeta(block.meta)
      if (codexExternal.length > 0) {
        const cmdDescription = extractCommandDescription(block.input_preview)
        for (const ext of codexExternal) {
          const idx = out.length
          codexCapsuleIndexByThread.set(ext.sessionId, idx)
          out.push({
            kind: "agentSession",
            key: `${block.tool_use_id}:codex:${ext.sessionId}`,
            parentToolUseId: block.tool_use_id,
            agentType: "codex",
            sessionId: ext.sessionId,
            subagentType:
              ext.origin === "companion" ? "codex:companion" : "codex:exec",
            description: cmdDescription ?? `#${shortAgentId(ext.sessionId)}`,
            prompt: null,
            status: "completed",
            live: false,
          })
        }
      }
    }
  }

  if (collabByThread.size > 0) {
    finalizeCollabThreads(out, codexCapsuleIndexByThread, collabByThread)
  }
  return out.length > 0 ? out : EMPTY_SUB_AGENT_ITEMS
}

/**
 * Deduplicate a conversation's sub-agent items across multiple rounds (for the
 * conversation-level "Sub-agents" section in Session Details):
 * - Resumed delegations collapse onto their original `delegate_to_agent` item
 * - Codex `collab_agent` ops across turns merge status onto the single threadId
 *   entry rather than listing one row per `wait_agent` / `close_agent` turn.
 */
export function mergeConversationSubAgents(
  items: readonly SessionSubAgentItem[]
): SessionSubAgentItem[] {
  if (items.length === 0) return []
  const out: SessionSubAgentItem[] = []
  const indexByKey = new Map<string, number>()
  const indexBySessionId = new Map<string, number>()
  const startedDelegationTasks = new Set<string>()

  for (const item of items) {
    if (isDelegationSubAgent(item)) {
      const resumed = item.taskIdHint ?? null
      if (resumed == null) {
        const metaTask = parseDelegationMeta(item.meta)?.taskId ?? null
        const parsedTask =
          metaTask ?? parseDelegateTaskId(item.output, item.errorText)
        if (parsedTask) startedDelegationTasks.add(parsedTask)
      }
      const key = subAgentItemKey(item)
      const existing = indexByKey.get(key)
      if (existing !== undefined) {
        out[existing] = item
        continue
      }
      if (resumed != null) {
        if (startedDelegationTasks.has(resumed)) continue
        startedDelegationTasks.add(resumed)
      }
      indexByKey.set(key, out.length)
      out.push(item)
      continue
    }

    if (item.kind === "agentSession") {
      const sessionKey = `${item.agentType}:${item.sessionId}`
      const existing = indexBySessionId.get(sessionKey)
      if (existing !== undefined) {
        const prev = out[existing]
        if (
          prev &&
          !isDelegationSubAgent(prev) &&
          prev.kind === "agentSession"
        ) {
          // Prefer non-placeholder description/subagentType from the launch
          // capsule while adopting terminal status from later collab ops.
          const preferItemDesc =
            prev.description?.startsWith("#") &&
            item.description &&
            !item.description.startsWith("#")
          const status =
            item.status !== "unknown" && item.status !== "launched"
              ? item.status
              : prev.status
          out[existing] = {
            ...prev,
            subagentType: prev.subagentType ?? item.subagentType,
            description: preferItemDesc
              ? item.description
              : (prev.description ?? item.description),
            prompt: prev.prompt ?? item.prompt,
            status,
            live: prev.live || item.live,
          }
        }
        continue
      }
      indexBySessionId.set(sessionKey, out.length)
      indexByKey.set(item.key, out.length)
      out.push(item)
      continue
    }

    const existing = indexByKey.get(item.key)
    if (existing !== undefined) {
      const prev = out[existing]
      // Keep a loaded `part` over an outline placeholder.
      if (
        prev &&
        !isDelegationSubAgent(prev) &&
        prev.kind === "inlineAgent" &&
        prev.part != null &&
        item.part == null
      ) {
        continue
      }
      out[existing] = item
      continue
    }
    indexByKey.set(item.key, out.length)
    out.push(item)
  }

  return out
}

/**
 * Filter persisted DB child conversations (`parent_id === dbConversationId`)
 * down to sub-agent child rows not already represented in `transcriptItems`
 * (e.g. legacy or re-parented sub-agent sessions, or children whose launching
 * turn lies outside the loaded window before outline hydration).
 */
export function dedupeDbChildSubAgents(
  transcriptItems: readonly SessionSubAgentItem[],
  dbChildren: readonly DbConversationSummary[] | null | undefined
): DbConversationSummary[] {
  if (!dbChildren || dbChildren.length === 0) return []
  const seenDbIds = new Set<number>()
  const seenExternalIds = new Set<string>()
  const seenToolUseIds = new Set<string>()

  for (const item of transcriptItems) {
    if (item.parentToolUseId) seenToolUseIds.add(item.parentToolUseId)
    if (isDelegationSubAgent(item)) {
      const parsedChildId = parseDelegationMeta(item.meta)?.childConversationId
      const rawDelegation = item.meta?.["codeg.delegation"]
      const rawChildId =
        rawDelegation &&
        typeof rawDelegation === "object" &&
        !Array.isArray(rawDelegation)
          ? (rawDelegation as Record<string, unknown>).child_conversation_id
          : null
      const childId =
        typeof parsedChildId === "number"
          ? parsedChildId
          : typeof rawChildId === "number"
            ? rawChildId
            : null
      if (childId !== null) seenDbIds.add(childId)
    } else if (item.kind === "agentSession") {
      seenExternalIds.add(item.sessionId)
    }
  }

  return dbChildren.filter((row) => {
    if (row.kind === "ask" || row.kind === "check") return false
    if (seenDbIds.has(row.id)) return false
    if (row.external_id && seenExternalIds.has(row.external_id)) return false
    if (row.parent_tool_use_id && seenToolUseIds.has(row.parent_tool_use_id)) {
      return false
    }
    if (row.delegation_call_id && seenToolUseIds.has(row.delegation_call_id)) {
      return false
    }
    return true
  })
}

function runWorkflowFallbackDescription(
  rawInput: string | null | undefined,
  parsed: Record<string, unknown> | null,
  description: string | null
): string | null {
  if (description) return description
  const scriptPath =
    asText(parsed?.ScriptPath) ??
    asText(parsed?.script_path) ??
    (rawInput ? asText(extractJsonField(rawInput, "ScriptPath")) : null) ??
    (rawInput ? asText(extractJsonField(rawInput, "script_path")) : null)
  if (!scriptPath) return null
  const name = fileNameOf(normalizeSlashPath(scriptPath)).trim()
  return name.length > 0 ? name : null
}

export interface TranscriptSwarmMember {
  name: string
  status: "working" | "waiting" | "killed"
  model: string | null
  workspaceMode: string | null
  brief: string | null
}

export interface TranscriptSwarmSummary {
  title: string | null
  members: TranscriptSwarmMember[]
}

const modelOnlyStatusMembers = new WeakSet<TranscriptSwarmMember>()

interface SwarmAccumulator {
  title: string | null
  members: Map<string, TranscriptSwarmMember>
}

function reduceSwarmToolInput(
  acc: SwarmAccumulator,
  rawInput: string | null | undefined,
  isActiveCall: boolean
): void {
  if (!rawInput) return
  const parsed = tryParseJson(rawInput)
  const action = (
    asText(parsed?.action) ?? asText(extractJsonField(rawInput, "action"))
  )?.toLowerCase()
  if (!action) return

  if (action === "title") {
    const title =
      asText(parsed?.title) ?? asText(extractJsonField(rawInput, "title"))
    if (title) acc.title = title
    return
  }

  if (action === "add") {
    const baseName =
      asText(parsed?.name) ?? asText(extractJsonField(rawInput, "name"))
    if (!baseName) return
    const brief =
      asText(parsed?.brief) ?? asText(extractJsonField(rawInput, "brief"))
    const model =
      asText(parsed?.model) ?? asText(extractJsonField(rawInput, "model"))
    const workspaceMode =
      asText(parsed?.workspace) ??
      asText(extractJsonField(rawInput, "workspace"))
    const status: TranscriptSwarmMember["status"] = isActiveCall
      ? "working"
      : "waiting"

    const upsert = (name: string, taskBrief: string | null) => {
      const prev = acc.members.get(name)
      acc.members.set(name, {
        name,
        status: prev?.status === "killed" && !isActiveCall ? "killed" : status,
        model: model ?? prev?.model ?? null,
        workspaceMode: workspaceMode ?? prev?.workspaceMode ?? null,
        brief: taskBrief ?? prev?.brief ?? null,
      })
    }

    const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : null
    const count =
      typeof parsed?.n === "number" && Number.isFinite(parsed.n) && parsed.n > 1
        ? Math.floor(parsed.n)
        : 0

    if (tasks && tasks.length > 0) {
      tasks.forEach((task, idx) => {
        const taskLabel = asText(task)
        upsert(
          `${baseName}-${idx + 1}`,
          taskLabel && brief ? `${taskLabel}: ${brief}` : (taskLabel ?? brief)
        )
      })
    } else if (count > 1) {
      for (let i = 1; i <= count; i++) {
        upsert(`${baseName}-${i}`, brief)
      }
    } else {
      upsert(baseName, brief)
    }
    return
  }

  if (action === "model") {
    const name =
      asText(parsed?.name) ?? asText(extractJsonField(rawInput, "name"))
    const model =
      asText(parsed?.model) ?? asText(extractJsonField(rawInput, "model"))
    if (!name || !model) return
    const prev = acc.members.get(name)
    const nextMember: TranscriptSwarmMember = {
      name,
      status: prev?.status ?? "waiting",
      model,
      workspaceMode: prev?.workspaceMode ?? null,
      brief: prev?.brief ?? null,
    }
    if (!prev || modelOnlyStatusMembers.has(prev)) {
      modelOnlyStatusMembers.add(nextMember)
    }
    acc.members.set(name, nextMember)
    return
  }

  if (action === "kill") {
    const name =
      asText(parsed?.name) ?? asText(extractJsonField(rawInput, "name"))
    if (!name) return
    const prev = acc.members.get(name)
    acc.members.set(name, {
      name,
      status: "killed",
      model: prev?.model ?? null,
      workspaceMode: prev?.workspaceMode ?? null,
      brief: prev?.brief ?? null,
    })
  }
}

function finalizeSwarmAccumulator(
  acc: SwarmAccumulator
): TranscriptSwarmSummary | null {
  if (!acc.title && acc.members.size === 0) return null
  return {
    title: acc.title,
    members: Array.from(acc.members.values()),
  }
}

function collectSwarmParts(
  parts: readonly AdaptedContentPart[],
  acc: SwarmAccumulator
): void {
  for (const part of parts) {
    if (part.type === "goal-run") {
      collectSwarmParts(part.items, acc)
      continue
    }
    if (part.type !== "tool-call") continue
    if (part.state === "output-error") continue
    if (normalizeToolName(part.toolName).toLowerCase() !== "swarm") continue
    const isActive =
      part.state === "input-available" || part.state === "input-streaming"
    reduceSwarmToolInput(acc, part.input ?? null, isActive)
  }
}

/**
 * Fallback roster extractor reading native Antigravity `swarm` tool calls
 * directly from adapted transcript parts before/without persisted disk files.
 */
export function extractTranscriptSwarmEntries(
  parts: readonly AdaptedContentPart[]
): TranscriptSwarmSummary | null {
  const acc: SwarmAccumulator = { title: null, members: new Map() }
  collectSwarmParts(parts, acc)
  return finalizeSwarmAccumulator(acc)
}

/** Fallback roster extractor for unloaded outline `MessageTurn` records. */
export function extractOutlineSwarmEntries(
  turns: readonly MessageTurn[]
): TranscriptSwarmSummary | null {
  const failedToolIds = new Set<string>()
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type === "tool_result" && block.is_error && block.tool_use_id) {
        failedToolIds.add(block.tool_use_id)
      }
    }
  }
  const acc: SwarmAccumulator = { title: null, members: new Map() }
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type !== "tool_use") continue
      if (block.tool_use_id && failedToolIds.has(block.tool_use_id)) continue
      if (normalizeToolName(block.tool_name).toLowerCase() !== "swarm") continue
      reduceSwarmToolInput(acc, block.input_preview, false)
    }
  }
  return finalizeSwarmAccumulator(acc)
}

/** Combine chronological transcript Swarm summaries (`later` overrides earlier). */
export function mergeTranscriptSwarmSummaries(
  earlier: TranscriptSwarmSummary | null | undefined,
  later: TranscriptSwarmSummary | null | undefined
): TranscriptSwarmSummary | null {
  if (!earlier) return later ?? null
  if (!later) return earlier
  const memberMap = new Map<string, TranscriptSwarmMember>()
  for (const m of earlier.members) memberMap.set(m.name, m)
  for (const m of later.members) {
    const prev = memberMap.get(m.name)
    const modelOnly = modelOnlyStatusMembers.has(m)
    const merged: TranscriptSwarmMember = {
      name: m.name,
      status: modelOnly && prev ? prev.status : m.status,
      model: m.model ?? prev?.model ?? null,
      workspaceMode: m.workspaceMode ?? prev?.workspaceMode ?? null,
      brief: m.brief ?? prev?.brief ?? null,
    }
    if (modelOnly && (!prev || modelOnlyStatusMembers.has(prev))) {
      modelOnlyStatusMembers.add(merged)
    }
    memberMap.set(m.name, merged)
  }
  return {
    title: later.title ?? earlier.title,
    members: Array.from(memberMap.values()),
  }
}

export function sameTranscriptSwarm(
  a: TranscriptSwarmSummary | null | undefined,
  b: TranscriptSwarmSummary | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  if (a.title !== b.title || a.members.length !== b.members.length) return false
  return a.members.every((left, index) => {
    const right = b.members[index]
    return (
      right != null &&
      left.name === right.name &&
      left.status === right.status &&
      left.model === right.model &&
      left.workspaceMode === right.workspaceMode &&
      left.brief === right.brief
    )
  })
}
