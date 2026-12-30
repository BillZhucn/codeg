"use client"

import type { JSONContent } from "@tiptap/core"

import { isRelayEmbedded } from "@/lib/relay/embedded"
import { getActiveRemoteConnectionId, getServerBaseUrl } from "@/lib/transport"
import { isTauriRuntime } from "@/lib/transport/detect"

import { sanitizeComposerDraftDoc } from "./composer-draft-sanitize"
import {
  isValidQuoteSelectionAnchor,
  type QuoteSelectionAnchor,
} from "./selection-quote-anchor"

interface PersistedDraftState {
  text: string
}

export interface PersistedQuoteItem {
  text: string
  comment?: string
  anchor?: QuoteSelectionAnchor
}

/**
 * A stored quote entry in a v2 draft: plain `string` when carrying only quote
 * text (100% backwards-compatible with pre-comment v2 drafts), or an object
 * when carrying an optional bound `comment` and/or transcript `anchor`.
 */
export type DraftQuoteEntry = string | PersistedQuoteItem

/** v2 draft payload: the composer's Tiptap document (preserves reference badges,
 *  which a Markdown round-trip would downgrade to plain links) plus optional
 *  detached quote chips rendered above the editor. */
interface PersistedDraftStateV2 {
  doc: JSONContent
  quotes?: DraftQuoteEntry[]
}

const STORAGE_PREFIX = "codeg:message-input-draft:v1"
const STORAGE_PREFIX_V2 = "codeg:message-input-draft:v2"
const draftTextCache = new Map<string, string>()
const draftDocCache = new Map<string, PersistedDraftStateV2>()
const pendingPersistDrafts = new Map<string, string>()
const pendingPersistDocs = new Map<string, PersistedDraftStateV2>()

// Desktop windows share an origin, but their conversation ids do not.
// Browsers and native mobile's per-computer loopback ports are already
// isolated by origin. Embedded relay frames share an origin without a
// stable host id. Keep their drafts only for the lifetime of this frame.
const FRAME_PREFIX = "frame:"
function draftScope(): string {
  if (isRelayEmbedded()) return FRAME_PREFIX
  if (!isTauriRuntime()) return ""
  const id = getActiveRemoteConnectionId()
  if (id === null) return "local:"
  return "remote-" + id + ":" + encodeURIComponent(getServerBaseUrl()) + ":"
}

function canPersist(key: string): boolean {
  return typeof window !== "undefined" && !key.startsWith(FRAME_PREFIX)
}

export function draftQuoteEntryToItem(
  entry: DraftQuoteEntry
): PersistedQuoteItem {
  if (typeof entry === "string") return { text: entry }
  const comment =
    typeof entry.comment === "string" && entry.comment.trim().length > 0
      ? entry.comment
      : undefined
  const anchor = isValidQuoteSelectionAnchor(entry.anchor)
    ? entry.anchor
    : undefined
  return {
    text: entry.text,
    ...(comment ? { comment } : {}),
    ...(anchor ? { anchor } : {}),
  }
}

function normalizeDraftQuotes(
  quotes?: readonly DraftQuoteEntry[]
): DraftQuoteEntry[] | undefined {
  if (!quotes || quotes.length === 0) return undefined
  const out: DraftQuoteEntry[] = []
  for (const raw of quotes) {
    if (typeof raw === "string") {
      if (raw.trim().length > 0) out.push(raw)
      continue
    }
    if (!raw || typeof raw !== "object" || typeof raw.text !== "string") {
      continue
    }
    if (raw.text.trim().length === 0) continue
    const comment =
      typeof raw.comment === "string" && raw.comment.trim().length > 0
        ? raw.comment
        : undefined
    const anchor = isValidQuoteSelectionAnchor(raw.anchor)
      ? raw.anchor
      : undefined
    if (!comment && !anchor) {
      out.push(raw.text)
    } else {
      out.push({
        text: raw.text,
        ...(comment ? { comment } : {}),
        ...(anchor ? { anchor } : {}),
      })
    }
  }
  return out.length > 0 ? out : undefined
}
let idlePersistHandle: number | null = null
let persistenceListenersBound = false

