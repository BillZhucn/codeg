import { create } from "zustand"

import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import type { DbConversationSummary } from "@/lib/types"

export interface LiveChildConversationEntry {
  status: string
  seq: number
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

function isStandaloneSummary(summary: DbConversationSummary): boolean {
  return summary.kind !== "delegate" && summary.parent_id == null
}

interface DelegatedConversationStatusState {
  byId: Map<number, LiveChildConversationEntry>
  standaloneIds: Set<number>
  observeSummary: (summary: DbConversationSummary) => void
  observeSummaries: (rows: readonly DbConversationSummary[]) => void
  observeStandalone: (id: number, summary?: DbConversationSummary) => void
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
    standaloneIds: new Set(),

    observeSummary: (summary) => {
      set((state) => {
        const standalone = isStandaloneSummary(summary)
        let nextStandalone: Set<number> | null = null
        if (standalone && !state.standaloneIds.has(summary.id)) {
          nextStandalone = new Set(state.standaloneIds)
          nextStandalone.add(summary.id)
        } else if (!standalone && state.standaloneIds.has(summary.id)) {
          nextStandalone = new Set(state.standaloneIds)
          nextStandalone.delete(summary.id)
        }
        const prev = state.byId.get(summary.id)
        if (standalone && !prev) {
          return nextStandalone ? { standaloneIds: nextStandalone } : state
        }
        if (prev && sameSummarySnapshot(prev.summary, summary)) {
          return nextStandalone ? { standaloneIds: nextStandalone } : state
        }
        const seq =
          prev && prev.status === summary.status
            ? prev.seq
            : nextDelegationStatusSeq()
        const next = new Map(state.byId)
        next.set(summary.id, { status: summary.status, seq, summary })
        return nextStandalone
          ? { byId: next, standaloneIds: nextStandalone }
          : { byId: next }
      })
    },

    observeSummaries: (rows) => {
      if (rows.length === 0) return
      set((state) => {
        let next: Map<number, LiveChildConversationEntry> | null = null
        let nextStandalone: Set<number> | null = null
        for (const summary of rows) {
          const standalone = isStandaloneSummary(summary)
          const standaloneSet = nextStandalone ?? state.standaloneIds
          if (standalone && !standaloneSet.has(summary.id)) {
            nextStandalone = nextStandalone ?? new Set(state.standaloneIds)
            nextStandalone.add(summary.id)
          } else if (!standalone && standaloneSet.has(summary.id)) {
            nextStandalone = nextStandalone ?? new Set(state.standaloneIds)
            nextStandalone.delete(summary.id)
          }
          const prev = (next ?? state.byId).get(summary.id)
          if (standalone && !prev) {
            continue
          }
          if (prev && sameSummarySnapshot(prev.summary, summary)) {
            continue
          }
          const seq =
            prev && prev.status === summary.status
              ? prev.seq
              : nextDelegationStatusSeq()
          next = next ?? new Map(state.byId)
          next.set(summary.id, { status: summary.status, seq, summary })
        }
        if (!next && !nextStandalone) return state
        return {
          ...(next ? { byId: next } : {}),
          ...(nextStandalone ? { standaloneIds: nextStandalone } : {}),
        }
      })
    },

    observeStandalone: (id, summary) => {
      set((state) => {
        let nextStandalone: Set<number> | null = null
        if (!state.standaloneIds.has(id)) {
          nextStandalone = new Set(state.standaloneIds)
          nextStandalone.add(id)
        }
        const prev = state.byId.get(id)
        if (!prev || !summary || sameSummarySnapshot(prev.summary, summary)) {
          return nextStandalone ? { standaloneIds: nextStandalone } : state
        }
        const seq =
          prev.status === summary.status ? prev.seq : nextDelegationStatusSeq()
        const next = new Map(state.byId)
        next.set(id, { status: summary.status, seq, summary })
        return nextStandalone
          ? { byId: next, standaloneIds: nextStandalone }
          : { byId: next }
      })
    },

    observeStatus: (id, status) => {
      set((state) => {
        if (state.standaloneIds.has(id)) return state
        const prev = state.byId.get(id)
        if (prev && prev.status === status) return state
        const seq = nextDelegationStatusSeq()
        const next = new Map(state.byId)
        next.set(id, {
          status,
          seq,
          summary: prev?.summary ? { ...prev.summary, status } : undefined,
        })
        return { byId: next }
      })
    },

    observeDeleted: (id) => {
      set((state) => {
        const hadEntry = state.byId.has(id)
        const hadStandalone = state.standaloneIds.has(id)
        if (!hadEntry && !hadStandalone) return state
        const patch: Partial<DelegatedConversationStatusState> = {}
        if (hadEntry) {
          const next = new Map(state.byId)
          next.delete(id)
          patch.byId = next
        }
        if (hadStandalone) {
          const nextStandalone = new Set(state.standaloneIds)
          nextStandalone.delete(id)
          patch.standaloneIds = nextStandalone
        }
        return patch
      })
    },

    reset: () => {
      set((state) =>
        state.byId.size === 0 && state.standaloneIds.size === 0
          ? state
          : { byId: new Map(), standaloneIds: new Set() }
      )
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
