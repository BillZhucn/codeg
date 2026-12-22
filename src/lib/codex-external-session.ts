import { toolStepKind } from "@/lib/activity/describe-tool-call"
import { extractJsonField, tryParseJson } from "@/lib/activity/json"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { isCodexThreadId } from "@/lib/collab-tool"
import { normalizeToolName } from "@/lib/tool-call-normalization"

export const CODEX_EXTERNAL_SESSION_META_KEY = "codexExternalSession"
export const CODEX_EXTERNAL_SESSIONS_META_KEY = "codexExternalSessions"

export type CodexExternalOrigin = "companion" | "exec"

export interface CodexExternalSessionRef {
  sessionId: string
  origin: CodexExternalOrigin
}

const COMPANION_CMD_RE =
  /(?:codex-companion(?:\.mjs)?\b|\/codex:(?:rescue|review|adversarial-review)\b)/i
const EXEC_CMD_RE =
  /(?:^|[\s|&;("'`/\\])codex(?:\.exe|\.cmd)?["']?(?:\s|[;&|])[\s\S]*\bexec\b/i
const COMPANION_BANNER_RE =
  /\[codex\]\s+(?:Thread ready|Resumed thread|Thread resumed)\s*\(\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)/gi
const COMPANION_THREAD_JSON_RE =
  /"threadId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi
const CODEX_RESUME_RE =
  /\bcodex\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi
const EXEC_SESSION_ID_RE =
  /^\s*session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gim
const EXEC_THREAD_STARTED_RE =
  /"type"\s*:\s*"thread\.started"[^}\r\n]*"thread_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi
const CODEX_CLI_BANNER_RE = /OpenAI Codex/i

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "run_command",
  "shell",
  "exec_command",
  "terminal",
])

export function isShellToolName(toolName: string): boolean {
  return SHELL_TOOL_NAMES.has(normalizeToolName(toolName).toLowerCase())
}

export function commandInvokesCodexCompanion(cmd: string): boolean {
  return COMPANION_CMD_RE.test(cmd)
}

export function commandInvokesCodexExec(cmd: string): boolean {
  return EXEC_CMD_RE.test(cmd)
}

function pushRef(
  out: CodexExternalSessionRef[],
  rawId: string,
  origin: CodexExternalOrigin
): void {
  const sessionId = rawId.trim().toLowerCase()
  if (!isCodexThreadId(sessionId)) return
  const existing = out.find((item) => item.sessionId === sessionId)
  if (existing) {
    if (existing.origin === "exec" && origin === "companion") {
      existing.origin = "companion"
    }
    return
  }
  out.push({ sessionId, origin })
}

function mergeRefs(
  dst: CodexExternalSessionRef[],
  src: readonly CodexExternalSessionRef[]
): void {
  for (const item of src) {
    pushRef(dst, item.sessionId, item.origin)
  }
}

function parseMetaEntry(raw: unknown): CodexExternalSessionRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.childSessionId !== "string") return null
  const sessionId = obj.childSessionId.trim().toLowerCase()
  if (!isCodexThreadId(sessionId)) return null
  const origin: CodexExternalOrigin =
    obj.origin === "exec" ? "exec" : "companion"
  return { sessionId, origin }
}

/** Read stamped `codexExternalSession(s)` references from `ToolUse.meta`. */
export function parseCodexExternalSessionsFromMeta(
  meta: Record<string, unknown> | null | undefined
): CodexExternalSessionRef[] {
  if (!meta || typeof meta !== "object") return []
  const out: CodexExternalSessionRef[] = []

  const many = meta[CODEX_EXTERNAL_SESSIONS_META_KEY]
  if (Array.isArray(many)) {
    for (const item of many) {
      const parsed = parseMetaEntry(item)
      if (parsed) pushRef(out, parsed.sessionId, parsed.origin)
    }
  }

  const single = parseMetaEntry(meta[CODEX_EXTERNAL_SESSION_META_KEY])
  if (single) pushRef(out, single.sessionId, single.origin)

  return out
}

function matchAll(
  re: RegExp,
  text: string,
  out: CodexExternalSessionRef[],
  origin: CodexExternalOrigin
): void {
  re.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[1]) pushRef(out, match[1], origin)
  }
}

/** Mirror of `parsers/codex_external_link.rs::extract_codex_external_sessions`. */
export function extractCodexExternalSessionsFromText(
  commandHint: string | null | undefined,
  text: string | null | undefined,
  allowCompanionWithoutCmd = false
): CodexExternalSessionRef[] {
  if (!text || !text.trim()) return []
  const out: CodexExternalSessionRef[] = []

  matchAll(COMPANION_BANNER_RE, text, out, "companion")

  const companionAllowed =
    allowCompanionWithoutCmd ||
    Boolean(commandHint && commandInvokesCodexCompanion(commandHint))
  if (companionAllowed) {
    matchAll(COMPANION_THREAD_JSON_RE, text, out, "companion")
    matchAll(CODEX_RESUME_RE, text, out, "companion")
  }

  const execAllowed =
    Boolean(commandHint && commandInvokesCodexExec(commandHint)) ||
    CODEX_CLI_BANNER_RE.test(text)
  if (execAllowed) {
    matchAll(EXEC_SESSION_ID_RE, text, out, "exec")
    matchAll(EXEC_THREAD_STARTED_RE, text, out, "exec")
  }

  return out
}