// Draft keys carry conversation, assistant and tab ids, which mean nothing to
// another backend: a remote window stores its drafts apart.
function storageKeyForDraftKey(draftKey: string): string {
  return `${STORAGE_PREFIX}:${draftKey}`
}

function storageKeyForDraftKeyV2(draftKey: string): string {
  return `${STORAGE_PREFIX_V2}:${draftKey}`
}

/** A persisted v2 payload's `doc` is only trusted when it is a ProseMirror doc
 *  root (a non-array object whose `type` is "doc"); anything else (corrupt or
 *  partial payload, array, …) is rejected so we fall back to v1 / null rather
 *  than hand garbage to the editor. */
function isTiptapDoc(value: unknown): value is JSONContent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "doc"
  )
}

function flushPendingDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (pendingPersistDrafts.size === 0 && pendingPersistDocs.size === 0) {
    idlePersistHandle = null
    return
  }

  const textEntries = Array.from(pendingPersistDrafts.entries())
  pendingPersistDrafts.clear()
  const docEntries = Array.from(pendingPersistDocs.entries())
  pendingPersistDocs.clear()
  idlePersistHandle = null

  for (const [draftKey, text] of textEntries) {
    try {
      localStorage.setItem(
        storageKeyForDraftKey(draftKey),
        JSON.stringify({ text })
      )
    } catch {
      // Ignore storage quota/permission failures.
    }
  }
  for (const [draftKey, payload] of docEntries) {
    let persisted = false
    try {
      localStorage.setItem(
        storageKeyForDraftKeyV2(draftKey),
        JSON.stringify(payload)
      )
      persisted = true
    } catch {
      // Keep the legacy v1 draft as a fallback when the v2 write fails
      // (quota / permission / serialization), so the draft is not lost.
    }
    // Only retire the legacy v1 draft once the v2 document is durably written.
    if (persisted) clearText(draftKey)
  }
}

function cancelScheduledDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (idlePersistHandle == null) return
  if ("cancelIdleCallback" in window) {
    window.cancelIdleCallback(idlePersistHandle)
  }
  idlePersistHandle = null
}

function ensurePersistenceListeners(): void {
  if (typeof window === "undefined") return
  if (persistenceListenersBound) return
  persistenceListenersBound = true

  const flushNow = () => {
    cancelScheduledDraftPersistence()
    flushPendingDraftPersistence()
  }

  window.addEventListener("pagehide", flushNow)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushNow()
    }
  })
}

function scheduleDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (idlePersistHandle != null) return

  ensurePersistenceListeners()
  if ("requestIdleCallback" in window) {
    idlePersistHandle = window.requestIdleCallback(() => {
      flushPendingDraftPersistence()
    })
    return
  }

  // Fallback for runtimes without requestIdleCallback.
  flushPendingDraftPersistence()
}

export function buildConversationDraftStorageKey(
  conversationId: number
): string {
  return `conv:${conversationId}`
}

/** Draft key for a personal assistant's input box: one draft per assistant,
 *  by its uid where it has one — an id freed by a deleted assistant can be
 *  handed to a new one, which must not open with the old one's text. */
export function buildPersonalAgentDraftStorageKey(agent: {
  id: number
  uid: string | null
}): string {
  return agent.uid ? `pa:uid:${agent.uid}` : `pa:id:${agent.id}`
}

/** Draft key prefix for an unbound (new-conversation) tab. Split groups each own
 *  their own draft tab, so the composer text is keyed PER TAB — the old shared
 *  `"new"` key made two groups' drafts overwrite each other. Draft tab ids
 *  survive a restart (they ride the group blob), so the text comes back with the
 *  tab. See {@link LEGACY_NEW_CONVERSATION_DRAFT_KEY} for the one-time handover. */
