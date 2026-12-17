"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { getAntigravitySwarmBoard } from "@/lib/api"
import type { AntigravitySwarmBoard } from "@/lib/types"

const POLL_INTERVAL_MS = 4000

export interface UseAntigravitySwarmBoardOptions {
  sessionId: string | null
  active: boolean
  liveHint?: boolean
  memberConversationId?: string | null
  postsLimit?: number
}

export interface UseAntigravitySwarmBoardResult {
  board: AntigravitySwarmBoard | null
  loading: boolean
  refreshing: boolean
  error: string | null
  refresh: () => Promise<void>
}

interface LoadedBoard {
  key: string
  board: AntigravitySwarmBoard | null
}

interface ErrorState {
  key: string
  message: string
}

/**
 * Poll Antigravity's persisted `/swarm` board on demand while the owning
 * surface is visible and either the run or at least one swarm member is
 * active (`working` / `waiting`).
 */
export function useAntigravitySwarmBoard({
  sessionId,
  active,
  liveHint = false,
  memberConversationId = null,
  postsLimit = 0,
}: UseAntigravitySwarmBoardOptions): UseAntigravitySwarmBoardResult {
  const fetchKey = sessionId ? `${sessionId}:${postsLimit}` : null
  const [loaded, setLoaded] = useState<LoadedBoard | null>(null)
  const [errorState, setErrorState] = useState<ErrorState | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  const inFlightKeyRef = useRef<string | null>(null)
  const activeKeyRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runFetch = useCallback(
    async (force: boolean) => {
      if (!sessionId || !fetchKey) return
      if (!force && inFlightKeyRef.current === fetchKey) return
      const seq = ++seqRef.current
      inFlightKeyRef.current = fetchKey
      try {
        const result = await getAntigravitySwarmBoard(sessionId, postsLimit)
        if (!mountedRef.current || seq !== seqRef.current) return
        setLoaded({ key: fetchKey, board: result })
        setErrorState((prev) => (prev?.key === fetchKey ? null : prev))
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return
        const message = err instanceof Error ? err.message : String(err)
        setLoaded((prev) =>
          prev?.key === fetchKey ? prev : { key: fetchKey, board: null }
        )
        setErrorState({ key: fetchKey, message })
      } finally {
        if (seq === seqRef.current) {
          inFlightKeyRef.current = null
        }
      }
    },
    [sessionId, fetchKey, postsLimit]
  )

  useEffect(() => {
    if (!active || !sessionId || !fetchKey) {
      activeKeyRef.current = null
      return
    }
    activeKeyRef.current = fetchKey
    let disposed = false
    if (inFlightKeyRef.current !== fetchKey) {
      const seq = ++seqRef.current
      inFlightKeyRef.current = fetchKey
      getAntigravitySwarmBoard(sessionId, postsLimit)
        .then((result) => {
          if (disposed || !mountedRef.current || seq !== seqRef.current) return
          setLoaded({ key: fetchKey, board: result })
          setErrorState((prev) => (prev?.key === fetchKey ? null : prev))
        })
        .catch((err: unknown) => {
          if (disposed || !mountedRef.current || seq !== seqRef.current) return
          const message = err instanceof Error ? err.message : String(err)
          setLoaded((prev) =>
            prev?.key === fetchKey ? prev : { key: fetchKey, board: null }
          )
          setErrorState({ key: fetchKey, message })
        })
        .finally(() => {
          if (seq === seqRef.current) {
            inFlightKeyRef.current = null
          }
        })
    }
    return () => {
      disposed = true
      activeKeyRef.current = null
      seqRef.current += 1
      if (inFlightKeyRef.current === fetchKey) {
        inFlightKeyRef.current = null
      }
    }
  }, [active, sessionId, fetchKey, postsLimit])

  const prevLiveHintRef = useRef(liveHint)
  useEffect(() => {
    const flippedLive = !prevLiveHintRef.current && liveHint
    prevLiveHintRef.current = liveHint
    if (!flippedLive || !active || !sessionId || !fetchKey) return
    const seq = ++seqRef.current
    inFlightKeyRef.current = fetchKey
    getAntigravitySwarmBoard(sessionId, postsLimit)
      .then((result) => {
        if (
          !mountedRef.current ||
          activeKeyRef.current !== fetchKey ||
          seq !== seqRef.current
        ) {
          return
        }
        setLoaded({ key: fetchKey, board: result })
        setErrorState((prev) => (prev?.key === fetchKey ? null : prev))
      })
      .catch((err: unknown) => {
        if (
          !mountedRef.current ||
          activeKeyRef.current !== fetchKey ||
          seq !== seqRef.current
        ) {
          return
        }
        const message = err instanceof Error ? err.message : String(err)
        setLoaded((prev) =>
          prev?.key === fetchKey ? prev : { key: fetchKey, board: null }
        )
        setErrorState({ key: fetchKey, message })
      })
      .finally(() => {
        if (seq === seqRef.current) {
          inFlightKeyRef.current = null
        }
      })
  }, [liveHint, active, sessionId, fetchKey, postsLimit])

  const board =
    active && fetchKey && loaded?.key === fetchKey ? loaded.board : null
  const error =
    active && fetchKey && errorState?.key === fetchKey
      ? errorState.message
      : null
  const loading = Boolean(
    active && fetchKey && loaded?.key !== fetchKey && error == null
  )

  const hasActiveMember = memberConversationId
    ? (board?.members.some(
        (member) =>
          member.conversation_id === memberConversationId &&
          (member.status === "working" || member.status === "waiting")
      ) ?? false)
    : (board?.members.some(
        (member) => member.status === "working" || member.status === "waiting"
      ) ?? false)
  const shouldPoll = Boolean(
    active && fetchKey && (liveHint || hasActiveMember)
  )

  useEffect(() => {
    if (!shouldPoll) return
    const timer = window.setInterval(() => {
      void runFetch(false)
    }, POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [shouldPoll, runFetch])

  const refresh = useCallback(async () => {
    if (!fetchKey) return
    setRefreshing(true)
    try {
      await runFetch(true)
    } finally {
      if (mountedRef.current) {
        setRefreshing(false)
      }
    }
  }, [fetchKey, runFetch])

  return {
    board,
    loading,
    refreshing,
    error,
    refresh,
  }
}
