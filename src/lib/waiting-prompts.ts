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
// reload, a closed window or a crash can recover them. Every page (a window,
// a browser tab) owns separate rows for each conversation; one that is gone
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
  /** Last user message id already in the transcript when this send began. */
  afterMessage?: string | null
  /** Count of user messages with matching text already present when this send
   *  began, used when native history ids differ from live session ids. */
  priorMatches?: number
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
  order?: number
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

function inMemoryOnly(owner: PromptOwner) {
  return (
    (typeof owner === "string" && owner.startsWith("draft:surface:")) ||
    isRelayEmbedded()
  )
}

/** Old lists end in the page id. New rows add a unique slot after "~". */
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
): StoredList | null {
  if (json === null) return null
  try {
    const { savedAt, rows, order } = JSON.parse(json) as Partial<StoredList>
    if (
      Array.isArray(rows) &&
      typeof savedAt === "number" &&
      Date.now() - savedAt <= MAX_AGE_MS
    ) {
      return { savedAt, rows, order }
    }
  } catch {
    // Not a list of ours.
  }
  removeIfCurrent(key, json)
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
    return localStorage.getItem(key) === json
  } catch {
    return false
  }
}

// A queue is still owned by a page. Each newly stored message has its own
// key, so removeItem can retire one delivered/dismissed message even when
// quota now refuses every setItem. A neighbouring image never has to be
// written again just to change the text or status of another row.
interface Slot {
  key: string
  row: UnsentPrompt
  savedAt: number
  order: number
  version: string
  chars: number
}

interface Source {
  from: PromptOwner
  key: string
  raw: string
  rows: UnsentPrompt[]
  legacy: boolean
  // If a fallback copy belongs to a different page or owner, this is
  // the exact forwarding record that led us to it.
  link: string | null
}

interface Holdings {
  slots: Map<string, Slot>
  sources: Map<string, Source>
  // Set only when physical insertion order differs from the queue.
  order?: string
}

const holdings = new Map<string, Holdings>()
const MOVE_PREFIX = "codeg:queue-move:"
const ORDER_PREFIX = "codeg:queue-order:"
let epoch = 0

/** Invalidate pending lock callbacks and give no new view authority to
 * remove an unadopted copy, even on returning to the same backend. */
export function resetWaitingPromptStorage(): void {
  epoch++
  holdings.clear()
}

function forOwner(own: string): Holdings {
  let state = holdings.get(own)
  if (!state) {
    state = { slots: new Map(), sources: new Map() }
    holdings.set(own, state)
  }
  return state
}

function slotJson({ row, savedAt, order, version }: Slot): string {
  return JSON.stringify({ savedAt, rows: [row], order, version })
}

function removeIfCurrent(key: string, expected: string) {
  if (localStorage.getItem(key) === expected) localStorage.removeItem(key)
}

function removeSlot(slot: Slot) {
  removeIfCurrent(slot.key, slotJson(slot))
}

/** Reusing the draft object is the common case. In particular a small edit
 * to a different message need not allocate another base64 string. */
function unchanged(a: UnsentPrompt, b: UnsentPrompt) {
  return (
    a.draft === b.draft &&
    a.agent === b.agent &&
    a.modeId === b.modeId &&
    a.delivery === b.delivery &&
    a.reason === b.reason &&
    a.sentAt === b.sentAt &&
    a.held === b.held &&
    a.attachmentsLost === b.attachmentsLost
  )
}

function publish(
  own: string,
  state: Holdings,
  row: UnsentPrompt,
  order: number,
  budget = Infinity
): boolean {
  const previous = state.slots.get(row.opId)
  const slot: Slot = {
    key: previous?.key ?? `${own}~${randomUUID()}`,
    row,
    order,
    savedAt: Date.now(),
    version: randomUUID(),
    chars: 0,
  }
  if (previous && localStorage.getItem(previous.key) !== slotJson(previous)) {
    // Another window replaced it after our last read. Never update it.
    state.slots.delete(row.opId)
    slot.key = `${own}~${randomUUID()}`
  }
  const raw = slotJson(slot)
  slot.chars = raw.length
  if (slot.chars > budget || !writeList(slot.key, raw)) return false
  state.slots.set(row.opId, slot)
  return true
}

function legacyRows(raw: string): UnsentPrompt[] {
  const rec = parsePersistedRecord(raw)
  if (!rec || isClaimedByAnotherWindow(rec, currentPageId() ?? "")) return []
  return Array.from(
    new Map(rec.items.map((item) => [item.id, item])).values(),
    ({ id, draft, modeId }) => ({
      opId: id,
      draft,
      modeId,
      delivery: "not_sent",
      reason: null,
    })
  )
}

