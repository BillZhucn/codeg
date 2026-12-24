"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { mergeChildrenById } from "@/components/conversations/sidebar-conversation-grouping"
import { useSubsessionSync } from "@/hooks/use-subsession-sync"
import { listChildConversations } from "@/lib/api"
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

const STORAGE_KEY = "codeg:mobile-conversations-expanded"

type PendingCompletion = {
  id: number
  seqAtRequest: number
  fetched?: DbConversationSummary[]
  failed?: true
}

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
}: {
  visibleRoots: readonly ConversationRowData[]
  selectedId: number | null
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
  const pendingCompletionsRef = useRef<PendingCompletion[]>([])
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

    setChildrenByParent((prev) => {
      let next: Map<number, DbConversationSummary[]> | null = null
      for (const item of batch) {
        if (item.failed || !item.fetched) {
          const cur = (next ?? prev).get(item.id)
          if (cur && cur.length > 0) continue
          if ((next ?? prev).has(item.id)) {
            next = next ?? new Map(prev)
            next.delete(item.id)
          }
          continue
        }
        const liveFetched = filterLiveFetched(
          item.id,
          item.seqAtRequest,
          item.fetched
        )
        const buffered = (next ?? prev).get(item.id)
        const merged =
          buffered && buffered.length > 0
            ? mergeChildrenById(liveFetched, buffered)
            : liveFetched
        next = next ?? new Map(prev)
        next.set(item.id, merged)
      }
      return next ?? prev
    })

    setLoadingParentIds((prev) => {
      let next: Set<number> | null = null
      for (const item of batch) {
        if ((next ?? prev).has(item.id)) {
          next = next ?? new Set(prev)
          next.delete(item.id)
        }
      }
      return next ?? prev
    })

    const scheduler = getScheduler()
    setFailedParentIds((prev) => {
      let next: Set<number> | null = null
      for (const item of batch) {
        const exhausted =
          Boolean(item.failed) && scheduler.isAutoRetryExhausted(item.id)
        const has = (next ?? prev).has(item.id)
        if (exhausted && !has) {
          next = next ?? new Set(prev)
          next.add(item.id)
        } else if (!exhausted && has) {
          next = next ?? new Set(prev)
          next.delete(item.id)
        }
      }
      return next ?? prev
    })

    const nextWave = scheduler.dequeueNextBatch({
      canAutoLoad: getWebConnectionSnapshot() === "connected",
    })
    if (nextWave.length > 0) startBatchRef.current(nextWave)
    scheduleRetryTimer()
  }, [getScheduler, scheduleRetryTimer])

  const startBatch = useCallback(
    (ids: number[]) => {
      if (ids.length === 0 || !mountedRef.current) return
      // Insert placeholder entries before fetching so concurrent live child
      // upserts buffer instead of being dropped.
      setChildrenByParent((prev) => {
        let next: Map<number, DbConversationSummary[]> | null = null
        for (const id of ids) {
          if ((next ?? prev).has(id)) continue
          next = next ?? new Map(prev)
          next.set(id, [])
        }
        return next ?? prev
      })
      setLoadingParentIds((prev) => {
        let next: Set<number> | null = null
        for (const id of ids) {
          if ((next ?? prev).has(id)) continue
          next = next ?? new Set(prev)
          next.add(id)
        }
        return next ?? prev
      })
      setFailedParentIds((prev) => {
        if (prev.size === 0) return prev
        let next: Set<number> | null = null
        for (const id of ids) {
          if (!(next ?? prev).has(id)) continue
          next = next ?? new Set(prev)
          next.delete(id)
        }
        return next ?? prev
      })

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

  // Auto-load eligible visible expanded parents (including loaded nested ones).
  useEffect(() => {
    if (!expandedHydrated) return
    const eligibleIds: number[] = []
    const eligibleSet = new Set<number>()
    const visited = new Set<number>()
    const collect = (id: number, childCount: number, depth: number) => {
      if (depth >= MAX_MOBILE_SUBSESSION_DEPTH || childCount <= 0) return
      if (visited.has(id)) return
      visited.add(id)
      if (!expandedIds.has(id)) return
      const kids = childrenByParent.get(id)
      if (kids === undefined) {
        if (!eligibleSet.has(id)) {
          eligibleSet.add(id)
          eligibleIds.push(id)
        }
        return
      }
      for (const kid of kids) {
        collect(kid.id, kid.child_count, depth + 1)
      }
    }
    for (const root of visibleRoots) {
      collect(root.id, root.childCount, 0)
    }
    eligibleIdsRef.current = eligibleSet
    const canAutoLoad = getWebConnectionSnapshot() === "connected"
    const batch = getScheduler().syncEligible(eligibleIds, { canAutoLoad })
    if (batch.length > 0) {
      startBatch(batch)
    }
    scheduleRetryTimer()
  }, [
    expandedHydrated,
    visibleRoots,
    expandedIds,
    childrenByParent,
    getScheduler,
    startBatch,
    scheduleRetryTimer,
  ])

  return {
    expandedIds,
    childrenByParent,
    loadingParentIds,
    failedParentIds,
    toggleExpand,
    retryLoad,
  }
}