const NEW_CONVERSATION_DRAFT_PREFIX = "draft:"

/** The pre-per-tab shared key, adopted once by the first draft tab that finds
 *  no draft of its own (see {@link adoptLegacyNewConversationDraft}). */
export const LEGACY_NEW_CONVERSATION_DRAFT_KEY = "new"

export function buildNewConversationDraftStorageKey(tabId: string): string {
  return `${NEW_CONVERSATION_DRAFT_PREFIX}${tabId}`
}

/** Move a draft (v1 text + v2 doc + caches) from one key to another, e.g. when a
 *  closing draft tab hands its unsent text to the replacement draft. No-op when
 *  the source has nothing. */
export function moveMessageInputDraft(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return
  const loaded = loadMessageInputDraftV2(fromKey)
  if (!loaded) return
  if (loaded.kind === "doc") {
    saveMessageInputDraftV2(toKey, loaded.doc, loaded.quotes)
  } else {
    saveMessageInputDraft(toKey, loaded.markdown)
  }
  clearMessageInputDraftV2(fromKey)
}

let legacyDraftAdopted = false

/** One-shot migration: hand the pre-per-tab shared draft to the first draft tab
 *  that has none of its own, so an in-flight draft is not stranded by the
 *  upgrade. A draft tab that already carries its own text passes without
 *  consuming the handover (the next empty one takes it); once there is nothing
 *  left to hand over, the whole path retires for the session. */
export function adoptLegacyNewConversationDraft(toKey: string): void {
  if (draftScope() || legacyDraftAdopted) return
  if (!loadMessageInputDraftV2(LEGACY_NEW_CONVERSATION_DRAFT_KEY)) {
    legacyDraftAdopted = true
    return
  }
  if (loadMessageInputDraftV2(toKey)) return
  legacyDraftAdopted = true
  moveMessageInputDraft(LEGACY_NEW_CONVERSATION_DRAFT_KEY, toKey)
}

/** Test seam: re-arms the one-shot legacy adoption. */
export function resetLegacyDraftAdoptionForTests(): void {
  legacyDraftAdopted = false
}

/**
 * Drop persisted per-tab drafts whose tab no longer exists — a crash (or an
 * older build) can leave keys behind that nothing will ever clear. Scheduled on
 * idle and run once per launch by the tab store, right after hydration. Only
 * this window's backend's: the tabs of the others aren't known here.
 *
 * The live set is a THUNK, read when the sweep actually runs: idle can land well
 * after the call, and a draft created in between (post-hydration recovery, the
 * user hitting "+") would otherwise look orphaned and lose its text.
 */
export function sweepOrphanDraftKeys(
  getLiveDraftTabIds: () => Set<string>
): void {
  if (typeof window === "undefined") return
  const scope = draftScope()
  if (scope === FRAME_PREFIX) return
  const run = () => {
    if (scope !== draftScope()) return
    const liveDraftTabIds = getLiveDraftTabIds()
    // Track both halves: the storage key to remove and the draft key whose
    // caches must go with it (they can't be derived from each other by string
    // search — the storage prefix itself contains "draft:").
    const stale: { storageKey: string; draftKey: string }[] = []
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key) continue
        for (const prefix of [STORAGE_PREFIX, STORAGE_PREFIX_V2]) {
          const head = `${prefix}:${scope}${NEW_CONVERSATION_DRAFT_PREFIX}`
          if (!key.startsWith(head)) continue
          const tabId = key.slice(head.length)
          if (liveDraftTabIds.has(tabId)) continue
          stale.push({
            storageKey: key,
            draftKey: scope + buildNewConversationDraftStorageKey(tabId),
          })
        }
      }
      for (const { storageKey } of stale) localStorage.removeItem(storageKey)
    } catch {
      /* ignore storage access failures */
    }
    for (const { draftKey } of stale) {
      draftTextCache.delete(draftKey)
      draftDocCache.delete(draftKey)
      pendingPersistDrafts.delete(draftKey)
      pendingPersistDocs.delete(draftKey)
    }
  }
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(() => run())
    return
  }
  run()
}

