import { stripUploadedImagePayloads } from "@/lib/api"
import { isRelayEmbedded } from "@/lib/relay/embedded"
import { currentPageId } from "@/lib/page-id"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import {
  getActiveRemoteConnectionId,
  isDesktop,
  getServerBaseUrl,
} from "@/lib/transport"
import type { AgentType, PromptDraft, PromptInputBlock } from "@/lib/types"
import { randomUUID } from "@/lib/utils"

// The messages waiting to be sent or on their way, in localStorage, so that a
// reload, a closed window or a crash loses none of them. Every page (a window,
// a browser tab) writes a list of its own per conversation; one that is gone
// leaves its lists behind, and the page that opens the conversation next takes
// them over. Only to show them, and to ask about those that were on their way:
// a restored message is never sent by itself.
//
// Storage that is full or switched off costs only this: the messages go on in
// memory, and nobody is told.

/** A conversation's id, or the draft tab a new conversation is written in. */
export type PromptOwner = number | `draft:${string}`

export function draftOwner(tabId: string): PromptOwner {
  return `draft:${tabId}`
}

/** `not_sent`: it certainly never reached the agent. `unconfirmed`: nothing
 *  has said yet whether it did. `unknown`: nobody can say. */
export type UnsentDelivery = "not_sent" | "unconfirmed" | "unknown"

/** A message that went to the backend before. Sent again under the same id, it
 *  goes out once at most. */
export interface SentBefore {
  opId: string
  sentAt: number
}

export interface UnsentPrompt {
  /** The id it was sent under (`clientMessageId`), or its queued row's. */
  opId: string
  draft: PromptDraft
  modeId: string | null
  /** The agent it was written for: its mode, and how it calls a skill, are that
   *  one's (`fitToAgent`). */
  agent?: AgentType
  delivery: UnsentDelivery
  /** When it first went to a backend that keeps a record of messages. Absent
   *  when it never did, or went to an older one: then nobody can be asked. */
  sentAt?: number
  /** Not shown for the moment: the answer to what became of it is due. */
  asking?: boolean
  /** Why, when something said so. */
  reason: string | null
  /** The backend kept what was to be sent and `draft` is only its display
   *  copy: good for writing the message again, not for sending. */
  held?: boolean
  /** An attachment was too large to store and is missing from `draft`. */
  attachmentsLost?: boolean
}

interface StoredList {
  savedAt: number
  rows: UnsentPrompt[]
}

const LIST_PREFIX = "codeg:queue:"
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Pictures are stored while a list stays under this: all of Codeg's settings
 *  and drafts share the few megabytes a browser gives a page. */
const MAX_CHARS_WITH_PICTURES = 1_000_000

/** Whether the backend can be asked about `prompt`: its record goes back a
 *  little further than these lists. */
export function isOnRecord(prompt: { sentAt?: number }): boolean {
  return prompt.sentAt !== undefined && Date.now() - prompt.sentAt <= MAX_AGE_MS
}

/** How `prompt` is sent again. One nobody can say anything of goes out anew,
 *  under an id of its own: the user has decided that. */
export function sentBefore(prompt: UnsentPrompt): SentBefore | undefined {
  const { opId, sentAt } = prompt
  return sentAt !== undefined &&
    isOnRecord(prompt) &&
    prompt.delivery !== "unknown"
    ? { opId, sentAt }
    : undefined
}

const QUEUE_STORAGE_PREFIX = "codeg:message-queue:v1:"
const QUEUE_OWNER_LEASE_MS = 5 * 60_000
interface PersistedQueueRecord {
  v: 2
  ownerId: string | null
  updatedAt: number
  items: QueuedMessage[]
}
function getQueueBackendScope(): string | null {
  // Embedded relay-shell frames share the relay origin across paired hosts
  // (including host replacement on self-hosted relays) without exposing a
  // synchronous host id to the frame; skip localStorage persistence/recovery
  // there rather than risking cross-host replay.
  if (isRelayEmbedded()) return null
  const remoteId = getActiveRemoteConnectionId()
  if (remoteId != null) {
    const baseUrl = getServerBaseUrl()
    return baseUrl
      ? `remote-${remoteId}:${encodeURIComponent(baseUrl)}`
      : `remote-${remoteId}`
  }
  return "local"
}

