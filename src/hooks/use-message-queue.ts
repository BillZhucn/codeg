"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { PromptDraft, PromptHandle } from "@/lib/types"
import { randomUUID } from "@/lib/utils"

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

const QUEUE_STORAGE_PREFIX = "codeg:message-queue:v1:"

function queueStorageFullKey(storageKey: string): string {
  return `${QUEUE_STORAGE_PREFIX}${storageKey}`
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

function readPersistedQueue(storageKey: string | undefined): QueuedMessage[] {
  if (!storageKey || typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(queueStorageFullKey(storageKey))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const items: QueuedMessage[] = []
    for (const entry of parsed) {
      if (!isValidQueuedMessage(entry)) continue
      items.push(withoutPromptHandle(entry))
    }
    return items
  } catch {
    return []
  }
}

function writePersistedQueue(
  storageKey: string | undefined,
  next: QueuedMessage[]
): void {
  if (!storageKey || typeof window === "undefined") return
  const fullKey = queueStorageFullKey(storageKey)
  if (next.length === 0) {
    try {
      window.localStorage.removeItem(fullKey)
    } catch {
      /* ignore */
    }
    return
  }
  const serializable = next.map(withoutPromptHandle)
  try {
    window.localStorage.setItem(fullKey, JSON.stringify(serializable))
  } catch {
    // QuotaExceededError (e.g. large base64 image in a queued draft): fall back
    // to persisting display text so the user's message text is never lost.
    const textOnly: QueuedMessage[] = serializable.map((item) => ({
      ...item,
      draft: {
        blocks: [{ type: "text", text: item.draft.displayText }],
        displayText: item.draft.displayText,
      },
    }))
    try {
      window.localStorage.setItem(fullKey, JSON.stringify(textOnly))
    } catch {
      /* ignore */
    }
  }
}

/** Remove the persisted queue for `storageKey`. */
export function discardPersistedMessageQueue(storageKey: string): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.removeItem(queueStorageFullKey(storageKey))
  } catch {
    /* ignore */
  }
}

function retainQueue(key: string | undefined, next: QueuedMessage[]): void {
  if (!key) return
  if (next.length === 0) retainedQueues.delete(key)
  else retainedQueues.set(key, next)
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

/** Forget the queue kept under `key` (its surface is gone for good). */
export function discardRetainedMessageQueue(key: string): void {
  retainedQueues.delete(key)
  retainedEditingItemIds.delete(key)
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
   *  user changed is sent, and admitted, afresh. */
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
  const [queue, setQueue] = useState<QueuedMessage[]>(() => {
    const retained = retainKey ? retainedQueues.get(retainKey) : undefined
    if (retained) return retained
    return readPersistedQueue(storageKey)
  })
  const [editingItemId, setEditingItemId] = useState<string | null>(() => {
    if (!retainKey) return null
    const retainedId = retainedEditingItemIds.get(retainKey) ?? null
    if (!retainedId) return null
    const retained = retainedQueues.get(retainKey) ?? []
    return retained.some((item) => item.id === retainedId) ? retainedId : null
  })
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
    if (prevKey && queueRef.current.length > 0) {
      writePersistedQueue(storageKey, queueRef.current)
      discardPersistedMessageQueue(prevKey)
      return
    }
    if (prevKey) {
      discardPersistedMessageQueue(prevKey)
    }
    if (queueRef.current.length === 0 && storageKey) {
      const hydrated = readPersistedQueue(storageKey)
      if (hydrated.length > 0) {
        queueRef.current = hydrated
        retainQueue(retainKeyRef.current, hydrated)
        // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrates persisted queue after storageKey switches
        setQueue(hydrated)
      }
    }
  }, [storageKey])
  useEffect(() => {
    const key = retainKeyRef.current
    return () => {
      if (!key) return
      if (retainOnUnmountRef.current?.() === true) {
        retainQueue(key, queueRef.current)
        retainEditingItem(key, editingItemIdRef.current)
      } else {
        retainedQueues.delete(key)
        retainedEditingItemIds.delete(key)
        if (storageKeyRef.current) {
          discardPersistedMessageQueue(storageKeyRef.current)
        }
      }
    }
  }, [])

  // Update the authoritative ref first, then schedule the render. A plain value
  // (not a functional updater) is correct because `queueRef.current` is always
  // the latest committed value.
  const commit = useCallback((next: QueuedMessage[]) => {
    queueRef.current = next
    retainQueue(retainKeyRef.current, next)
    writePersistedQueue(storageKeyRef.current, next)
    setQueue(next)
  }, [])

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
      commit(
        queueRef.current.map((item) =>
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
    retainEditingItem(retainKeyRef.current, id)
    setEditingItemId(id)
  }, [])

  const cancelEditing = useCallback(() => {
    editingItemIdRef.current = null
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
