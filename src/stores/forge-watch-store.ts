import { create } from "zustand"

import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import type { ForgeWatchSummary } from "@/lib/types"

const EMPTY_ACTIVE_IDS: ReadonlySet<number> = new Set()

interface ForgeWatchState {
  /** Whether session forge watching is enabled in settings (default ON). */
  enabled: boolean
  /** Conversation IDs known to have at least one active (`watching`) forge watch. */
  activeConversationIds: ReadonlySet<number>
  setEnabled: (enabled: boolean) => void
  setConversationWatches: (
    conversationId: number,
    watches: readonly ForgeWatchSummary[] | undefined
  ) => void
  clearAll: () => void
}

export const useForgeWatchStore = create<ForgeWatchState>()((set, get) => ({
  enabled: true,
  activeConversationIds: EMPTY_ACTIVE_IDS,

  setEnabled: (enabled) => {
    if (get().enabled === enabled) return
    set({ enabled })
  },

  setConversationWatches: (conversationId, watches) => {
    if (conversationId <= 0) return
    const hasActive =
      Array.isArray(watches) && watches.some((w) => w.state === "watching")
    const current = get().activeConversationIds
    const wasActive = current.has(conversationId)
    if (hasActive === wasActive) return
    const next = new Set(current)
    if (hasActive) {
      next.add(conversationId)
    } else {
      next.delete(conversationId)
    }
    set({
      activeConversationIds: next.size === 0 ? EMPTY_ACTIVE_IDS : next,
    })
  },

  clearAll: () => {
    if (get().activeConversationIds.size === 0) return
    set({ activeConversationIds: EMPTY_ACTIVE_IDS })
  },
}))

export function hasActiveForgeWatch(
  conversationId: number | null | undefined
): boolean {
  if (conversationId == null || conversationId <= 0) return false
  const state = useForgeWatchStore.getState()
  return state.enabled && state.activeConversationIds.has(conversationId)
}

export function resetForgeWatchStore(): void {
  useForgeWatchStore.setState({
    enabled: true,
    activeConversationIds: EMPTY_ACTIVE_IDS,
  })
}

registerBackendScopedStoreReset(() => {
  resetForgeWatchStore()
})