/** A version identifies the immutable source of a failed transfer, without
 * putting its prompt or attachments into the small forwarding record. */
function revision(raw: string): string | number | undefined {
  const record = JSON.parse(raw) as {
    version?: string
    savedAt?: number
    updatedAt?: number
  }
  return record.version ?? record.savedAt ?? record.updatedAt
}

interface Forwarding {
  page: string
  owner: PromptOwner
  from: PromptOwner
  version: string | number | undefined
}

function forward(source: Source, owner: PromptOwner) {
  const key = MOVE_PREFIX + source.key
  if (source.link) {
    const current = JSON.parse(source.link) as Forwarding
    if (current.page === pageId && current.owner === owner) return
  }
  if (
    localStorage.getItem(source.key) !== source.raw ||
    localStorage.getItem(key) !== source.link
  )
    return
  const link = JSON.stringify({
    page: thisPage(),
    from: source.from,
    owner,
    version: revision(source.raw),
  } satisfies Forwarding)
  if (link !== source.link && writeList(key, link)) source.link = link
}

function readForwarding(
  key: string,
  forOwner?: PromptOwner
): Forwarding | null {
  const name = MOVE_PREFIX + key
  const raw = localStorage.getItem(name)
  if (!raw) return null
  try {
    const record = JSON.parse(raw) as Forwarding
    if (forOwner !== undefined && record.owner !== forOwner) return null
    const original = localStorage.getItem(key)
    if (
      original &&
      typeof record.page === "string" &&
      record.version === revision(original) &&
      (typeof record.from === "string" || typeof record.from === "number") &&
      (typeof record.owner === "string" || typeof record.owner === "number")
    )
      return record
  } catch {
    // The old key, if readable, can still be recovered on its own.
  }
  removeIfCurrent(name, raw)
  return null
}

function sourceIsCurrent(source: Source) {
  return (
    localStorage.getItem(source.key) === source.raw &&
    localStorage.getItem(MOVE_PREFIX + source.key) === source.link
  )
}

/** Retire exactly the ids that no longer wait. Older versions wrote an
 * array, so split only the affected old list. If even that smaller write
 * fails, never remove another message's last surviving copy. */
function retire(source: Source, keep: Set<string>): boolean {
  if (!sourceIsCurrent(source)) return true
  const left = source.rows.filter((row) => keep.has(row.opId))
  if (left.length === 0) {
    removeIfCurrent(source.key, source.raw)
    if (source.link) removeIfCurrent(MOVE_PREFIX + source.key, source.link)
    return true
  }
  if (left.length !== source.rows.length) {
    const old = JSON.parse(source.raw)
    const remaining = (items: QueuedMessage[]) =>
      items.filter((item) => keep.has(item.id))
    const raw = JSON.stringify(
      source.legacy
        ? Array.isArray(old)
          ? remaining(old)
          : { ...old, items: remaining(old.items) }
        : { ...old, rows: left }
    )
    if (sourceIsCurrent(source) && writeList(source.key, raw)) {
      source.raw = raw
      source.rows = left
    }
  }
  return false
}

/** The tab becomes a conversation before the old draft disappears. Register
 * only the actual transferred ids. A failed write keeps their original keys,
 * discoverable by the conversation as well as by this page's next save. */
export function transferWaitingPromptStorage(
  draft: PromptOwner,
  owner: number,
  ids: ReadonlySet<string>
): void {
  if (pageId === null || inMemoryOnly(draft) || draft === owner) return
  const before = holdings.get(listKey(draft, pageId))
  if (!before) return
  const next = forOwner(listKey(owner, pageId))
  const handOver = (source: Source) => {
    next.sources.set(source.key, source)
    // A tiny redirect can fit even if the full draft cannot be copied.
    forward(source, owner)
  }
  try {
    for (const [id, slot] of before.slots) {
      if (!ids.has(id)) continue
      const raw = slotJson(slot)
      before.slots.delete(id)
      if (localStorage.getItem(slot.key) === raw)
        handOver({
          from: draft,
          key: slot.key,
          raw,
          rows: [slot.row],
          legacy: false,
          link: null,
        })
    }
    for (const [key, source] of before.sources) {
      if (!source.rows.every((row) => ids.has(row.opId))) continue
      before.sources.delete(key)
      handOver(source)
    }
    if (!before.slots.size && !before.sources.size) {
      if (before.order)
        removeIfCurrent(ORDER_PREFIX + listKey(draft, pageId), before.order)
      holdings.delete(listKey(draft, pageId))
    }
  } catch {
    // The draft is still stored under its original key.
  }
}