function loadText(draftKey: string): string | null {
  const cached = draftTextCache.get(draftKey)
  if (typeof cached === "string") return cached
  if (!canPersist(draftKey)) return null

  try {
    const raw = localStorage.getItem(storageKeyForDraftKey(draftKey))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedDraftState>
    if (typeof parsed.text !== "string") return null
    draftTextCache.set(draftKey, parsed.text)
    return parsed.text
  } catch {
    return null
  }
}

export function saveMessageInputDraft(key: string, text: string): void {
  const draftKey = draftScope() + key
  if (text.length === 0) {
    clearText(draftKey)
    return
  }

  if (draftTextCache.get(draftKey) === text) return
  draftTextCache.set(draftKey, text)
  if (!canPersist(draftKey)) return

  pendingPersistDrafts.set(draftKey, text)
  scheduleDraftPersistence()
}

export function clearMessageInputDraft(key: string): void {
  clearText(draftScope() + key)
}

function clearText(draftKey: string): void {
  draftTextCache.delete(draftKey)
  pendingPersistDrafts.delete(draftKey)
  if (!canPersist(draftKey)) return

  try {
    localStorage.removeItem(storageKeyForDraftKey(draftKey))
  } catch {
    /* ignore */
  }
}

/**
 * Result of loading a v2 draft: a parsed composer document, a legacy v1 Markdown
 * string to hydrate via `setText` (migration), or null when no draft exists.
 */
export type LoadedDraftV2 =
  | { kind: "doc"; doc: JSONContent; quotes?: DraftQuoteEntry[] }
  | { kind: "legacyMarkdown"; markdown: string }
  | null

/**
 * Load the persisted composer draft for a key. Prefers the v2 document; falls
 * back to a v1 text draft (returned as `legacyMarkdown` for the host to hydrate
 * as Markdown), or null. The v1 draft is left in place on read — it is only
 * cleared once a v2 document is actually saved ({@link saveMessageInputDraftV2}),
 * so an unedited migration is never lost.
 */
export function loadMessageInputDraftV2(key: string): LoadedDraftV2 {
  return loadDoc(draftScope() + key)
}

function loadDoc(draftKey: string): LoadedDraftV2 {
  const cached = draftDocCache.get(draftKey)
  if (cached) {
    return cached.quotes
      ? { kind: "doc", doc: cached.doc, quotes: cached.quotes }
      : { kind: "doc", doc: cached.doc }
  }

  if (canPersist(draftKey)) {
    try {
      const raw = localStorage.getItem(storageKeyForDraftKeyV2(draftKey))
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedDraftStateV2>
        if (isTiptapDoc(parsed?.doc)) {
          // Down-migrate a draft saved by the old rich-text composer: a stale
          // heading/list/codeBlock/mark would otherwise make `setContent`
          // silently discard the WHOLE doc (losing the user's text and badges).
          // A draft already in the plain-text schema passes through untouched.
          const doc = sanitizeComposerDraftDoc(parsed.doc)
          const quotes = Array.isArray(parsed.quotes)
            ? normalizeDraftQuotes(parsed.quotes)
            : undefined
          const payload: PersistedDraftStateV2 = quotes
            ? { doc, quotes }
            : { doc }
          draftDocCache.set(draftKey, payload)
          return quotes ? { kind: "doc", doc, quotes } : { kind: "doc", doc }
        }
      }
    } catch {
      // Fall through to the legacy v1 draft.
    }
  }

  const legacy = loadText(draftKey)
  if (legacy != null && legacy.length > 0) {
    return { kind: "legacyMarkdown", markdown: legacy }
  }
  return null
}

