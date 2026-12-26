"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { currentPageId } from "@/lib/page-id"
import { isRelayEmbedded } from "@/lib/relay/embedded"
import { getActiveRemoteConnectionId, getServerBaseUrl } from "@/lib/transport"
import type { PromptDraft, PromptHandle } from "@/lib/types"
import { randomUUID } from "@/lib/utils"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"

/**
 * Queues that outlive the view holding them, by the key the view passed.
 *
 * A conversation view remounts without its tab closing more often than it
 * looks: the desktop/mobile layout swap at the 768px breakpoint, a split-pane
 * reparent, a workbench route. A queue in component state died with each of
 * those, taking every message the user had lined up with it. Keyed here, the
 * remounted view picks the queue back up. Only non-empty queues are kept.
 */
const retainedQueues = new Map<string, QueuedMessage[]>()
const retainedEditingItemIds = new Map<string, string>()
const retainedPersistedKeys = new Map<string, string>()

registerBackendScopedStoreReset(() => {
  retainedQueues.clear()
  retainedEditingItemIds.clear()
  retainedPersistedKeys.clear()
})

const QUEUE_STORAGE_PREFIX = "codeg:message-queue:v1:"
const QUEUE_OWNER_LEASE_MS = 5 * 60_000
const QUEUE_OWNER_RENEW_INTERVAL_MS = 60_000

let fallbackWindowOwnerId: string | null = null

interface PersistedQueueRecord {
  v: 2
  ownerId: string | null
  updatedAt: number
  items: QueuedMessage[]
}

function getWindowQueueOwnerId(): string {
  if (typeof window === "undefined") return "ssr"
  const pageId = currentPageId()
  if (pageId) return pageId
  if (!fallbackWindowOwnerId) fallbackWindowOwnerId = randomUUID()
  return fallbackWindowOwnerId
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

function ownerQueueStorageKey(
  storageKey: string,
  ownerId: string,
  backendScope: string
): string {
  return `${queueStorageBucketPrefix(storageKey, backendScope)}${ownerId}`
}

function readLocalStorageItem(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return undefined
  }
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
        items.push(withoutPromptHandle(entry))
      }
      return { v: 2, ownerId: null, updatedAt: 0, items }
    }
    if (!parsed || typeof parsed !== "object") return null
    const rec = parsed as Partial<PersistedQueueRecord>
    if (!Array.isArray(rec.items)) return null
    const items: QueuedMessage[] = []
    for (const entry of rec.items) {
      if (!isValidQueuedMessage(entry)) continue
      items.push(withoutPromptHandle(entry))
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

function readAndClaimPersistedQueue(
  storageKey: string | undefined,
  myOwnerId: string
): { items: QueuedMessage[]; persistedKey: string | null } {
  if (!storageKey || typeof window === "undefined") {
    return { items: [], persistedKey: null }
  }
  try {
    const backendScope = getQueueBackendScope()
    if (!backendScope) return { items: [], persistedKey: null }
    const legacyKey = legacyQueueStorageKey(storageKey, backendScope)
    const bucketPrefix = queueStorageBucketPrefix(storageKey, backendScope)
    const myKey = ownerQueueStorageKey(storageKey, myOwnerId, backendScope)
    const combined: QueuedMessage[] = []
    const seenIds = new Set<string>()
    const appendUnique = (items: QueuedMessage[]) => {
      for (const item of items) {
        if (seenIds.has(item.id)) continue
        seenIds.add(item.id)
        combined.push(item)
      }
    }

    const ownRecord = parsePersistedRecord(window.localStorage.getItem(myKey))
    if (ownRecord && ownRecord.items.length > 0) {
      appendUnique(ownRecord.items)
    }

    // Collect matching sibling/legacy keys before mutating localStorage so
    // removals never shift indices during iteration.
    const candidateKeys: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (!key || key === myKey) continue
      if (
        (legacyKey !== null && key === legacyKey) ||
        key.startsWith(bucketPrefix)
      ) {
        candidateKeys.push(key)
      }
    }
    let claimedAnySibling = false
    for (const key of candidateKeys) {
      const record = parsePersistedRecord(window.localStorage.getItem(key))
      if (!record || record.items.length === 0) continue
      if (isClaimedByAnotherWindow(record, myOwnerId)) continue
      appendUnique(record.items)
      window.localStorage.removeItem(key)
      claimedAnySibling = true
    }

    let persistedKey: string | null = null
    if (combined.length > 0 && (ownRecord || claimedAnySibling)) {
      persistedKey = writePersistedQueue(storageKey, combined, myOwnerId)
      if (
        !persistedKey &&
        ownRecord &&
        typeof readLocalStorageItem(myKey) === "string"
      ) {
        persistedKey = myKey
      }
    }
    return { items: combined, persistedKey }
  } catch {
    return { items: [], persistedKey: null }
  }
}