/** Ordinals in newly written rows handle append-only queues. On a reorder
 * or a prepend, record just the ids, without rewriting even one attachment. */
function rememberOrder(
  own: string,
  state: Holdings,
  rows: readonly UnsentPrompt[]
) {
  let last = -1
  const moved = rows.some((row) => {
    const pos = state.slots.get(row.opId)?.order
    if (pos === undefined || pos <= last) return true
    last = pos
    return false
  })
  const key = ORDER_PREFIX + own
  if (rows.length < 2 || !moved) {
    if (state.order) removeIfCurrent(key, state.order)
    state.order = undefined
    return
  }
  const order = JSON.stringify(rows.map((row) => row.opId))
  if (state.order !== order && writeList(key, order)) state.order = order
}

function restoreOrder(rows: UnsentPrompt[], raw: string | null) {
  if (!raw) return rows
  try {
    const order = JSON.parse(raw) as string[]
    const positions = new Map(order.map((id, at) => [id, at]))
    const index = (row: UnsentPrompt) => positions.get(row.opId) ?? order.length
    return rows.sort((a, b) => index(a) - index(b))
  } catch {
    return rows
  }
}

/** Stores what waits for this owner. Success means every row is represented
 * in full. The picture budget is for the whole list, not each message. */
export function saveWaitingPrompts(
  owner: PromptOwner,
  rows: readonly UnsentPrompt[]
): boolean {
  if (inMemoryOnly(owner)) return false
  if (rows.length === 0 && pageId === null) return true
  try {
    const own = listKey(owner, thisPage())
    const state = forOwner(own)
    const waiting = new Set(rows.map((row) => row.opId))
    for (const [id, slot] of state.slots) {
      if (waiting.has(id)) continue
      removeSlot(slot)
      state.slots.delete(id)
    }
    // Previously stored full copies win over any stripped fallback. Do not
    // overwrite a receiving window's own complete picture on an overflow.
    const backed = new Set<string>()
    for (const [key, source] of state.sources) {
      if (!sourceIsCurrent(source)) {
        state.sources.delete(key)
        continue
      }
      for (const row of source.rows)
        if (!row.attachmentsLost) backed.add(row.opId)
    }
    let full = true
    let room = MAX_CHARS_WITH_PICTURES
    // Give existing copies priority independent of queue order.
    const changed: [UnsentPrompt, number][] = []
    for (const [order, row] of rows.entries()) {
      const slot = state.slots.get(row.opId)
      if (
        slot &&
        unchanged(row, slot.row) &&
        Date.now() - slot.savedAt < 24 * 60 * 60 * 1000
      ) {
        room -= slot.chars
        continue
      }
      changed.push([row, order])
    }
    for (const [row, order] of changed) {
      const inline = row.draft.blocks.some(hasInlineData)
      if (publish(own, state, row, order, inline ? room : Infinity)) {
        room -= state.slots.get(row.opId)!.chars
        continue
      }
      full = false
      if (!inline || backed.has(row.opId)) continue
      const previous = state.slots.get(row.opId)
      if (previous?.row.draft === row.draft && !previous.row.attachmentsLost)
        continue
      const reduced = withoutInlineData(row)
      if (!previous || JSON.stringify(reduced) !== JSON.stringify(previous.row))
        publish(own, state, reduced, order)
    }
    // Rows no longer present were explicitly removed or settled even when
    // storing an unrelated row failed. Never retire an outstanding row on
    // the strength of a lossy write.
    for (const [key, source] of state.sources) {
      if (retire(source, full ? new Set() : waiting)) state.sources.delete(key)
      else forward(source, owner)
    }
    rememberOrder(own, state, rows)
    if (state.slots.size === 0 && state.sources.size === 0) holdings.delete(own)
    return full
  } catch {
    return false
  }
}

function legacyNames(owner: PromptOwner, backend: string) {
  const id =
    typeof owner === "number" ? `conv:${owner}` : `tab:${owner.slice(6)}`
  const names = storedKeys(queueStorageBucketPrefix(id, backend))
  const old = legacyQueueStorageKey(id, backend)
  if (old) names.push(old)
  return names
}

/** Sources forwarded from a draft reside in that draft's original bucket.
 * Never follow a stored pointer across backend scopes or outside the queue. */