function legacyQueueStorageKey(
  storageKey: string,
  backendScope: string
): string | null {
  if (backendScope !== "local") return null
  return `${QUEUE_STORAGE_PREFIX}${storageKey}`
}

function queueStorageBucketPrefix(
  storageKey: string,
  backendScope: string
): string {
  return `${QUEUE_STORAGE_PREFIX}${backendScope}:${storageKey}::`
}
function isValidQueuedMessage(raw: unknown): raw is QueuedMessage {
  if (!raw || typeof raw !== "object") return false
  const item = raw as Partial<QueuedMessage>
  if (typeof item.id !== "string" || !item.id) return false
  if (item.modeId !== null && typeof item.modeId !== "string") return false
  if (!item.draft || typeof item.draft !== "object") return false
  const draft = item.draft as Partial<PromptDraft>
  return Array.isArray(draft.blocks) && typeof draft.displayText === "string"
}

function parsePersistedRecord(raw: string | null): PersistedQueueRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      const items: QueuedMessage[] = []
      for (const entry of parsed) {
        if (!isValidQueuedMessage(entry)) continue
        items.push(entry)
      }
      return { v: 2, ownerId: null, updatedAt: 0, items }
    }
    if (!parsed || typeof parsed !== "object") return null
    const rec = parsed as Partial<PersistedQueueRecord>
    if (!Array.isArray(rec.items)) return null
    const items: QueuedMessage[] = []
    for (const entry of rec.items) {
      if (!isValidQueuedMessage(entry)) continue
      items.push(entry)
    }
    return {
      v: 2,
      ownerId: typeof rec.ownerId === "string" ? rec.ownerId : null,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
      items,
    }
  } catch {
    return null
  }
}

function isClaimedByAnotherWindow(
  record: PersistedQueueRecord,
  myOwnerId: string
): boolean {
  if (!record.ownerId || record.ownerId === myOwnerId) return false
  return Date.now() - record.updatedAt < QUEUE_OWNER_LEASE_MS
}

/** Transfer dormant fork queues into the unsent tray. Never replay the
 * server-issued prompt handle or start an old send without the user. */
function takeLegacy(
  owner: PromptOwner,
  take: (rows: UnsentPrompt[]) => boolean
) {
  const backend = getQueueBackendScope()
  if (!backend) return
  const key =
    typeof owner === "number" ? `conv:${owner}` : `tab:${owner.slice(6)}`
  const legacy = legacyQueueStorageKey(key, backend)
  const keys = storedKeys(queueStorageBucketPrefix(key, backend))
  if (legacy) keys.push(legacy)
  for (const name of keys) {
    const raw = localStorage.getItem(name)
    const rec = parsePersistedRecord(raw)
    if (
      !rec?.items.length ||
      isClaimedByAnotherWindow(rec, currentPageId() ?? "")
    )
      continue
    const items = Array.from(
      new Map(rec.items.map((item) => [item.id, item])).values()
    )
    if (
      take(
        items.map(({ id, draft, modeId }) => ({
          opId: id,
          draft,
          modeId,
          delivery: "not_sent",
          reason: null,
        }))
      ) &&
      raw === localStorage.getItem(name)
    )
      localStorage.removeItem(name)
  }
}

function inMemoryOnly(owner: PromptOwner) {
  return (
    (typeof owner === "string" && owner.startsWith("draft:surface:")) ||
    isRelayEmbedded()
  )
}

/** `codeg:queue:<backend>:<owner>:<page>`. */
function listKey(owner: PromptOwner, page: string): string {
  return `${LIST_PREFIX}${getQueueBackendScope()}:${owner}:${page}`
}

function storedKeys(prefix: string): string[] {
  const keys: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith(prefix)) keys.push(key)
  }
  return keys
}

/** The list under `key`. One that can't be read, or that nobody opened for a
 *  month, is dropped. */