/**
 * Persist the composer document for a key (v2). The host calls this only for a
 * non-empty document (or non-empty quotes) and {@link clearMessageInputDraftV2}
 * otherwise. The in-memory `draftDocCache` makes the v2 document win
 * immediately; any legacy v1 text draft is only removed once the v2 write is
 * durably flushed (see the flush path), so a deferred write that later fails
 * cannot lose the draft.
 */
export function saveMessageInputDraftV2(
  key: string,
  doc: JSONContent,
  quotes?: readonly DraftQuoteEntry[]
): void {
  const draftKey = draftScope() + key
  const normalizedQuotes = normalizeDraftQuotes(quotes)
  const payload: PersistedDraftStateV2 = normalizedQuotes
    ? { doc, quotes: normalizedQuotes }
    : { doc }
  draftDocCache.set(draftKey, payload)
  if (!canPersist(draftKey)) return

  pendingPersistDocs.set(draftKey, payload)
  scheduleDraftPersistence()
}

export function clearMessageInputDraftV2(key: string): void {
  clearDoc(draftScope() + key)
}

function clearDoc(draftKey: string): void {
  draftDocCache.delete(draftKey)
  pendingPersistDocs.delete(draftKey)
  // Also drop any legacy v1 draft so a cleared composer stays cleared.
  clearText(draftKey)
  if (!canPersist(draftKey)) return

  try {
    localStorage.removeItem(storageKeyForDraftKeyV2(draftKey))
  } catch {
    /* ignore */
  }
}

// A pre-isolation desktop draft may belong to any server. Only offer it
// for explicit recovery, never hydrate it or sweep it automatically.
export function legacyDraftKey(key: string): string | null {
  if (!isTauriRuntime() || isRelayEmbedded()) return null
  const candidates = key.startsWith(NEW_CONVERSATION_DRAFT_PREFIX)
    ? [key, LEGACY_NEW_CONVERSATION_DRAFT_KEY]
    : [key]
  try {
    return (
      candidates.find(
        (candidate) =>
          localStorage.getItem(storageKeyForDraftKeyV2(candidate)) ||
          localStorage.getItem(storageKeyForDraftKey(candidate))
      ) ?? null
    )
  } catch {
    return null
  }
}

/** Recheck both keys at the click. Retire the old entry only after a
 * synchronous successful copy. Quota failure leaves it available to retry. */
export function recoverLegacyDraft(key: string, source: string): LoadedDraftV2 {
  if (legacyDraftKey(key) !== source || loadMessageInputDraftV2(key))
    return null
  const loaded = loadDoc(source)
  if (!loaded) return null
  const target = draftScope() + key
  try {
    if (loaded.kind === "doc") {
      localStorage.setItem(
        storageKeyForDraftKeyV2(target),
        JSON.stringify({
          doc: loaded.doc,
          quotes: loaded.quotes,
        })
      )
    } else {
      localStorage.setItem(
        storageKeyForDraftKey(target),
        JSON.stringify({ text: loaded.markdown })
      )
    }
    clearDoc(source)
    return loaded
  } catch {
    return null
  }
}

/**
 * Mounted composers holding content their saved draft may not show (yet):
 * text still inside the save debounce, or image attachments, which are never
 * saved. Keyed by draft key, then by composer, since two composers can share
 * a key. Lets code that tidies drafts away tell a blank draft from one the
 * user is writing in, which the saved draft alone cannot.
 */
const liveComposerContent = new Map<string, Set<string>>()

export function setLiveComposerContent(
  draftKey: string,
  composerId: string,
  hasContent: boolean
): void {
  const scopedKey = draftScope() + draftKey
  const composers = liveComposerContent.get(scopedKey) ?? new Set<string>()
  if (hasContent) composers.add(composerId)
  else composers.delete(composerId)
  if (composers.size > 0) liveComposerContent.set(scopedKey, composers)
  else liveComposerContent.delete(scopedKey)
}

export function hasLiveComposerContent(draftKey: string): boolean {
  return liveComposerContent.has(draftScope() + draftKey)
}
