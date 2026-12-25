import { referenceToMarkdown } from "@/components/chat/composer/reference-text"
import type {
  AdaptedContentPart,
  UserImageDisplay,
  UserResourceDisplay,
} from "@/lib/adapters/ai-elements-adapter"
import { extractPrimaryUserText } from "@/lib/message-quote"
import { foldReferenceLinks } from "@/lib/reference-link"
import type { PromptDraft, PromptInputBlock } from "@/lib/types"

function isResourceLinkBlock(
  block: PromptInputBlock
): block is Extract<PromptInputBlock, { type: "resource_link" }> {
  return block.type === "resource_link"
}

function isEmbeddedResourceBlock(
  block: PromptInputBlock
): block is Extract<PromptInputBlock, { type: "resource" }> {
  return block.type === "resource"
}

function isImageBlock(
  block: PromptInputBlock
): block is Extract<PromptInputBlock, { type: "image" }> {
  return block.type === "image"
}

/**
 * An embedded `resource` block that actually carries image bytes — an `image/*`
 * mime + a `blob`. This is how an agent with `image:false` but
 * `embedded_context:true` encodes a pasted image (see
 * `imageAttachmentToPromptBlock`), and how an image in a format the agent
 * cannot decode travels. It must render as a thumbnail like a native image, not
 * as a content-less resource chip.
 */
function isImageResourceBlock(block: PromptInputBlock): block is Extract<
  PromptInputBlock,
  { type: "resource" }
> & {
  blob: string
  mime_type: string
} {
  return (
    block.type === "resource" &&
    typeof block.blob === "string" &&
    block.blob.length > 0 &&
    (block.mime_type?.startsWith("image/") ?? false)
  )
}

function deriveResourceNameFromUri(uri: string): string {
  const fallback = "resource"
  const normalized = uri.trim()
  if (!normalized) return fallback
  const withoutQuery = normalized.split(/[?#]/, 1)[0]
  const candidate = withoutQuery.split(/[\\/]/).pop() ?? ""
  let decoded = ""
  if (candidate) {
    try {
      decoded = decodeURIComponent(candidate)
    } catch {
      decoded = candidate
    }
  }
  return decoded || fallback
}

export function getPromptDraftDisplayText(
  draft: PromptDraft,
  attachedResourcesFallback: string
): string {
  const trimmed = draft.displayText.trim()
  return trimmed || attachedResourcesFallback
}

const CONTEXT_BLOCK_RE =
  /(?:\r?\n)*<context ref="([^"\r\n]*)">\r?\n(?:(?:(?!<context ref=")[\s\S])*?\r?\n)?<\/context>/g

