"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  mergeChildBatch,
  reserveChildRows,
  updateParentIds,
  updateFailedParents,
  type ChildLoadResult,
} from "@/components/conversations/child-load-state"
import { useSubsessionSync } from "@/hooks/use-subsession-sync"
import type { ConversationStop } from "@/lib/agent-contract"
import { listChildConversations } from "@/lib/api"
import type { AttentionKind } from "@/lib/conversation-attention"
import {
  createSidebarChildLoadScheduler,
  type SidebarChildLoadScheduler,
} from "@/lib/sidebar-child-loader"
import {
  getWebConnectionSnapshot,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"
import type { DbConversationSummary } from "@/lib/types"
import {
  isConversationDeleted,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

import {
  MAX_MOBILE_SUBSESSION_DEPTH,
  type ConversationRowData,
} from "../rows/conversation-row"
import {
  buildMobileAncestorSets,
  buildMobileParentLookup,
  collectEligibleMobileSubsessionParents,
  type MobileSubsessionPeekContext,
} from "./mobile-subsession-visibility"

const EMPTY_STOPS: Readonly<Record<number, ConversationStop | undefined>> = {}

const STORAGE_KEY = "codeg:mobile-conversations-expanded"

function loadExpandedIds(): Set<number> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const next = new Set<number>()
    for (const value of parsed) {
      if (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value > 0
      ) {
        next.add(value)
      }
    }
    return next
  } catch {
    return new Set()
  }
}

function saveExpandedIds(ids: ReadonlySet<number>): void {
  try {
    if (ids.size === 0) window.localStorage.removeItem(STORAGE_KEY)
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...ids]))
  } catch {
    // Private mode or full quota: expansion just is not remembered.
  }
}

/**
 * Manages lazy-loaded, live-synced sub-session expansion for the mobile
 * conversations list. Mirrors the desktop sidebar's child loader, tombstone,
 * root-detach, parent-mutation-seq, and reconnect guards without coupling to
 * virtualizer internals.
 */