function readList(
  key: string,
  json = localStorage.getItem(key)
): UnsentPrompt[] | null {
  if (json === null) return null
  try {
    const { savedAt, rows } = JSON.parse(json) as Partial<StoredList>
    if (
      Array.isArray(rows) &&
      typeof savedAt === "number" &&
      Date.now() - savedAt <= MAX_AGE_MS
    ) {
      return rows
    }
  } catch {
    // Not a list of ours.
  }
  localStorage.removeItem(key)
  return null
}

// ── Pages ───────────────────────────────────────────────────────────────────

/** This page, new on every load. */
let pageId: string | null = null

const PAGES_CHANNEL = "codeg:queue-pages"
/** How long a page that goes on has to say so, and one that is on its way out
 *  to be gone. */
const MOMENT_MS = 1000

/** `ask`: is this page still there? `here`: it is. */
type PageMessage = { ask?: string; here?: string }

function webLocks(): LockManager | null {
  return typeof navigator !== "undefined" && "locks" in navigator
    ? navigator.locks
    : null
}

function pagesChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === "undefined"
    ? null
    : new BroadcastChannel(PAGES_CHANNEL)
}

function pageLock(page: string): string {
  return `codeg:queue-page:${page}`
}

function thisPage(): string {
  if (pageId !== null) return pageId
  const id = randomUUID()
  pageId = id
  void holdLock(id)
  answerFor(id)
  try {
    // Reading clears out the old ones.
    storedKeys(`${LIST_PREFIX}${getQueueBackendScope()}:`).forEach((key) =>
      readList(key)
    )
  } catch {
    // No storage here.
  }
  return id
}

/** Tells the other pages this one lives: the browser takes the lock back when
 *  the page goes, however it goes. */
async function holdLock(page: string): Promise<void> {
  try {
    await webLocks()?.request(pageLock(page), () => new Promise(() => {}))
  } catch {
    // Refused in this page: then it can't ask about the others either.
  }
}

/** The same where there are no Web Locks: a page opened over plain HTTP, as on
 *  the local network, has none. */
function answerFor(page: string): void {
  const channel = pagesChannel()
  if (!channel) return
  channel.onmessage = ({ data }: MessageEvent<PageMessage>) => {
    if (data.ask === page) {
      channel.postMessage({ here: page } satisfies PageMessage)
    }
  }
}

function answers(page: string): Promise<boolean> {
  const channel = pagesChannel()
  if (!channel) return Promise.resolve(false)
  return new Promise((resolve) => {
    const settle = (here: boolean) => {
      clearTimeout(timer)
      channel.close()
      resolve(here)
    }
    const timer = setTimeout(() => settle(false), MOMENT_MS)
    channel.onmessage = ({ data }: MessageEvent<PageMessage>) => {
      if (data.here === page) settle(true)
    }
    channel.postMessage({ ask: page } satisfies PageMessage)
  })
}

/** Runs `act` if `page` is gone. */
async function ifPageIsGone(page: string, act: () => void): Promise<void> {
  const locks = webLocks()
  if (locks) {
    const waiting = new AbortController()
    const timer = setTimeout(() => waiting.abort(), MOMENT_MS)
    try {
      // The page this one was reloaded from may still be going: hence a wait.
      await locks.request(pageLock(page), { signal: waiting.signal }, act)
      return
    } catch {
      // It goes on. Otherwise this page is refused its locks.
      if (waiting.signal.aborted) return
    } finally {
      clearTimeout(timer)
    }
  }
  if (!(await answers(page))) act()
}

// ── Lists ───────────────────────────────────────────────────────────────────

/** `row` without the data it carries itself: its text and the files it names
 *  stay. An uploaded picture is such a file, its data only the preview. */
function withoutInlineData(row: UnsentPrompt): UnsentPrompt {
  const blocks = stripUploadedImagePayloads(
    row.draft.blocks,
    !isDesktop() || getActiveRemoteConnectionId() !== null
  )
  const kept = blocks.filter((block) => !hasInlineData(block))
  return {
    ...row,
    draft: { ...row.draft, blocks: kept },
    ...(kept.length < blocks.length ? { attachmentsLost: true } : {}),
  }
}