function sourceNames(owner: PromptOwner, backend: string) {
  const prefix = listKey(owner, "")
  const names = new Set([
    ...storedKeys(prefix).filter((k) => !k.slice(prefix.length).includes(":")),
    ...legacyNames(owner, backend),
  ])
  for (const pointer of storedKeys(MOVE_PREFIX)) {
    const key = pointer.slice(MOVE_PREFIX.length)
    if (
      !key.startsWith(LIST_PREFIX + backend + ":") &&
      !key.startsWith(QUEUE_STORAGE_PREFIX + backend + ":") &&
      !(backend === "local" && key.startsWith(QUEUE_STORAGE_PREFIX + "tab:"))
    )
      continue
    const move = readForwarding(key, owner)
    if (
      move?.owner === owner &&
      (key.startsWith(listKey(move.from, "")) ||
        legacyNames(move.from, backend).includes(key))
    )
      names.add(key)
  }
  return names
}

export async function takeLeftPrompts(
  owner: PromptOwner,
  take: (rows: UnsentPrompt[]) => boolean
): Promise<void> {
  if (inMemoryOnly(owner)) return
  const backend = getQueueBackendScope()
  if (!backend) return
  const generation = epoch
  try {
    const mine = thisPage()
    const own = listKey(owner, mine)
    const state = holdings.get(own)
    const known = new Set(
      Array.from(state?.slots.values() ?? [], (slot) => slot.key)
    )
    // Recheck which original the claim referred to after taking the page
    // lock. Its draft key could now contain an unrelated new message.
    const groups = new Map<string, Map<string, string | null>>()
    for (const key of sourceNames(owner, backend)) {
      if (known.has(key) || state?.sources.has(key)) continue
      const move = readForwarding(key)
      if (move && move.owner !== owner) continue
      const page =
        move?.page ??
        (key.startsWith(QUEUE_STORAGE_PREFIX)
          ? mine
          : key.slice(listKey(owner, "").length).split("~")[0])
      const keys = groups.get(page) ?? new Map<string, string | null>()
      keys.set(key, localStorage.getItem(MOVE_PREFIX + key))
      groups.set(page, keys)
    }
    const receive = (page: string, keys: Map<string, string | null>) => {
      if (epoch !== generation || backend !== getQueueBackendScope()) return
      const sources: (Source & { order: number })[] = []
      for (const [key, claim] of keys) {
        if (localStorage.getItem(MOVE_PREFIX + key) !== claim) continue
        const move = claim ? readForwarding(key) : null
        if (claim && (move?.owner !== owner || move.page !== page)) continue
        const raw = localStorage.getItem(key)
        if (raw === null) continue
        const legacy = key.startsWith(QUEUE_STORAGE_PREFIX)
        const list = legacy
          ? { rows: legacyRows(raw), order: 0 }
          : readList(key, raw)
        if (!list?.rows.length) continue
        sources.push({
          from: move?.from ?? owner,
          key,
          raw,
          order: list.order ?? 0,
          rows: list.rows,
          legacy,
          link: claim,
        })
      }
      if (!sources.length) return
      const live = forOwner(own)
      const adopted = new Map<string, UnsentPrompt>()
      for (const source of sources.sort((a, b) => a.order - b.order)) {
        live.sources.set(source.key, source)
        for (const row of source.rows) {
          const old = adopted.get(row.opId)
          if (!old || (old.attachmentsLost && !row.attachmentsLost))
            adopted.set(row.opId, row)
        }
      }
      const orderKey = ORDER_PREFIX + listKey(owner, page)
      const order = localStorage.getItem(orderKey)
      const stored = take(restoreOrder([...adopted.values()], order))
      // An intact forwarded attachment may still live under its original
      // key, even when the new page has already saved its own ordering.
      if ((stored || live.order) && order && mine !== page)
        removeIfCurrent(orderKey, order)
    }
    await Promise.all(
      [...groups].map(([page, keys]) =>
        page === mine
          ? receive(page, keys)
          : ifPageIsGone(page, () => receive(page, keys))
      )
    )
  } catch {
    // Storage may disappear after the lock was requested.
  }
}

export function forgetWaitingPrompts(owner: PromptOwner): void {
  const backend = getQueueBackendScope()
  if (!backend || inMemoryOnly(owner)) return
  try {
    const pending =
      pageId !== null ? holdings.get(listKey(owner, pageId)) : null
    if (pageId !== null) holdings.delete(listKey(owner, pageId))
    for (const key of storedKeys(ORDER_PREFIX + listKey(owner, "")))
      localStorage.removeItem(key)
    for (const key of sourceNames(owner, backend)) {
      const source = pending?.sources.get(key)
      if (source && !sourceIsCurrent(source)) continue
      const move = readForwarding(key)
      if (move && move.owner !== owner) continue
      const raw = localStorage.getItem(key)
      if (raw !== null) removeIfCurrent(key, raw)
      if (move) removeIfCurrent(MOVE_PREFIX + key, JSON.stringify(move))
    }
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