export function extractCommandLineFromInput(
  rawInput: string | null | undefined
): string | null {
  if (!rawInput) return null
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const parsed = tryParseJson(trimmed)
  const keys = ["command", "CommandLine", "command_line", "cmd"] as const
  for (const key of keys) {
    const fromParsed = parsed?.[key]
    if (typeof fromParsed === "string" && fromParsed.trim()) {
      return fromParsed
    }
    if (Array.isArray(fromParsed)) {
      const joined = fromParsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
        .join(" ")
      if (joined) {
        return joined
      }
    }
    const extracted = extractJsonField(trimmed, key)
    if (extracted && extracted.trim()) {
      return extracted
    }
  }
  if (parsed !== null || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return null
  }
  return trimmed
}

/**
 * Live-stream fallback for un-reloaded ACP turns that do not carry backend
 * `meta.codexExternalSession(s)` stamps yet.
 */
export function extractCodexExternalSessionsFromToolCall(
  part: AdaptedToolCallPart
): CodexExternalSessionRef[] {
  const stepKind = toolStepKind(part)
  const out: CodexExternalSessionRef[] = []

  if (stepKind === "agent") {
    let sawCompanionHint = false
    const parsedInput = part.input ? tryParseJson(part.input) : null
    const subagentType =
      (typeof parsedInput?.subagent_type === "string"
        ? parsedInput.subagent_type
        : null) ??
      (part.input ? extractJsonField(part.input, "subagent_type") : null)
    const description =
      (typeof parsedInput?.description === "string"
        ? parsedInput.description
        : null) ??
      (part.input ? extractJsonField(part.input, "description") : null)
    if (
      (subagentType &&
        /codex:(?:codex-)?rescue|codex-companion/i.test(subagentType)) ||
      (description && commandInvokesCodexCompanion(description))
    ) {
      sawCompanionHint = true
    }

    for (const call of part.agentStats?.tool_calls ?? []) {
      if (!isShellToolName(call.tool_name)) continue
      const cmdHint = extractCommandLineFromInput(call.input_preview)
      if (!cmdHint) continue
      const isCompanion = commandInvokesCodexCompanion(cmdHint)
      const isExec = commandInvokesCodexExec(cmdHint)
      if (!isCompanion && !isExec) continue
      if (isCompanion) {
        sawCompanionHint = true
      }
      if (!call.output_preview) continue
      if (isCompanion) {
        matchAll(COMPANION_BANNER_RE, call.output_preview, out, "companion")
        matchAll(
          COMPANION_THREAD_JSON_RE,
          call.output_preview,
          out,
          "companion"
        )
        matchAll(CODEX_RESUME_RE, call.output_preview, out, "companion")
      }
      if (isExec) {
        matchAll(EXEC_SESSION_ID_RE, call.output_preview, out, "exec")
        matchAll(EXEC_THREAD_STARTED_RE, call.output_preview, out, "exec")
      }
    }

    for (const entry of part.agentStats?.timeline ?? []) {
      if (entry.type === "text" && entry.text) {
        mergeRefs(
          out,
          extractCodexExternalSessionsFromText(null, entry.text, false)
        )
      }
    }

    mergeRefs(
      out,
      extractCodexExternalSessionsFromText(
        sawCompanionHint ? "codex-companion" : null,
        part.output,
        false
      )
    )
    return out
  }

  if (stepKind === "command" || isShellToolName(part.toolName)) {
    const commandLine = extractCommandLineFromInput(part.input)
    if (!commandLine) return []
    const isCompanion = commandInvokesCodexCompanion(commandLine)
    const isExec = commandInvokesCodexExec(commandLine)
    if (!isCompanion && !isExec) return []
    if (!part.output) return []
    if (isCompanion) {
      matchAll(COMPANION_BANNER_RE, part.output, out, "companion")
      matchAll(COMPANION_THREAD_JSON_RE, part.output, out, "companion")
      matchAll(CODEX_RESUME_RE, part.output, out, "companion")
    }
    if (isExec) {
      matchAll(EXEC_SESSION_ID_RE, part.output, out, "exec")
      matchAll(EXEC_THREAD_STARTED_RE, part.output, out, "exec")
    }
    return out
  }

  return []
}

/** Prefer stamped `meta`; fall back to live-stream extraction when absent. */
export function resolveCodexExternalSessions(
  meta: Record<string, unknown> | null | undefined,
  part?: AdaptedToolCallPart
): CodexExternalSessionRef[] {
  const fromMeta = parseCodexExternalSessionsFromMeta(meta)
  if (fromMeta.length > 0) return fromMeta
  return part ? extractCodexExternalSessionsFromToolCall(part) : []
}
