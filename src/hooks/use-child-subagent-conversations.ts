"use client"

import { useEffect, useState } from "react"
import { listChildConversations } from "@/lib/api"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  CONVERSATION_CHANGED_EVENT,
  type ConversationChange,
  type DbConversationSummary,
} from "@/lib/types"

function isSubAgentChild(row: DbConversationSummary): boolean {
  return row.kind !== "ask" && row.kind !== "check"
}

function byCreatedAtDesc(
  a: DbConversationSummary,
  b: DbConversationSummary
): number {
  if (a.created_at > b.created_at) return -1
  if (a.created_at < b.created_at) return 1
  return b.id - a.id
}

export function applyChildSubAgentChange(
  rows: readonly DbConversationSummary[],
  parentId: number,
  change: ConversationChange
): readonly DbConversationSummary[] {
  if (change.kind === "upsert") {
    const { summary } = change
    const index = rows.findIndex((row) => row.id === summary.id)
    if (summary.parent_id === parentId && isSubAgentChild(summary)) {
      const next = rows.slice()
      if (index < 0) next.push(summary)
      else next[index] = summary
      return next.sort(byCreatedAtDesc)
    }
    if (index < 0) return rows
    return rows.filter((row) => row.id !== summary.id)
  }
  const index = rows.findIndex((row) => row.id === change.id)
  if (index < 0) return rows
  if (change.kind === "deleted") {
    return rows.filter((row) => row.id !== change.id)
  }
  if (rows[index].status === change.status) return rows
  const next = rows.slice()
  next[index] = { ...rows[index], status: change.status }
  return next
}

interface LoadedChildren {
  parentId: number
  rows: readonly DbConversationSummary[]
}

/**
 * Direct child conversations of `parentId` that are sub-agent sessions
 * (excluding `ask` and `check` conversations, which have their own sections in
 * Session Details), kept live via `conversation://changed`.
 */
export function useChildSubAgentConversations(
  parentId: number | null
): readonly DbConversationSummary[] | null {
  const [loaded, setLoaded] = useState<LoadedChildren | null>(null)

  useEffect(() => {
    if (parentId == null) return
    let disposed = false
    let early: ConversationChange[] | null = []

    const load = () => {
      early = early ?? []
      listChildConversations(parentId)
        .then((fetched) => {
          if (disposed) return
          let rows: readonly DbConversationSummary[] =
            fetched.filter(isSubAgentChild)
          for (const change of early ?? []) {
            rows = applyChildSubAgentChange(rows, parentId, change)
          }
          early = null
          setLoaded({ parentId, rows })
        })
        .catch((error: unknown) => {
          if (disposed) return
          console.error("[child-subagent-conversations] list failed:", error)
          early = null
          setLoaded((prev) =>
            prev?.parentId === parentId ? prev : { parentId, rows: [] }
          )
        })
    }

    let unlisten: (() => void) | undefined
    void (async () => {
      const dispose = await subscribe<ConversationChange>(
        CONVERSATION_CHANGED_EVENT,
        (change) => {
          if (early) {
            early.push(change)
            return
          }
          setLoaded((prev) => {
            if (prev?.parentId !== parentId) return prev
            const rows = applyChildSubAgentChange(prev.rows, parentId, change)
            return rows === prev.rows ? prev : { parentId, rows }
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
      unlisten?.()
      offReconnect?.()
    }
  }, [parentId])

  if (parentId == null || loaded?.parentId !== parentId) return null
  return loaded.rows
}