function hasInlineData(block: PromptInputBlock): boolean {
  if (block.type === "image") return block.data.length > 0
  return block.type === "resource" && Boolean(block.blob)
}

function writeList(key: string, json: string): boolean {
  try {
    localStorage.setItem(key, json)
    return true
  } catch {
    return false
  }
}

function listJson(rows: readonly UnsentPrompt[]): string {
  return JSON.stringify({ savedAt: Date.now(), rows })
}

// Keep a recovery source until the receiving page can save the whole
// list (or the user clears it). Only a failed handover retains a snapshot.
// Never remove a newer value another window wrote under the same key.
const pendingSources = new Map<string, Map<string, string>>()

function finishHandover(own: string): void {
  const sources = pendingSources.get(own)
  if (!sources) return
  for (const [key, original] of sources) {
    if (localStorage.getItem(key) === original) localStorage.removeItem(key)
  }
  pendingSources.delete(own)
}

/** Stores what waits for `owner` in this page, in place of what was stored
 *  before. False when it didn't all fit. */
export function saveWaitingPrompts(
  owner: PromptOwner,
  rows: readonly UnsentPrompt[]
): boolean {
  // Nothing was ever stored.
  if (inMemoryOnly(owner)) return false
  if (rows.length === 0 && pageId === null) return true
  try {
    const key = listKey(owner, thisPage())
    if (rows.length === 0) {
      localStorage.removeItem(key)
      finishHandover(key)
      return true
    }
    const json = listJson(rows)
    if (json.length <= MAX_CHARS_WITH_PICTURES && writeList(key, json)) {
      finishHandover(key)
      return true
    }
    // setItem replaces in place. Deleting first would lose the only copy
    // if even the reduced list cannot be saved.
    if (!writeList(key, listJson(rows.map(withoutInlineData)))) {
      const before = readList(key) ?? []
      // No room for the new ones: those that were stored stay stored.
      const waiting = new Set(rows.map((row) => row.opId))
      const kept = before.filter((row) => waiting.has(row.opId))
      if (kept.length === 0) localStorage.removeItem(key)
      else if (kept.length !== before.length) writeList(key, listJson(kept))
    }
  } catch {
    // No storage here.
  }
  return false
}

/**
 * Hands over what pages that are gone left for `owner`. `take` adds the rows
 * to this page's and stores them (true: all of it) before the old list is
 * removed, so a crash in between shows a message twice and loses none; it may
 * be given the same rows again.
 */
export async function takeLeftPrompts(
  owner: PromptOwner,
  take: (rows: UnsentPrompt[]) => boolean
): Promise<void> {
  try {
    if (inMemoryOnly(owner)) return
    const backend = getQueueBackendScope()
    const own = listKey(owner, thisPage())
    takeLegacy(owner, take)
    const prefix = listKey(owner, "")
    await Promise.all(
      storedKeys(prefix)
        .filter((key) => key !== own)
        .map((key) =>
          ifPageIsGone(key.slice(prefix.length), () => {
            if (backend !== getQueueBackendScope()) return
            const original = localStorage.getItem(key)
            if (original === null) return
            const rows = readList(key, original)
            if (!rows) return
            const stored = take(rows)
            if (
              backend !== getQueueBackendScope() ||
              localStorage.getItem(key) !== original
            )
              return
            if (stored) {
              localStorage.removeItem(key)
            } else {
              const pending =
                pendingSources.get(own) ?? new Map<string, string>()
              pending.set(key, original)
              pendingSources.set(own, pending)
            }
          })
        )
    )
  } catch {
    // No storage here.
  }
}

/** Drops what any page stored for `owner`: its conversation was deleted. */
export function forgetWaitingPrompts(owner: PromptOwner): void {
  try {
    if (inMemoryOnly(owner)) return
    if (pageId !== null) pendingSources.delete(listKey(owner, pageId))
    for (const key of storedKeys(listKey(owner, ""))) {
      localStorage.removeItem(key)
    }
  } catch {
    // No storage here.
  }
}
