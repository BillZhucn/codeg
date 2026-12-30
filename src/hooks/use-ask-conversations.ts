"use client"

import { useEffect, useRef, useState } from "react"
import {
  listAskConversations,
  listCheckConversations,
  listDelegatedConversations,
} from "@/lib/api"
import { withStatus } from "@/lib/conversation-outcome"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import { useDelegatedConversationStatusStore } from "@/stores/delegated-conversation-status-store"
import {
  CONVERSATION_CHANGED_EVENT,
  type ConversationChange,
  type DbConversationSummary,
} from "@/lib/types"

/** The kinds of conversation a conversation lists as its own in Session
 *  Details: its delegated sessions, its asks, and the personal agent's checks
 *  of its messages. */
export type LinkedConversationKind = "ask" | "check" | "delegate"

function listOf(
  kind: LinkedConversationKind,
  parentId: number
): Promise<DbConversationSummary[]> {
  if (kind === "delegate") return listDelegatedConversations(parentId)
  return kind === "check"
    ? listCheckConversations(parentId)
    : listAskConversations(parentId)
}

/** Newest first, id as the tie-break — the backend's `list_ask_children`
 *  order, so a row added live lands where a refetch would put it. */
function byCreatedAtDesc(
  a: DbConversationSummary,
  b: DbConversationSummary
): number {
  if (a.created_at > b.created_at) return -1
  if (a.created_at < b.created_at) return 1
  return b.id - a.id
}

/**
 * Fold one `conversation://changed` event into `parentId`'s ask list (or,
 * given `kind`, its check list).
 *
 * - An upsert naming `parentId` inserts or replaces the row.
 * - An upsert of a listed row that no longer names it — unlinked into an
 *   ordinary conversation — drops it.
 * - A delete drops the row; a status change patches it.
 *
 * Returns `rows` itself when the event doesn't touch the list, so a caller's
 * state setter bails out of the re-render.
 */
export function applyAskConversationChange(
  rows: readonly DbConversationSummary[],
  parentId: number,
  change: ConversationChange,
  kind: LinkedConversationKind = "ask"
): readonly DbConversationSummary[] {
  if (change.kind === "upsert") {
    const { summary } = change
    const index = rows.findIndex((row) => row.id === summary.id)
    if (summary.kind === kind && summary.parent_id === parentId) {
      const next = rows.slice()
      if (index < 0) next.push(summary)
      else next[index] = summary
      return next.sort(byCreatedAtDesc)
    }
    if (index < 0) return rows
    return rows.filter((row) => row.id !== summary.id)
  }
  // Asks and checks take no part in unread.
  if (change.kind === "read") return rows
  const index = rows.findIndex((row) => row.id === change.id)
  if (index < 0) return rows
  if (change.kind === "deleted") {
    return rows.filter((row) => row.id !== change.id)
  }
  if (rows[index].status === change.status) return rows
  const next = rows.slice()
  next[index] = withStatus(rows[index], change.status)
  return next
}

interface LoadedAsks {
  parentId: number
  kind: LinkedConversationKind
  rows: readonly DbConversationSummary[]
}

/**
 * The ask conversations of `parentId` (a persisted conversation's id), newest
 * first, kept live: rows created, renamed, unlinked or deleted anywhere reach
 * the list through `conversation://changed`, and a transport reconnect (which
 * drops the events sent while it was down) re-fetches.
 *
 * `null` while the first fetch is in flight, or when there is no parent.
 */
export function useAskConversations(
  parentId: number | null
): readonly DbConversationSummary[] | null {
  return useLinkedConversations(parentId, "ask")
}

/** The check conversations of `parentId`, kept live the way
 *  {@link useAskConversations} keeps its asks. */
export function useCheckConversations(
  parentId: number | null
): readonly DbConversationSummary[] | null {
  return useLinkedConversations(parentId, "check")
}

/** The delegated conversations of `parentId`, kept live the way
 *  {@link useAskConversations} keeps its asks. */
export function useDelegatedConversations(
  parentId: number | null
): readonly DbConversationSummary[] | null {
  return useLinkedConversations(parentId, "delegate")
}

/** `parentId`'s delegates, asks, or checks, by `kind` (see
 *  {@link useAskConversations}). */
export function useLinkedConversations(
  parentId: number | null,
  kind: LinkedConversationKind,
  refreshNonce?: number
): readonly DbConversationSummary[] | null {
  const [loaded, setLoaded] = useState<LoadedAsks | null>(null)
  const loadRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (parentId == null) {
      loadRef.current = null
      return
    }
    let disposed = false
    let reqSeq = 0
    // Events that land before the fetch answers are replayed onto it: the
    // fetch may have read the table before an ask created meanwhile.
    let early: ConversationChange[] | null = []

    const load = () => {
      const seq = ++reqSeq
      early = early ?? []
      listOf(kind, parentId)
        .then((fetched) => {
          if (disposed || seq !== reqSeq) return
          let rows: readonly DbConversationSummary[] = fetched
          for (const change of early ?? []) {
            rows = applyAskConversationChange(rows, parentId, change, kind)
          }
          early = null
          if (kind === "delegate") {
            useDelegatedConversationStatusStore
              .getState()
              .observeSummaries(rows)
          }
          setLoaded({ parentId, kind, rows })
        })
        .catch((error: unknown) => {
          if (disposed || seq !== reqSeq) return
          console.error(`[${kind}-conversations] list failed:`, error)
          early = null
          setLoaded((prev) =>
            prev?.parentId === parentId && prev.kind === kind
              ? prev
              : { parentId, kind, rows: [] }
          )
        })
    }
    loadRef.current = load

    let unlisten: (() => void) | undefined
    void (async () => {
      const dispose = await subscribe<ConversationChange>(
        CONVERSATION_CHANGED_EVENT,
        (change) => {
          if (early) {
            early.push(change)
            return
          }
          if (kind === "delegate") {
            const statusStore = useDelegatedConversationStatusStore.getState()
            if (change.kind === "upsert") {
              if (
                change.summary.kind === "delegate" &&
                change.summary.parent_id === parentId
              ) {
                statusStore.observeSummary(change.summary)
              }
            } else if (change.kind === "status") {
              statusStore.observeStatus(change.id, change.status)
            } else {
              statusStore.observeDeleted(change.id)
            }
          }
          setLoaded((prev) => {
            if (prev?.parentId !== parentId || prev.kind !== kind) return prev
            const rows = applyAskConversationChange(
              prev.rows,
              parentId,
              change,
              kind
            )
            return rows === prev.rows ? prev : { parentId, kind, rows }
          })
        }
      )
      if (disposed) dispose()
      else unlisten = dispose
    })()
    load()
    const offReconnect = onTransportReconnect(load)

    return () => {
      disposed = true
      loadRef.current = null
      unlisten?.()
      offReconnect?.()
    }
  }, [parentId, kind])

  const prevRefreshNonceRef = useRef(refreshNonce)
  useEffect(() => {
    if (refreshNonce === prevRefreshNonceRef.current) return
    prevRefreshNonceRef.current = refreshNonce
    loadRef.current?.()
  }, [refreshNonce])

  if (
    parentId == null ||
    loaded?.parentId !== parentId ||
    loaded.kind !== kind
  ) {
    return null
  }
  return loaded.rows
}
