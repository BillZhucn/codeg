import { create } from "zustand"

import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import type { DbConversationSummary } from "@/lib/types"

export interface LiveChildConversationEntry {
  status: string
  seq: number
  sawRunning?: boolean
  summary?: DbConversationSummary
}

let statusSeq = 0

/** Monotonic sequence shared between live child DB updates and delegation
 *  completion events so a pre-existing `in_progress` row cannot briefly mask
 *  a fresh cancel outcome. */
export function nextDelegationStatusSeq(): number {
  statusSeq += 1
  return statusSeq
}

interface DelegatedConversationStatusState {
  byId: Map<number, LiveChildConversationEntry>
  observeSummary: (summary: DbConversationSummary) => void
  observeSummaries: (rows: readonly DbConversationSummary[]) => void
  observeStatus: (id: number, status: string) => void
  observeDeleted: (id: number) => void
  reset: () => void
}

function sameSummarySnapshot(
  a: DbConversationSummary | undefined,
  b: DbConversationSummary
): boolean {
  if (a === b) return true
  if (!a) return false
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.title === b.title &&
    a.kind === b.kind &&
    a.parent_id === b.parent_id &&
    a.folder_id === b.folder_id &&
    a.updated_at === b.updated_at &&
    a.agent_type === b.agent_type
  )
}

export const useDelegatedConversationStatusStore =
  create<DelegatedConversationStatusState>((set) => ({
    byId: new Map(),

    observeSummary: (summary) => {
      set((state) => {
        const prev = state.byId.get(summary.id)
        if (prev && sameSummarySnapshot(prev.summary, summary)) {
          return state
        }
        const seq =
          prev && prev.status === summary.status
            ? prev.seq
            : nextDelegationStatusSeq()
        const sawRunning =
          prev?.sawRunning === true || summary.status === "in_progress"
        const next = new Map(state.byId)
        next.set(summary.id, {
          status: summary.status,
          seq,
          sawRunning,
          summary,
        })
        return { byId: next }
      })
    },

    observeSummaries: (rows) => {
      if (rows.length === 0) return
      set((state) => {
        let next: Map<number, LiveChildConversationEntry> | null = null
        for (const summary of rows) {
          const prev = (next ?? state.byId).get(summary.id)
          if (prev && sameSummarySnapshot(prev.summary, summary)) {
            continue
          }
          const seq =
            prev && prev.status === summary.status
              ? prev.seq
              : nextDelegationStatusSeq()
          const sawRunning =
            prev?.sawRunning === true || summary.status === "in_progress"
          next = next ?? new Map(state.byId)
          next.set(summary.id, {
            status: summary.status,
            seq,
            sawRunning,
            summary,
          })
        }
        return next ? { byId: next } : state
      })
    },

    observeStatus: (id, status) => {
      set((state) => {
        const prev = state.byId.get(id)
        if (prev && prev.status === status) return state
        const seq = nextDelegationStatusSeq()
        const sawRunning = prev?.sawRunning === true || status === "in_progress"
        const next = new Map(state.byId)
        next.set(id, {
          status,
          seq,
          sawRunning,
          summary: prev?.summary ? { ...prev.summary, status } : undefined,
        })
        return { byId: next }
      })
    },

    observeDeleted: (id) => {
      set((state) => {
        if (!state.byId.has(id)) return state
        const next = new Map(state.byId)
        next.delete(id)
        return { byId: next }
      })
    },

    reset: () => {
      set((state) => (state.byId.size === 0 ? state : { byId: new Map() }))
    },
  }))

export function useChildConversationLiveStatus(
  conversationId: number | null
): LiveChildConversationEntry | null {
  return useDelegatedConversationStatusStore((state) =>
    conversationId != null ? (state.byId.get(conversationId) ?? null) : null
  )
}

export function getCachedChildConversationSummary(
  conversationId: number
): DbConversationSummary | null {
  return (
    useDelegatedConversationStatusStore.getState().byId.get(conversationId)
      ?.summary ?? null
  )
}

export function resetDelegatedConversationStatusStore(): void {
  useDelegatedConversationStatusStore.getState().reset()
}

registerBackendScopedStoreReset(resetDelegatedConversationStatusStore)