function releasePersistedQueueOwner(
  storageKey: string | undefined,
  myOwnerId: string
): void {
  if (!storageKey || typeof window === "undefined") return
  const backendScope = getQueueBackendScope()
  if (!backendScope) return
  try {
    const myKey = ownerQueueStorageKey(storageKey, myOwnerId, backendScope)
    const record = parsePersistedRecord(window.localStorage.getItem(myKey))
    if (!record || record.ownerId !== myOwnerId) return
    if (record.items.length === 0) {
      window.localStorage.removeItem(myKey)
      return
    }
    const released: PersistedQueueRecord = {
      v: 2,
      ownerId: null,
      updatedAt: Date.now(),
      items: record.items,
    }
    window.localStorage.setItem(myKey, JSON.stringify(released))
  } catch {
    /* ignore */
  }
}

function writePersistedQueue(
  storageKey: string | undefined,
  next: QueuedMessage[],
  ownerId: string
): string | null {
  if (!storageKey || typeof window === "undefined") return null
  const backendScope = getQueueBackendScope()
  if (!backendScope) return null
  const myKey = ownerQueueStorageKey(storageKey, ownerId, backendScope)
  if (next.length === 0) {
    try {
      window.localStorage.removeItem(myKey)
    } catch {
      /* ignore */
    }
    return null
  }
  const serializable = next.map(withoutPromptHandle)
  const record: PersistedQueueRecord = {
    v: 2,
    ownerId,
    updatedAt: Date.now(),
    items: serializable,
  }
  try {
    window.localStorage.setItem(myKey, JSON.stringify(record))
    return myKey
  } catch {
    // QuotaExceededError (e.g. large base64 image in a queued draft): fall back
    // to persisting display text so the user's message text is never lost.
    const textOnly: PersistedQueueRecord = {
      v: 2,
      ownerId,
      updatedAt: record.updatedAt,
      items: serializable.map((item) => ({
        ...item,
        draft: {
          blocks: [{ type: "text", text: item.draft.displayText }],
          displayText: item.draft.displayText,
        },
      })),
    }
    try {
      window.localStorage.setItem(myKey, JSON.stringify(textOnly))
      return myKey
    } catch {
      return null
    }
  }
}

/** Remove only this window's persisted bucket for `storageKey`. */
function removeOwnPersistedQueue(
  storageKey: string | undefined,
  myOwnerId: string
): void {
  if (!storageKey || typeof window === "undefined") return
  const backendScope = getQueueBackendScope()
  if (!backendScope) return
  try {
    window.localStorage.removeItem(
      ownerQueueStorageKey(storageKey, myOwnerId, backendScope)
    )
  } catch {
    /* ignore */
  }
}

/** Remove all persisted queue buckets (and any legacy key) for `storageKey`. */
export function discardPersistedMessageQueue(storageKey: string): void {
  if (typeof window === "undefined") return
  const backendScope = getQueueBackendScope()
  if (!backendScope) return
  try {
    const legacyKey = legacyQueueStorageKey(storageKey, backendScope)
    const bucketPrefix = queueStorageBucketPrefix(storageKey, backendScope)
    const toRemove: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (!key) continue
      if (
        (legacyKey !== null && key === legacyKey) ||
        key.startsWith(bucketPrefix)
      ) {
        toRemove.push(key)
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key)
    }
  } catch {
    /* ignore */
  }
}