const FENCE_RE = /^ {0,3}(?:```|~~~)/gm

function insideFence(text: string, index: number): boolean {
  let fences = 0
  FENCE_RE.lastIndex = 0
  for (const match of text.matchAll(FENCE_RE)) {
    if ((match.index ?? 0) >= index) break
    fences += 1
  }
  return fences % 2 === 1
}

function projectPromptDraftTextBlocks(draft: PromptDraft): string[] {
  const out: string[] = []
  for (const block of draft.blocks) {
    if (block.type === "text") {
      out.push(block.text)
    } else if (block.type === "image" || isImageResourceBlock(block)) {
      continue
    } else if (block.type === "resource") {
      if (
        typeof block.text === "string" &&
        block.text.length > 0 &&
        block.uri.length > 0 &&
        !/["\r\n]/.test(block.uri)
      ) {
        out.push(`${block.uri}\n<context ref="${block.uri}">\n\n</context>`)
      } else {
        out.push(
          block.uri
            ? referenceToMarkdown({
                refType: "file",
                id: block.uri,
                label: block.uri,
                uri: block.uri,
                meta: { fileKind: "file" },
              })
            : "[]()"
        )
      }
    } else if (block.type === "resource_link") {
      out.push(
        block.uri
          ? referenceToMarkdown({
              refType: "file",
              id: block.name,
              label: block.name,
              uri: block.uri,
              meta: { fileKind: "file" },
            })
          : `[${block.name}]()`
      )
    }
  }
  return out
}

const CLAUDE_MCP_PROMPT_RE = /^\/mcp:([^:\s]+):(\S+)(?:\s+([\s\S]*))?$/

/**
 * Mirror `claude_mcp_prompt_transcript_text` in `background_watch.rs`:
 * claude-agent-acp rewrites `/mcp:<server>:<prompt> <args>` at the start of
 * the first text block into `/mcp__<normalized_server>__<prompt> <args>`,
 * replacing every UTF-16 code unit outside `[A-Za-z0-9_-]` in `<server>`
 * with `_`. Leading whitespace is intentionally not matched so
 * `" /mcp:..."` stays verbatim on both sides.
 */
function normalizeClaudeMcpPromptText(text: string): string {
  const match = CLAUDE_MCP_PROMPT_RE.exec(text)
  if (!match) return text
  const server = match[1].replace(/[^A-Za-z0-9_-]/g, "_")
  const prompt = match[2]
  const args = match[3] ? match[3].trim() : ""
  return args
    ? `/mcp__${server}__${prompt} ${args}`
    : `/mcp__${server}__${prompt}`
}

/**
 * Normalize text blocks and embedded `<context ref="...">` blocks into a
 * shared `{ text, resources }` prompt signature.
 *
 * Strips non-fenced `<context ref="...">...</context>` blocks (plus their
 * stand-in URI, whether glued immediately before the block as codex-acp
 * emits or placed in its own standalone text block) and normalizes Claude MCP
 * `/mcp:<server>:<prompt>` aliases at the start of the first non-empty text
 * block so ACP-native drafts and persisted parser projections compare equal.
 */
export function normalizePromptTextAndResources(
  textBlocks: readonly string[]
): { text: string; resources: string[] } {
  const resources: string[] = []
  const standInCounts = new Map<string, number>()

  for (const rawText of textBlocks) {
    let cursor = 0
    CONTEXT_BLOCK_RE.lastIndex = 0
    for (const match of rawText.matchAll(CONTEXT_BLOCK_RE)) {
      const start = match.index ?? cursor
      const ref = (match[1] ?? "").trim()
      if (!ref || insideFence(rawText, start)) continue
      resources.push(ref)
      // A stand-in glued immediately before `<context>` inside the same text
      // block is paired locally in pass 2, so only unglued blocks claim a
      // separate standalone stand-in block.
      if (!rawText.slice(cursor, start).trimEnd().endsWith(ref)) {
        standInCounts.set(ref, (standInCounts.get(ref) ?? 0) + 1)
      }
      cursor = start + match[0].length
    }
  }

  const remaining: string[] = []
  for (const rawText of textBlocks) {
    const trimmed = rawText.trim()
    const standInCount = standInCounts.get(trimmed) ?? 0
    if (standInCount > 0) {
      standInCounts.set(trimmed, standInCount - 1)
      continue
    }

    let out = ""
    let cursor = 0
    CONTEXT_BLOCK_RE.lastIndex = 0
    for (const match of rawText.matchAll(CONTEXT_BLOCK_RE)) {
      const start = match.index ?? cursor
      const ref = (match[1] ?? "").trim()
      if (!ref || insideFence(rawText, start)) continue
      let before = rawText.slice(cursor, start)
      const beforeTrimmed = before.trimEnd()
      if (beforeTrimmed.endsWith(ref)) {
        before = beforeTrimmed.slice(0, beforeTrimmed.length - ref.length)
      }
      out += before
      cursor = start + match[0].length
    }
    out += rawText.slice(cursor)
    remaining.push(out)
  }

  const firstNonEmptyIdx = remaining.findIndex(
    (segment) => segment.trim().length > 0
  )
  if (firstNonEmptyIdx !== -1) {
    remaining[firstNonEmptyIdx] = normalizeClaudeMcpPromptText(
      remaining[firstNonEmptyIdx]
    )
  }

  return {
    text: remaining.join("\n").split(/\s+/).filter(Boolean).join(" "),
    resources,
  }
}

/**
 * The projected `{ text, resources }` sent on the wire for `draft` (mirroring
 * `project_user_prompt_block` in `codeg-history`), excluding display-only
 * placeholders such as `"Attached 1 attachment"` on image-only sends or
 * synthetic `codeg://embedded/...` display links.
 */
export function getPromptDraftWireProjection(draft: PromptDraft): {
  text: string
  resources: string[]
} {
  return normalizePromptTextAndResources(projectPromptDraftTextBlocks(draft))
}

/**
 * The title a new conversation starts with, until its agent names it: the
 * draft's display text the way a title displays (`formatConversationTitle`
 * folds each reference link to its label), cut to `max` characters.
 *
 * Folded BEFORE it is cut. A badge's link can be long — the one for a page the
 * built-in browser handed over carries the page's address — and a cut inside
 * one leaves a link that no longer folds, so the tab and the sidebar showed
 * raw `[Page screenshot](codeg://embedded/…` until the real title arrived.
 */
export function promptDraftTitleSeed(
  draft: PromptDraft,
  attachedResourcesFallback: string,
  max = 80
): string {
  const primary = extractPrimaryUserText(
    getPromptDraftDisplayText(draft, attachedResourcesFallback)
  )
  const foldedRaw = foldReferenceLinks(primary.text)
  const folded = (
    primary.hasQuote ? foldedRaw.replace(/\s+/g, " ") : foldedRaw
  ).trim()
  // Links whose labels are blank fold to nothing; a title still says something.
  return (folded || attachedResourcesFallback).slice(0, max)
}

/**
 * Whether a draft carries more than plain text (image attachments, file
 * badges) and therefore has to ride the wire as a full block list.
 *
 * Exported because it is also an ELIGIBILITY fact, not just an encoding one:
 * only the native `_session/steering` wire takes blocks, so a surface that
 * offers a mid-turn send on a pull-tool session must not offer it for a draft
 * this returns true for (the backend rejects it with `NoActiveTurn`). Shared
 * with {@link buildSteerPayload} so the affordance and the encoding can never
 * disagree about what "more than text" means.
 */
export function draftRidesBlocks(draft: PromptDraft): boolean {
  return draft.blocks.some((b) => b.type !== "text")
}

/**
 * Encode a draft for the live-feedback (steering) wire — the SINGLE place
 * this encoding lives, shared by the composer's mid-turn send and the queue
 * row's click-to-insert so the two can never drift.
 *
 * Returns `null` when there is nothing to steer (no text at all). Otherwise:
 * - `blocks` carries the FULL block list only when the draft holds more than
 *   plain text (image attachments, file badges). Only the native
 *   `_session/steering` wire takes blocks — the pull path rejects them as
 *   `NoActiveTurn`, which callers handle as their turn-end fallback.
 * - `text` is the recorded/display form: the draft's display text when
 *   blocks ride along, else the joined text blocks, trimmed.
 */
export function buildSteerPayload(draft: PromptDraft): {
  text: string
  blocks?: PromptInputBlock[]
} | null {
  const blocks = draftRidesBlocks(draft) ? draft.blocks : undefined
  const text = blocks
    ? draft.displayText
    : draft.blocks
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n")
        .trim()
  if (!text) return null
  return { text, ...(blocks ? { blocks } : {}) }
}

export function buildUserMessageTextPartsFromDraft(
  draft: PromptDraft,
  attachedResourcesFallback: string
): AdaptedContentPart[] {
  return [
    {
      type: "text",
      text: getPromptDraftDisplayText(draft, attachedResourcesFallback),
    },
  ]
}

export function extractUserResourcesFromDraft(
  draft: PromptDraft
): UserResourceDisplay[] {
  const linked = draft.blocks.filter(isResourceLinkBlock).map((resource) => ({
    name: resource.name,
    uri: resource.uri,
    mime_type: resource.mime_type ?? null,
  }))
  const embedded = draft.blocks
    .filter(isEmbeddedResourceBlock)
    // An image-mime embedded resource surfaces as a thumbnail (via
    // `extractUserImagesFromDraft`), not a resource chip.
    .filter((resource) => !isImageResourceBlock(resource))
    .map((resource) => ({
      name: deriveResourceNameFromUri(resource.uri),
      uri: resource.uri,
      mime_type: resource.mime_type ?? null,
    }))
  return [...linked, ...embedded]
}

function deriveImageName(
  uri: string | null | undefined,
  mimeType: string
): string {
  if (uri && uri.trim().length > 0) {
    const name = deriveResourceNameFromUri(uri)
    if (name !== "resource") return name
  }
  const ext = mimeType.split("/")[1]?.split("+")[0] ?? "image"
  return `image.${ext}`
}

export function extractUserImagesFromDraft(
  draft: PromptDraft
): UserImageDisplay[] {
  const native = draft.blocks.filter(isImageBlock).map((image) => ({
    name: deriveImageName(image.uri, image.mime_type),
    data: image.data,
    mime_type: image.mime_type,
    uri: image.uri ?? null,
  }))
  // Grok-style images ride as embedded `resource` blocks (image mime + blob);
  // surface them as thumbnails too, reading the bytes from `blob`.
  const embedded = draft.blocks
    .filter(isImageResourceBlock)
    .map((resource) => ({
      name: deriveImageName(resource.uri, resource.mime_type),
      data: resource.blob,
      mime_type: resource.mime_type,
      uri: resource.uri,
    }))
  return [...native, ...embedded]
}
