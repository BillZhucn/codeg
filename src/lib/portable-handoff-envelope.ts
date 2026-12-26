import { ALL_AGENT_TYPES, type AgentType } from "@/lib/types"

/** Shared wire prefix emitted by Rust `format_portable_handoff_envelope`. */
export const PORTABLE_HANDOFF_HEADER_PREFIX = "[Handoff from codeg://session/"
export const PORTABLE_HANDOFF_OPEN_TAG_PREFIX = "<codeg-portable-handoff"
export const PORTABLE_HANDOFF_CLOSE_TAG = "</codeg-portable-handoff>"

const HEADER_LINE_RE =
  /^\[Handoff from codeg:\/\/session\/([1-9]\d*)(?: \((.*)\))?\]$/
const POSITIVE_INTEGER_ID_RE = /^[1-9]\d*$/
const MAX_CONVERSATION_ID = 0x7fff_ffff
const KNOWN_AGENT_TYPES = new Set<string>(ALL_AGENT_TYPES)
const CUSTOM_AGENT_RE = /^custom:[A-Za-z0-9_.~-]+$/
const META_SEPARATOR = " · "

export interface ParsedPortableHandoffEnvelope {
  sessionId: number | null
  rawSessionId: string
  agentType: AgentType | null
  title: string | null
  contextMarkdown: string
  continuationPrompt: string
}

function parsePositiveSessionId(raw: string): number | null {
  if (!POSITIVE_INTEGER_ID_RE.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CONVERSATION_ID) {
    return null
  }
  return id
}

function isRecognizedAgentType(raw: string): raw is AgentType {
  return KNOWN_AGENT_TYPES.has(raw) || CUSTOM_AGENT_RE.test(raw)
}

function parseHeaderMeta(rawMeta: string | undefined): {
  agentType: AgentType | null
  title: string | null
} {
  const meta = rawMeta?.trim() ?? ""
  if (!meta) return { agentType: null, title: null }

  const sepIdx = meta.indexOf(META_SEPARATOR)
  if (sepIdx !== -1) {
    const left = meta.slice(0, sepIdx).trim()
    const right = meta.slice(sepIdx + META_SEPARATOR.length).trim()
    if (isRecognizedAgentType(left)) {
      return {
        agentType: left,
        title: right || null,
      }
    }
    return { agentType: null, title: meta }
  }

  if (isRecognizedAgentType(meta)) {
    return { agentType: meta, title: null }
  }

  return { agentType: null, title: meta }
}

/**
 * Parse a portable cross-agent handoff envelope emitted as the first user turn
 * of a continuation conversation. Returns `null` for ordinary user messages.
 */
export function parsePortableHandoffEnvelope(
  text: string
): ParsedPortableHandoffEnvelope | null {
  const normalized = text.replace(/\r\n/g, "\n").trimStart()
  if (!normalized.startsWith(PORTABLE_HANDOFF_HEADER_PREFIX)) return null

  const newlineIdx = normalized.indexOf("\n")
  const headerLine =
    newlineIdx === -1 ? normalized : normalized.slice(0, newlineIdx)
  const match = HEADER_LINE_RE.exec(headerLine)
  if (!match) return null

  const rawSessionId = match[1]
  const sessionId = parsePositiveSessionId(rawSessionId)
  const { agentType, title } = parseHeaderMeta(match[2])
  const rest = newlineIdx === -1 ? "" : normalized.slice(newlineIdx + 1).trim()

  let contextMarkdown = ""
  let continuationPrompt = rest

  if (rest.startsWith(PORTABLE_HANDOFF_OPEN_TAG_PREFIX)) {
    const openEnd = rest.indexOf(">")
    const closeIdx = rest.indexOf(PORTABLE_HANDOFF_CLOSE_TAG)
    if (openEnd !== -1 && closeIdx !== -1 && openEnd < closeIdx) {
      contextMarkdown = rest.slice(openEnd + 1, closeIdx).trim()
      continuationPrompt = rest
        .slice(closeIdx + PORTABLE_HANDOFF_CLOSE_TAG.length)
        .trim()
    }
  }

  return {
    sessionId,
    rawSessionId,
    agentType,
    title,
    contextMarkdown,
    continuationPrompt,
  }
}

/**
 * Human-facing body of a portable handoff user turn (for Copy / Create Task /
 * inline message edit seed), omitting the compacted `<codeg-portable-handoff>`
 * XML block when a continuation instruction is present.
 */
export function extractPortableHandoffDisplayText(text: string): string {
  const parsed = parsePortableHandoffEnvelope(text)
  if (!parsed) return text
  return parsed.continuationPrompt || parsed.contextMarkdown || text
}

/**
 * Replace only the trailing continuation instruction of a portable handoff
 * envelope while preserving its header and compacted `<codeg-portable-handoff>`
 * context packet. Returns `nextText` unchanged for non-handoff messages.
 */
export function replacePortableHandoffContinuation(
  originalRaw: string,
  nextContinuation: string
): string {
  const normalized = originalRaw.replace(/\r\n/g, "\n").trimStart()
  if (!normalized.startsWith(PORTABLE_HANDOFF_HEADER_PREFIX)) {
    return nextContinuation
  }
  const closeIdx = normalized.indexOf(PORTABLE_HANDOFF_CLOSE_TAG)
  if (closeIdx === -1) return nextContinuation
  const prefixThroughClose = normalized.slice(
    0,
    closeIdx + PORTABLE_HANDOFF_CLOSE_TAG.length
  )
  const trimmedNext = nextContinuation.trim()
  return trimmedNext
    ? `${prefixThroughClose}\n\n${trimmedNext}`
    : prefixThroughClose
}