function retainQueue(
  key: string | undefined,
  next: QueuedMessage[],
  persistedKey?: string | null
): void {
  if (!key) return
  if (next.length === 0) {
    retainedQueues.delete(key)
    retainedPersistedKeys.delete(key)
  } else {
    retainedQueues.set(key, next)
    if (persistedKey === undefined) return
    if (persistedKey) retainedPersistedKeys.set(key, persistedKey)
    else retainedPersistedKeys.delete(key)
  }
}

function retainEditingItem(
  key: string | undefined,
  editingId: string | null
): void {
  if (!key) return
  if (editingId == null) retainedEditingItemIds.delete(key)
  else retainedEditingItemIds.set(key, editingId)
}

/** Whether a non-empty queue is retained under `key`. */
export function hasRetainedMessageQueue(key: string): boolean {
  return (retainedQueues.get(key)?.length ?? 0) > 0
}

/** Whether a retained queue under `key` currently has an item being edited. */
export function isEditingRetainedMessageQueue(key: string): boolean {
  return retainedEditingItemIds.has(key)
}

/** Retain-map key for a secondary `CanvasConversationSurface` queue, kept
 *  distinct from workspace-tab `tabId` keys so the two never collide. */
export function surfaceQueueRetainKey(contextKey: string): string {
  return `surface:${contextKey}`
}

/** Forget the queue kept under `key` (its surface is gone for good). */
export function discardRetainedMessageQueue(key: string): void {
  retainedQueues.delete(key)
  retainedEditingItemIds.delete(key)
  retainedPersistedKeys.delete(key)
}

/**
 * Pre-seed an initial queued prompt for a freshly created persisted
 * conversation tab (`retainKey = tabId`, `storageKey = "conv:<id>"`) before its
 * `ConversationTabView` mounts, so the tab's auto-flush dispatches it as soon
 * as its ACP connection reaches `connectionReady`.
 */
export function seedRetainedMessageQueue(
  retainKey: string,
  storageKey: string | undefined,
  item: { draft: PromptDraft; modeId: string | null }
): QueuedMessage {
  const queued: QueuedMessage = {
    id: randomUUID(),
    draft: item.draft,
    modeId: item.modeId,
  }
  const ownerId = getWindowQueueOwnerId()
  const existing = retainedQueues.get(retainKey) ?? []
  const next = [...existing, queued]
  const persistedKey = writePersistedQueue(storageKey, next, ownerId)
  retainQueue(retainKey, next, persistedKey)
  return queued
}