export function useMobileSubsessions({
  visibleRoots,
  selectedId,
  attention = null,
  stops = EMPTY_STOPS,
  live = true,
}: {
  visibleRoots: readonly ConversationRowData[]
  selectedId: number | null
  attention?: ReadonlyMap<number, AttentionKind> | null
  stops?: Readonly<Record<number, ConversationStop | undefined>>
  live?: boolean
}) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(
    () => new Set()
  )
  const [expandedHydrated, setExpandedHydrated] = useState(false)
  const [childrenByParent, setChildrenByParent] = useState<
    Map<number, DbConversationSummary[]>
  >(() => new Map())
  const [loadingParentIds, setLoadingParentIds] = useState<ReadonlySet<number>>(
    () => new Set()
  )
  const [failedParentIds, setFailedParentIds] = useState<ReadonlySet<number>>(
    () => new Set()
  )

  const parentByConversationId = useAppWorkspaceStore(
    (s) => s.parentByConversationId
  )
  const conversations = useAppWorkspaceStore((s) => s.conversations)

  const expandedIdsRef = useRef(expandedIds)
  const childrenByParentRef = useRef(childrenByParent)
  const deletedChildIdsRef = useRef<Set<number>>(new Set())
  const rootIdsRef = useRef<Set<number>>(new Set())
  const schedulerRef = useRef<SidebarChildLoadScheduler | null>(null)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const pendingCompletionsRef = useRef<ChildLoadResult[]>([])
  const flushScheduledRef = useRef(false)
  const eligibleIdsRef = useRef<Set<number>>(new Set())
  const startBatchRef = useRef<(ids: number[]) => void>(() => {})
  const autoExpandedForSelectedRef = useRef<number | null>(null)

  const getScheduler = useCallback(() => {
    schedulerRef.current ??= createSidebarChildLoadScheduler()
    return schedulerRef.current
  }, [])

  useEffect(() => {
    expandedIdsRef.current = expandedIds
  }, [expandedIds])

  useEffect(() => {
    childrenByParentRef.current = childrenByParent
  }, [childrenByParent])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      schedulerRef.current?.clear()
    }
  }, [])

  useEffect(() => {
    // After mount: the static page has no storage to read.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setExpandedIds(loadExpandedIds())
    setExpandedHydrated(true)
  }, [])

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }, [])

  const scheduleRetryTimer = useCallback(() => {
    clearRetryTimer()
    if (!mountedRef.current) return
    if (getWebConnectionSnapshot() !== "connected") return
    const delay = getScheduler().getNextRetryDelayMs(eligibleIdsRef.current)
    if (delay === null) return
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null
      if (!mountedRef.current) return
      if (getWebConnectionSnapshot() !== "connected") return
      const next = getScheduler().syncEligible([...eligibleIdsRef.current], {
        canAutoLoad: true,
      })
      if (next.length > 0) startBatchRef.current(next)
    }, delay)
  }, [clearRetryTimer, getScheduler])

  const flushCompletions = useCallback(() => {
    flushScheduledRef.current = false
    if (!mountedRef.current) {
      pendingCompletionsRef.current = []
      return
    }
    const batch = pendingCompletionsRef.current
    pendingCompletionsRef.current = []
    if (batch.length === 0) return

    const storeState = useAppWorkspaceStore.getState()
    const knownParents = storeState.parentByConversationId
    const deleted = deletedChildIdsRef.current
    const roots = rootIdsRef.current

    const filterLiveFetched = (
      parentId: number,
      seqAtRequest: number,
      fetched: DbConversationSummary[]
    ): DbConversationSummary[] =>
      fetched.filter((c) => {
        if (deleted.has(c.id) || roots.has(c.id)) return false
        if (isConversationDeleted(c.id)) return false
        if (storeState.wasParentMutatedSince(c.id, seqAtRequest)) {
          return knownParents.get(c.id) === parentId
        }
        return true
      })

    for (const item of batch) {
      if (item.failed || !item.fetched) continue
      const liveFetched = filterLiveFetched(
        item.id,
        item.seqAtRequest,
        item.fetched
      )
      storeState.recordConversationParents(liveFetched, {
        parentId: item.id,
        seqAtRequest: item.seqAtRequest,
      })
    }

    const scheduler = getScheduler()
    const completedIds = batch.map((item) => item.id)
    setChildrenByParent((prev) =>
      mergeChildBatch(prev, batch, filterLiveFetched)
    )
    setLoadingParentIds((prev) => updateParentIds(prev, completedIds, "delete"))
    setFailedParentIds((prev) => updateFailedParents(prev, batch, scheduler))

    const nextWave = scheduler.dequeueNextBatch({
      canAutoLoad: getWebConnectionSnapshot() === "connected",
    })
    if (nextWave.length > 0) startBatchRef.current(nextWave)
    scheduleRetryTimer()
  }, [getScheduler, scheduleRetryTimer])

  const startBatch = useCallback(
    (ids: number[]) => {
      if (ids.length === 0 || !mountedRef.current) return
      setChildrenByParent((prev) => reserveChildRows(prev, ids))
      setLoadingParentIds((prev) => updateParentIds(prev, ids, "add"))
      setFailedParentIds((prev) => updateParentIds(prev, ids, "delete"))

      const scheduleFlush = () => {
        if (!flushScheduledRef.current) {
          flushScheduledRef.current = true
          queueMicrotask(flushCompletions)
        }
      }

      const scheduler = getScheduler()
      for (const id of ids) {
        const seqAtRequest = useAppWorkspaceStore
          .getState()
          .getParentMutationSeq()
        listChildConversations(id).then(
          (fetched) => {
            scheduler.markSucceeded(id)
            pendingCompletionsRef.current.push({ id, seqAtRequest, fetched })
            scheduleFlush()
          },
          () => {
            scheduler.markFailed(id, {
              offline: getWebConnectionSnapshot() !== "connected",
            })
            pendingCompletionsRef.current.push({
              id,
              seqAtRequest,
              failed: true,
            })
            scheduleFlush()
          }
        )
      }
    },
    [flushCompletions, getScheduler]
  )

  useEffect(() => {
    startBatchRef.current = startBatch
  }, [startBatch])

  const handleReconnect = useCallback(() => {
    clearRetryTimer()
    getScheduler().resetOnReconnect()
    setChildrenByParent((prev) => (prev.size === 0 ? prev : new Map()))
    setLoadingParentIds((prev) => (prev.size === 0 ? prev : new Set()))
    setFailedParentIds((prev) => (prev.size === 0 ? prev : new Set()))
  }, [clearRetryTimer, getScheduler])

  useSubsessionSync({
    setChildrenByParent,
    deletedChildIdsRef,
    rootIdsRef,
    onReconnect: handleReconnect,
  })

  useEffect(() => {
    let prevState = getWebConnectionSnapshot()
    return subscribeWebConnection(() => {
      const nextState = getWebConnectionSnapshot()
      if (nextState === prevState) return
      const recovered = prevState !== "connected" && nextState === "connected"
      prevState = nextState
      if (recovered) handleReconnect()
      else if (nextState !== "connected") clearRetryTimer()
    })
  }, [clearRetryTimer, handleReconnect])

  const retryLoad = useCallback(
    (parentId: number) => {
      if (childrenByParentRef.current.has(parentId)) return
      setFailedParentIds((prev) => {
        if (!prev.has(parentId)) return prev
        const next = new Set(prev)
        next.delete(parentId)
        return next
      })
      startBatch(getScheduler().requestManual(parentId))
    },
    [getScheduler, startBatch]
  )

  const toggleExpand = useCallback(
    (parentId: number) => {
      const prev = expandedIdsRef.current
      const next = new Set(prev)
      const expanding = !next.has(parentId)
      if (expanding) next.add(parentId)
      else next.delete(parentId)
      expandedIdsRef.current = next
      setExpandedIds(next)
      saveExpandedIds(next)
      if (expanding && !childrenByParentRef.current.has(parentId)) {
        retryLoad(parentId)
      }
    },
    [retryLoad]
  )

  // Auto-expand the ancestor chain once when a sub-session is open beside
  // the list (split layout) or targeted by a deep link.
  useEffect(() => {
    if (!expandedHydrated) return
    if (selectedId == null) {
      autoExpandedForSelectedRef.current = null
      return
    }
    if (autoExpandedForSelectedRef.current === selectedId) return
    if (visibleRoots.some((root) => root.id === selectedId)) {
      autoExpandedForSelectedRef.current = selectedId
      return
    }
    if (!visibleRoots.some((root) => root.childCount > 0)) return

    const knownParents = new Map<number, number>(parentByConversationId)
    for (const [pid, kids] of childrenByParent) {
      for (const kid of kids) {
        if (!knownParents.has(kid.id)) knownParents.set(kid.id, pid)
      }
    }

    const ancestors: number[] = []
    const seen = new Set<number>([selectedId])
    let cursor = selectedId
    while (ancestors.length < MAX_MOBILE_SUBSESSION_DEPTH + 1) {
      const pid = knownParents.get(cursor)
      if (pid == null || seen.has(pid)) break
      seen.add(pid)
      ancestors.push(pid)
      cursor = pid
    }

    if (ancestors.length === 0) {
      if (!conversations.some((c) => c.id === selectedId)) {
        useAppWorkspaceStore
          .getState()
          .ensureConversationParentKnown(selectedId)
      }
      return
    }

    const topAncestor = ancestors[ancestors.length - 1]!
    const topIsKnownRoot =
      visibleRoots.some((root) => root.id === topAncestor) ||
      conversations.some((c) => c.id === topAncestor && c.parent_id == null)
    if (!topIsKnownRoot) {
      useAppWorkspaceStore.getState().ensureConversationParentKnown(topAncestor)
    } else {
      autoExpandedForSelectedRef.current = selectedId
    }

    const prevExpanded = expandedIdsRef.current
    const missing = ancestors.filter((id) => !prevExpanded.has(id))
    if (missing.length > 0) {
      const next = new Set(prevExpanded)
      for (const id of missing) next.add(id)
      expandedIdsRef.current = next
      setExpandedIds(next)
      saveExpandedIds(next)
    }
  }, [
    expandedHydrated,
    selectedId,
    visibleRoots,
    parentByConversationId,
    childrenByParent,
    conversations,
  ])

  const parentLookup = useMemo(
    () => buildMobileParentLookup(parentByConversationId, childrenByParent),
    [parentByConversationId, childrenByParent]
  )
  const { activeAncestorIds, selectedAncestorIds } = useMemo(
    () =>
      buildMobileAncestorSets({
        parentLookup,
        attention,
        stops,
        visibleRoots,
        selectedId,
      }),
    [parentLookup, attention, stops, visibleRoots, selectedId]
  )
  const peekCtx = useMemo<MobileSubsessionPeekContext>(
    () => ({
      expandedIds,
      childrenByParent,
      loadingParentIds,
      failedParentIds,
      attention,
      stops,
      selectedId,
      live,
      activeAncestorIds,
      selectedAncestorIds,
    }),
    [
      expandedIds,
      childrenByParent,
      loadingParentIds,
      failedParentIds,
      attention,
      stops,
      selectedId,
      live,
      activeAncestorIds,
      selectedAncestorIds,
    ]
  )

  // If a root's waiting sub-session is nested deeper than depth 1 (not among
  // its already-loaded direct children), resolve its ancestor chain so
  // intermediate collapsed parents auto-load and peek down to it.
  useEffect(() => {
    if (!expandedHydrated || !live) return
    const store = useAppWorkspaceStore.getState()
    for (const root of visibleRoots) {
      const waitingId = root.waitingChildId
      if (waitingId == null || root.childCount <= 0) continue
      const kids = childrenByParent.get(root.id)
      if (kids === undefined || loadingParentIds.has(root.id)) continue
      if (kids.some((kid) => kid.id === waitingId)) continue
      const seen = new Set<number>([waitingId])
      let cursor = waitingId
      for (let step = 0; step < MAX_MOBILE_SUBSESSION_DEPTH + 1; step += 1) {
        const pid = parentLookup.get(cursor)
        if (pid == null) {
          store.ensureConversationParentKnown(cursor)
          break
        }
        if (pid === root.id || seen.has(pid)) break
        seen.add(pid)
        cursor = pid
      }
    }
  }, [
    expandedHydrated,
    live,
    visibleRoots,
    childrenByParent,
    loadingParentIds,
    parentLookup,
  ])

  // Auto-load eligible visible parents (manually expanded OR auto-peeking
  // active / waiting / selected sub-sessions, including loaded nested ones).
  useEffect(() => {
    if (!expandedHydrated) return
    const eligibleIds = collectEligibleMobileSubsessionParents(
      visibleRoots,
      peekCtx
    )
    eligibleIdsRef.current = new Set(eligibleIds)
    const canAutoLoad = getWebConnectionSnapshot() === "connected"
    const batch = getScheduler().syncEligible(eligibleIds, { canAutoLoad })
    if (batch.length > 0) {
      startBatch(batch)
    }
    scheduleRetryTimer()
  }, [
    expandedHydrated,
    visibleRoots,
    peekCtx,
    getScheduler,
    startBatch,
    scheduleRetryTimer,
  ])

  return {
    expandedIds,
    childrenByParent,
    loadingParentIds,
    failedParentIds,
    peekCtx,
    toggleExpand,
    retryLoad,
  }
}
