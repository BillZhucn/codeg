"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { getAntigravityTeamworkBoard } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { AntigravityTeamworkBoard } from "@/lib/types"

const POLL_INTERVAL_MS = 4000

export interface UseAntigravityTeamworkBoardOptions {
  sessionId: string | null
  active: boolean
  liveHint?: boolean
  memberConversationId?: string | null
  /** When tracking `memberConversationId`, keep polling while `matchedMember`
   *  is not yet in `board` (e.g. newly launched sentinel before scratch files
   *  appear). Defaults to `true`; callers probing an arbitrary session id that
   *  may not belong to Teamwork pass `false` once no live launch hint exists. */
  awaitUnmatchedMember?: boolean
  includeDocs?: boolean
}

export interface UseAntigravityTeamworkBoardResult {
  board: AntigravityTeamworkBoard | null
  loading: boolean
  refreshing: boolean
  error: string | null
  refresh: () => Promise<void>
}

interface LoadedBoard {
  key: string
  board: AntigravityTeamworkBoard | null
}

interface ErrorState {
  key: string
  message: string
}

function isActiveStatus(status: string): boolean {
  return status === "working" || status === "waiting"
}

function isActivePhase(phase: string): boolean {
  return phase === "running" || phase === "interview"
}

/**
 * Poll Antigravity's `/teamwork` hierarchy and state files on demand while the
 * owning surface is visible and either the conversation round or at least one
 * teamwork run/member is active.
 */
export function useAntigravityTeamworkBoard({
  sessionId,
  active,
  liveHint = false,
  memberConversationId = null,
  awaitUnmatchedMember = true,
  includeDocs = false,
}: UseAntigravityTeamworkBoardOptions): UseAntigravityTeamworkBoardResult {
  const fetchKey = sessionId ? `${sessionId}:${includeDocs ? "1" : "0"}` : null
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
        const result = await getAntigravityTeamworkBoard(sessionId, includeDocs)
        if (!mountedRef.current || seq !== seqRef.current) return
        setLoaded({ key: fetchKey, board: result })
        setErrorState((prev) => (prev?.key === fetchKey ? null : prev))
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return
        const message = toErrorMessage(err)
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
    [sessionId, fetchKey, includeDocs]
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
      getAntigravityTeamworkBoard(sessionId, includeDocs)
        .then((result) => {
          if (disposed || !mountedRef.current || seq !== seqRef.current) return
          setLoaded({ key: fetchKey, board: result })
          setErrorState((prev) => (prev?.key === fetchKey ? null : prev))
        })
        .catch((err: unknown) => {
          if (disposed || !mountedRef.current || seq !== seqRef.current) return
          const message = toErrorMessage(err)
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
  }, [active, sessionId, fetchKey, includeDocs])

  const prevLiveHintRef = useRef(liveHint)
  useEffect(() => {
    const flippedLive = !prevLiveHintRef.current && liveHint
    prevLiveHintRef.current = liveHint
    if (!flippedLive || !active || !sessionId || !fetchKey) return
    const seq = ++seqRef.current
    inFlightKeyRef.current = fetchKey
    getAntigravityTeamworkBoard(sessionId, includeDocs)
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
        const message = toErrorMessage(err)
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
  }, [liveHint, active, sessionId, fetchKey, includeDocs])

  const board =
    active && fetchKey && loaded?.key === fetchKey ? loaded.board : null
  const error =
    active && fetchKey && errorState?.key === fetchKey
      ? errorState.message
      : null
  const loading = Boolean(
    active && fetchKey && loaded?.key !== fetchKey && error == null
  )

  const matchedMember = memberConversationId
    ? (board?.runs
        .flatMap((run) => run.members)
        .find((member) => member.conversation_id === memberConversationId) ??
      null)
    : null

  const awaitingTrackedMember = Boolean(
    memberConversationId &&
    awaitUnmatchedMember &&
    error == null &&
    matchedMember == null &&
    (board == null || board.runs.some((run) => isActivePhase(run.phase)))
  )

  const hasActive = memberConversationId
    ? awaitingTrackedMember ||
      Boolean(matchedMember && isActiveStatus(matchedMember.status))
    : (board?.runs.some(
        (run) =>
          isActivePhase(run.phase) ||
          run.members.some((member) => isActiveStatus(member.status))
      ) ?? false)

  const shouldPoll = Boolean(active && fetchKey && (liveHint || hasActive))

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