function resolveInitialQueue(
  retainKey: string | undefined,
  storageKey: string | undefined,
  ownerId: string
): { initialQueue: QueuedMessage[]; initialPersistedKey: string | null } {
  const retained = retainKey ? retainedQueues.get(retainKey) : undefined
  if (retained) {
    const prevPersistedKey = retainedPersistedKeys.get(retainKey!) ?? null
    if (storageKey && typeof window !== "undefined") {
      const backendScope = getQueueBackendScope()
      if (!backendScope) {
        retainedPersistedKeys.delete(retainKey!)
        return { initialQueue: retained, initialPersistedKey: null }
      }
      const myKey = ownerQueueStorageKey(storageKey, ownerId, backendScope)
      if (prevPersistedKey === myKey) {
        const raw = readLocalStorageItem(myKey)
        if (raw === null) {
          retainedQueues.delete(retainKey!)
          retainedEditingItemIds.delete(retainKey!)
          retainedPersistedKeys.delete(retainKey!)
          return { initialQueue: [], initialPersistedKey: null }
        }
        if (typeof raw === "string") {
          const refreshed = writePersistedQueue(storageKey, retained, ownerId)
          const nextPersistedKey = refreshed ?? myKey
          retainedPersistedKeys.set(retainKey!, nextPersistedKey)
          return {
            initialQueue: retained,
            initialPersistedKey: nextPersistedKey,
          }
        }
        return {
          initialQueue: retained,
          initialPersistedKey: prevPersistedKey,
        }
      }
      const nextPersistedKey = writePersistedQueue(
        storageKey,
        retained,
        ownerId
      )
      if (nextPersistedKey) {
        retainedPersistedKeys.set(retainKey!, nextPersistedKey)
      } else {
        retainedPersistedKeys.delete(retainKey!)
      }
      if (prevPersistedKey && prevPersistedKey !== myKey) {
        try {
          window.localStorage.removeItem(prevPersistedKey)
        } catch {
          /* ignore */
        }
      }
      return {
        initialQueue: retained,
        initialPersistedKey: nextPersistedKey,
      }
    }
    return { initialQueue: retained, initialPersistedKey: prevPersistedKey }
  }
  const { items, persistedKey } = readAndClaimPersistedQueue(
    storageKey,
    ownerId
  )
  return { initialQueue: items, initialPersistedKey: persistedKey }
}

/** Test-only view of the retained queues. @internal */
export function __retainedMessageQueueForTests(
  key: string
): QueuedMessage[] | undefined {
  return retainedQueues.get(key)
}

export interface QueuedMessage {
  id: string
  draft: PromptDraft
  /**
   * The mode this message will be sent under. `null` means "leave the agent's
   * mode alone" — an explicit choice for the answer / plan-notes retry paths,
   * which must not switch mode on their way out.
   *
   * That is why {@link QueuedMessage.adoptSendTimeMode} exists as a separate
   * flag rather than being spelled `modeId === null`: "unknown yet" and
   * "deliberately none" are different intents.
   */
  modeId: string | null
  /**
   * Resolve the mode when this message actually SENDS, ignoring `modeId`.
   *
   * For messages queued before their tab could know its modes — a prompt parked
   * on a brand-new draft by "ask about this selection", which is enqueued while
   * the connection is still coming up. Without it the agent would run in
   * whatever mode it happened to start in while the composer above displayed the
   * user's saved mode.
   */
  adoptSendTimeMode?: boolean
  /**
   * A prompt the backend holds for this row (plan §7.3): an extension already
   * admitted it, and it was rerouted instead of consumed. The row shows the
   * approved display copy (`draft`) and sends this handle in its place, so
   * the hooks do not run on it twice. Absent on every other row.
   */
  promptHandle?: PromptHandle
}

/** Options for a queued row. */
export interface QueueItemOptions {
  adoptSendTimeMode?: boolean
  /** See {@link QueuedMessage.promptHandle}. */
  promptHandle?: PromptHandle | null
}

/** `item` without its held prompt: an edit makes it new content. */
function withoutPromptHandle(item: QueuedMessage): QueuedMessage {
  if (item.promptHandle === undefined) return item
  const next = { ...item }
  delete next.promptHandle
  return next
}

