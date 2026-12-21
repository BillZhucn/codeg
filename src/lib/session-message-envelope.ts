import { ALL_AGENT_TYPES, type AgentType } from "@/lib/types"

/** Shared wire prefix emitted by Rust `format_message_envelope`. */
export const SESSION_MESSAGE_HEADER_PREFIX = "[Message from codeg://session/"

const HEADER_LINE_RE =
  /^\[Message from codeg:\/\/session\/([1-9]\d*|unknown)(?: \((.*)\))?\]$/
const POSITIVE_INTEGER_ID_RE = /^[1-9]\d*$/
const MAX_CONVERSATION_ID = 0x7fff_ffff
const KNOWN_AGENT_TYPES = new Set<string>(ALL_AGENT_TYPES)
const META_SEPARATOR = " · "

// Matches fenced code blocks, inline code spans, Markdown links `[label](url)`,
// or bare/angle-bracketed `codeg://session/<id>` URIs in a single left-to-right pass.
const MARKDOWN_LINKIFY_RE =
  /(`{3,}|~{3,})[\s\S]*?(?:\n[ \t]{0,3}\1[ \t]*(?=\n|$)|$)|(`+)[\s\S]*?\2|\[[^\]]*\]\([^)]*\)|<codeg:\/\/session\/([1-9]\d*)>|codeg:\/\/session\/([1-9]\d*)/g

const TRAILING_IDENT_BEFORE_RE = /[A-Za-z0-9_/.-]/
const LEADING_IDENT_AFTER_RE = /[A-Za-z0-9_/-]/

export interface ParsedSessionMessageEnvelope {
  /** Positive 32-bit sender session id, or `null` for `unknown` / out-of-range. */
  sessionId: number | null
  /** Raw sender id token (`"271"` or `"unknown"`). */
  rawSessionId: string
  /** Recognized built-in agent type from header metadata, if present. */
  agentType: AgentType | null
  /** Optional sender session title from header metadata. */
  title: string | null
  /** Message body with envelope header and trailing reply hint stripped. */
  body: string
}

function parsePositiveSessionId(raw: string): number | null {
  if (!POSITIVE_INTEGER_ID_RE.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CONVERSATION_ID) {
    return null
  }
  return id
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
    if (KNOWN_AGENT_TYPES.has(left)) {
      return {
        agentType: left as AgentType,
        title: right || null,
      }
    }
    return { agentType: null, title: meta }
  }

  if (KNOWN_AGENT_TYPES.has(meta)) {
    return { agentType: meta as AgentType, title: null }
  }

  return { agentType: null, title: meta }
}

function stripTrailingReplyHint(body: string, sessionId: number): string {
  const hint = `(Reply to session #${sessionId} via send_session_message if a response is needed.)`
  const trimmedEnd = body.trimEnd()
  const withGap = `\n\n${hint}`
  if (trimmedEnd.endsWith(withGap)) {
    return trimmedEnd.slice(0, -withGap.length).trimEnd()
  }
  if (trimmedEnd.trimStart() === hint) {
    return ""
  }
  return body
}

/**
 * Parse a cross-session message envelope produced by `send_session_message`.
 * Returns `null` for ordinary user messages so callers can fast-path them.
 */
export function parseSessionMessageEnvelope(
  text: string
): ParsedSessionMessageEnvelope | null {
  const normalized = text.replace(/\r\n/g, "\n").trimStart()
  if (!normalized.startsWith(SESSION_MESSAGE_HEADER_PREFIX)) return null

  const newlineIdx = normalized.indexOf("\n")
  const headerLine =
    newlineIdx === -1 ? normalized : normalized.slice(0, newlineIdx)
  const match = HEADER_LINE_RE.exec(headerLine)
  if (!match) return null

  const rawSessionId = match[1]
  const sessionId =
    rawSessionId === "unknown" ? null : parsePositiveSessionId(rawSessionId)
  const { agentType, title } = parseHeaderMeta(match[2])
  const rawBody = newlineIdx === -1 ? "" : normalized.slice(newlineIdx + 1)
  const body =
    sessionId != null ? stripTrailingReplyHint(rawBody, sessionId) : rawBody

  return {
    sessionId,
    rawSessionId,
    agentType,
    title,
    body,
  }
}

/**
 * Convert bare or angle-bracketed `codeg://session/<id>` URIs in Markdown prose
 * into `[#<id>](codeg://session/<id>)` links so `MessageResponse` renders them
 * as clickable session badges, while skipping code spans, fenced blocks, and
 * existing Markdown links.
 */
export function linkifyBareCodegSessionUris(markdown: string): string {
  if (!markdown.includes("codeg://session/")) return markdown
  return markdown.replace(
    MARKDOWN_LINKIFY_RE,
    (
      match: string,
      _fence: string | undefined,
      _inlineCode: string | undefined,
      angleId: string | undefined,
      bareId: string | undefined,
      offset: number,
      source: string
    ) => {
      if (angleId) {
        return parsePositiveSessionId(angleId) != null
          ? `[#${angleId}](codeg://session/${angleId})`
          : match
      }
      if (!bareId) return match
      if (parsePositiveSessionId(bareId) == null) return match
      const prevChar = offset > 0 ? source[offset - 1] : ""
      const nextChar =
        offset + match.length < source.length
          ? source[offset + match.length]
          : ""
      if (
        (prevChar && TRAILING_IDENT_BEFORE_RE.test(prevChar)) ||
        (nextChar && LEADING_IDENT_AFTER_RE.test(nextChar))
      ) {
        return match
      }
      return `[#${bareId}](codeg://session/${bareId})`
    }
  )
}

/**
 * Return the human-readable body of a cross-session envelope, falling back to
 * the original text when `text` is not an envelope or has an empty body.
 */
export function extractSessionMessageDisplayText(text: string): string {
  const envelope = parseSessionMessageEnvelope(text)
  if (!envelope) return text
  return envelope.body || text
}