export interface UseMessageQueueReturn {
  queue: QueuedMessage[]
  enqueue: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: QueueItemOptions
  ) => void
  /**
   * Put a draft back at the FRONT of the queue. Used when an auto-flushed item
   * was dequeued, sent, and bounced (TurnBusyError): it must return to the head
   * so it retries before items that were already behind it (FIFO preserved).
   * A bounced held prompt comes back with its handle.
   */
  requeueFront: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: { promptHandle?: PromptHandle | null }
  ) => void
  dequeue: () => QueuedMessage | undefined
  remove: (id: string) => void
  reorder: (items: QueuedMessage[]) => void
  /** Prioritize a still-queued item using its latest draft and mode. */
  moveToFront: (id: string) => void
  /** Save an edit of a row. An edit drops the row's held prompt: what the
   *  user changed is sent, and admitted, afresh. A row that went out while its
   *  edit waited for a dictated text comes back with the edit: the correction
   *  is not lost with it. */
  updateItem: (id: string, draft: PromptDraft) => void
  /** Turn a still-queued row into a held prompt (a queued steer the backend
   *  admitted and rerouted): it shows `draft`, the display copy, and sends
   *  `promptHandle`. Only while the row still holds `sentDraft`, the draft
   *  that was steered: a row edited meanwhile keeps the edit. Leaves editing
   *  alone. */
  holdItem: (
    id: string,
    draft: PromptDraft,
    promptHandle: PromptHandle,
    sentDraft: PromptDraft
  ) => void
  /**
   * The queue length, read SYNCHRONOUSLY from the authoritative ref — it
   * reflects the same-tick result of an enqueue/requeue/dequeue, before React
   * commits the next render. Callers gating on "is the queue non-empty right
   * now" — the direct-send routing — must use this rather than `queue.length`
   * (which lags a render).
   */
  getQueueLength: () => number
  editingItemId: string | null
  startEditing: (id: string) => void
  cancelEditing: () => void
}

export interface UseMessageQueueOptions {
  /**
   * Keep the queue under this key across remounts of the view (see
   * `retainedQueues`). Must be stable for the surface's lifetime — the tab id.
   */
  retainKey?: string
  /**
   * Persist the queue in `localStorage` under this key (e.g. `conv:<id>` or
   * `tab:<tabId>`) so disconnects and page reloads never drop queued messages.
   * Server-only `promptHandle` values are stripped before persisting.
   */
  storageKey?: string
  /**
   * Asked on unmount: whether the surface still exists (its tab is open), so
   * the queue is kept for the view that replaces it. Absent or false drops it.
   */
  retainOnUnmount?: () => boolean
}

export function useMessageQueue(
  options: UseMessageQueueOptions = {}
): UseMessageQueueReturn {
  const { retainKey, storageKey } = options
  const ownerIdRef = useRef<string | null>(null)
  const getOwnerId = useCallback(() => {
    if (!ownerIdRef.current) ownerIdRef.current = getWindowQueueOwnerId()
    return ownerIdRef.current
  }, [])
  const [{ initialQueue, initialPersistedKey }] = useState(() =>
    resolveInitialQueue(retainKey, storageKey, getWindowQueueOwnerId())
  )
  const [queue, setQueue] = useState<QueuedMessage[]>(initialQueue)
  const persistedKeyRef = useRef<string | null>(initialPersistedKey)
  const [editingItemId, setEditingItemId] = useState<string | null>(() => {
    if (!retainKey) return null
    const retainedId = retainedEditingItemIds.get(retainKey) ?? null
    if (!retainedId) return null
    return initialQueue.some((item) => item.id === retainedId)
      ? retainedId
      : null
  })
  /** The row being edited as it was: it may go out before the edit is saved. */
  const editedRef = useRef<QueuedMessage | undefined>(undefined)
  // Authoritative copy of the queue, updated SYNCHRONOUSLY by every mutation
  // (before the React state commit). Reads that must observe the same-tick
  // result of a mutation — the direct-send queue routing — go through this
  // ref / `getQueueLength`, NOT the `queue` state (which lags until React
  // commits) and NOT a passive-effect-synced mirror (which lags a full
  // render). Without this, a bounce that re-queues a draft leaves a window
  // where a caller still sees an empty queue.
  const queueRef = useRef<QueuedMessage[]>(queue)
  const editingItemIdRef = useRef<string | null>(editingItemId)
  const retainKeyRef = useRef(retainKey)
  const storageKeyRef = useRef(storageKey)
  const retainOnUnmountRef = useRef(options.retainOnUnmount)
  useEffect(() => {
    retainOnUnmountRef.current = options.retainOnUnmount
  })
  useEffect(() => {
    const prevKey = storageKeyRef.current
    if (prevKey === storageKey) return
    storageKeyRef.current = storageKey
    const ownerId = getOwnerId()
    if (prevKey && queueRef.current.length > 0) {
      persistedKeyRef.current = writePersistedQueue(
        storageKey,
        queueRef.current,
        ownerId
      )
      retainQueue(
        retainKeyRef.current,
        queueRef.current,
        persistedKeyRef.current
      )
      removeOwnPersistedQueue(prevKey, ownerId)
      return
    }
    if (prevKey) {
      removeOwnPersistedQueue(prevKey, ownerId)
    }
    persistedKeyRef.current = null
    if (queueRef.current.length === 0 && storageKey) {
      const { items: hydrated, persistedKey } = readAndClaimPersistedQueue(
        storageKey,
        ownerId
      )
      if (hydrated.length > 0) {
        queueRef.current = hydrated
        persistedKeyRef.current = persistedKey
        retainQueue(retainKeyRef.current, hydrated, persistedKey)
        setQueue(hydrated)
      }
    }
  }, [storageKey, getOwnerId])
  useEffect(() => {
    if (!storageKey || typeof window === "undefined") return
    const backendScope = getQueueBackendScope()
    if (!backendScope) return
    const bucketPrefix = queueStorageBucketPrefix(storageKey, backendScope)
    const applyDroppedIds = (dropIds: Set<string>) => {
      if (dropIds.size === 0 || queueRef.current.length === 0) return
      const remaining = queueRef.current.filter((item) => !dropIds.has(item.id))
      if (remaining.length === queueRef.current.length) return
      queueRef.current = remaining
      persistedKeyRef.current = storageKeyRef.current
        ? writePersistedQueue(storageKeyRef.current, remaining, getOwnerId())
        : null
      retainQueue(retainKeyRef.current, remaining, persistedKeyRef.current)
      setQueue(remaining)
    }
    const handleStorage = (event: StorageEvent) => {
      if (!event.key) return
      const myOwnerId = getOwnerId()
      const myKey = ownerQueueStorageKey(storageKey, myOwnerId, backendScope)
      // Case 1: another window reclaimed our released or lease-expired bucket.
      if (event.key === myKey && event.newValue === null) {
        const oldRecord = parsePersistedRecord(event.oldValue)
        const takenIds = new Set(oldRecord?.items.map((item) => item.id) ?? [])
        applyDroppedIds(takenIds)
        return
      }
      // Case 2: simultaneous recovery tie-breaker across sibling buckets.
      if (
        event.key !== myKey &&
        event.key.startsWith(bucketPrefix) &&
        event.newValue != null
      ) {
        const other = parsePersistedRecord(event.newValue)
        if (!other?.ownerId || other.ownerId >= myOwnerId) return
        const claimedIds = new Set(other.items.map((item) => item.id))
        applyDroppedIds(claimedIds)
      }
    }
    const handlePageHide = () => {
      releasePersistedQueueOwner(storageKeyRef.current, getOwnerId())
    }
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !storageKeyRef.current) return
      const myOwnerId = getOwnerId()
      const myKey = ownerQueueStorageKey(
        storageKeyRef.current,
        myOwnerId,
        backendScope
      )
      const raw = readLocalStorageItem(myKey)
      if (raw === undefined) return
      const record = parsePersistedRecord(raw)
      if (!record || record.items.length === 0) {
        if (queueRef.current.length > 0) {
          if (persistedKeyRef.current === myKey) {
            queueRef.current = []
            persistedKeyRef.current = null
            retainQueue(retainKeyRef.current, [], null)
            setQueue([])
          } else {
            persistedKeyRef.current = writePersistedQueue(
              storageKeyRef.current,
              queueRef.current,
              myOwnerId
            )
            retainQueue(
              retainKeyRef.current,
              queueRef.current,
              persistedKeyRef.current
            )
          }
        }
        return
      }
      if (queueRef.current.length > 0) {
        const refreshed = writePersistedQueue(
          storageKeyRef.current,
          queueRef.current,
          myOwnerId
        )
        persistedKeyRef.current = refreshed ?? myKey
        retainQueue(
          retainKeyRef.current,
          queueRef.current,
          persistedKeyRef.current
        )
      }
    }
    const handleVisibilityChange = () => {
      if (
        document.visibilityState !== "visible" ||
        !storageKeyRef.current ||
        queueRef.current.length === 0
      ) {
        return
      }
      const myOwnerId = getOwnerId()
      const myKey = ownerQueueStorageKey(
        storageKeyRef.current,
        myOwnerId,
        backendScope
      )
      const raw = readLocalStorageItem(myKey)
      if (raw === undefined) return
      const record = parsePersistedRecord(raw)
      if (!record || record.ownerId !== myOwnerId) return
      const refreshed = writePersistedQueue(
        storageKeyRef.current,
        queueRef.current,
        myOwnerId
      )
      persistedKeyRef.current = refreshed ?? myKey
    }
    window.addEventListener("storage", handleStorage)
    window.addEventListener("pagehide", handlePageHide)
    window.addEventListener("pageshow", handlePageShow)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => {
      window.removeEventListener("storage", handleStorage)
      window.removeEventListener("pagehide", handlePageHide)
      window.removeEventListener("pageshow", handlePageShow)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [storageKey, getOwnerId])
  const hasQueuedItems = queue.length > 0
  useEffect(() => {
    if (!storageKey || !hasQueuedItems || typeof window === "undefined") return
    const backendScope = getQueueBackendScope()
    if (!backendScope) return
    const timer = window.setInterval(() => {
      if (!storageKeyRef.current || queueRef.current.length === 0) return
      const myOwnerId = getOwnerId()
      const myKey = ownerQueueStorageKey(
        storageKeyRef.current,
        myOwnerId,
        backendScope
      )
      const raw = readLocalStorageItem(myKey)
      if (raw === undefined) return
      const record = parsePersistedRecord(raw)
      if (!record || record.ownerId !== myOwnerId) return
      const refreshed = writePersistedQueue(
        storageKeyRef.current,
        queueRef.current,
        myOwnerId
      )
      persistedKeyRef.current = refreshed ?? myKey
    }, QUEUE_OWNER_RENEW_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [storageKey, hasQueuedItems, getOwnerId])
  useEffect(() => {
    const key = retainKeyRef.current
    return () => {
      if (!key) {
        if (storageKeyRef.current) {
          releasePersistedQueueOwner(storageKeyRef.current, getOwnerId())
        }
        return
      }
      if (retainOnUnmountRef.current?.() === true) {
        retainQueue(key, queueRef.current, persistedKeyRef.current)
        retainEditingItem(key, editingItemIdRef.current)
      } else {
        retainedQueues.delete(key)
        retainedEditingItemIds.delete(key)
        retainedPersistedKeys.delete(key)
        if (storageKeyRef.current) {
          removeOwnPersistedQueue(storageKeyRef.current, getOwnerId())
        }
      }
    }
  }, [getOwnerId])

  // Update the authoritative ref first, then schedule the render. A plain value
  // (not a functional updater) is correct because `queueRef.current` is always
  // the latest committed value.
  const commit = useCallback(
    (next: QueuedMessage[]) => {
      queueRef.current = next
      persistedKeyRef.current = writePersistedQueue(
        storageKeyRef.current,
        next,
        getOwnerId()
      )
      retainQueue(retainKeyRef.current, next, persistedKeyRef.current)
      setQueue(next)
    },
    [getOwnerId]
  )

  const enqueue = useCallback(
    (draft: PromptDraft, modeId: string | null, opts?: QueueItemOptions) => {
      commit([
        ...queueRef.current,
        {
          id: randomUUID(),
          draft,
          modeId,
          ...(opts?.adoptSendTimeMode ? { adoptSendTimeMode: true } : {}),
          ...(opts?.promptHandle ? { promptHandle: opts.promptHandle } : {}),
        },
      ])
    },
    [commit]
  )

  const requeueFront = useCallback(
    (
      draft: PromptDraft,
      modeId: string | null,
      opts?: { promptHandle?: PromptHandle | null }
    ) => {
      commit([
        {
          id: randomUUID(),
          draft,
          modeId,
          ...(opts?.promptHandle ? { promptHandle: opts.promptHandle } : {}),
        },
        ...queueRef.current,
      ])
    },
    [commit]
  )

  const dequeue = useCallback((): QueuedMessage | undefined => {
    const current = queueRef.current
    if (current.length === 0) return undefined
    commit(current.slice(1))
    return current[0]
  }, [commit])

  const remove = useCallback(
    (id: string) => {
      if (editingItemIdRef.current === id) {
        editingItemIdRef.current = null
        retainEditingItem(retainKeyRef.current, null)
        setEditingItemId(null)
      }
      commit(queueRef.current.filter((item) => item.id !== id))
    },
    [commit]
  )

  const reorder = useCallback(
    (items: QueuedMessage[]) => {
      // Apply a reorder ONLY if it is a true permutation of the live queue, and
      // rebuild it from the AUTHORITATIVE items rather than the caller's
      // (possibly stale) objects. A drag emission carries the queue order from
      // the render it began in; if the live queue changed since (dequeue /
      // requeue / remove / updateItem), the dragged array is stale. Reject any
      // length mismatch, unknown id, or repeated id (e.g. `[A, A]` would
      // otherwise drop `B` and duplicate `A`); commit the current item objects
      // in the requested order so a concurrent `updateItem` isn't clobbered.
      const current = queueRef.current
      if (items.length !== current.length) return
      const byId = new Map(current.map((item) => [item.id, item]))
      const seen = new Set<string>()
      const next: QueuedMessage[] = []
      for (const item of items) {
        const authoritative = byId.get(item.id)
        if (!authoritative || seen.has(item.id)) return
        seen.add(item.id)
        next.push(authoritative)
      }
      commit(next)
    },
    [commit]
  )

  const updateItem = useCallback(
    (id: string, draft: PromptDraft) => {
      const current = queueRef.current
      const gone = !current.some((item) => item.id === id)
      const rows =
        gone && editedRef.current?.id === id
          ? [...current, editedRef.current]
          : current
      commit(
        rows.map((item) =>
          item.id === id ? withoutPromptHandle({ ...item, draft }) : item
        )
      )
      editingItemIdRef.current = null
      retainEditingItem(retainKeyRef.current, null)
      setEditingItemId(null)
    },
    [commit]
  )

  const holdItem = useCallback(
    (
      id: string,
      draft: PromptDraft,
      promptHandle: PromptHandle,
      sentDraft: PromptDraft
    ) => {
      const current = queueRef.current
      const target = current.find((item) => item.id === id)
      if (!target || target.draft !== sentDraft) return
      commit(
        current.map((item) =>
          item.id === id ? { ...item, draft, promptHandle } : item
        )
      )
    },
    [commit]
  )

  const moveToFront = useCallback(
    (id: string) => {
      const current = queueRef.current
      const index = current.findIndex((item) => item.id === id)
      if (index <= 0) return
      commit([current[index], ...current.filter((item) => item.id !== id)])
    },
    [commit]
  )

  const getQueueLength = useCallback(() => queueRef.current.length, [])

  const startEditing = useCallback((id: string) => {
    editingItemIdRef.current = id
    editedRef.current = queueRef.current.find((item) => item.id === id)
    retainEditingItem(retainKeyRef.current, id)
    setEditingItemId(id)
  }, [])

  const cancelEditing = useCallback(() => {
    editingItemIdRef.current = null
    editedRef.current = undefined
    retainEditingItem(retainKeyRef.current, null)
    setEditingItemId(null)
  }, [])

  return {
    queue,
    enqueue,
    requeueFront,
    dequeue,
    remove,
    reorder,
    moveToFront,
    updateItem,
    holdItem,
    getQueueLength,
    editingItemId,
    startEditing,
    cancelEditing,
  }
}
