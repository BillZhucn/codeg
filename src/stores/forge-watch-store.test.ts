import { beforeEach, describe, expect, it } from "vitest"

import type { ForgeWatchSummary } from "@/lib/types"
import { resetBackendScopedStores } from "@/stores/backend-scoped-store-reset"
import {
  hasActiveForgeWatch,
  resetForgeWatchStore,
  useForgeWatchStore,
} from "@/stores/forge-watch-store"

function makeWatch(
  overrides: Partial<ForgeWatchSummary> = {}
): ForgeWatchSummary {
  return {
    watch_id: "fw_1",
    conversation_id: 42,
    kind: "pull_request",
    provider: "github",
    server_host: "github.com",
    owner_repo: "BillZhucn/codeg",
    number_or_run_id: 80,
    url: "https://github.com/BillZhucn/codeg/pull/80",
    title: "PR",
    state: "watching",
    include_bot_comments: true,
    created_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T00:00:00Z",
    ...overrides,
  }
}

describe("forge-watch-store", () => {
  beforeEach(() => {
    resetForgeWatchStore()
  })

  it("tracks active watching conversations and ignores ended watches", () => {
    expect(hasActiveForgeWatch(null)).toBe(false)
    expect(hasActiveForgeWatch(42)).toBe(false)

    const store = useForgeWatchStore.getState()
    store.setConversationWatches(42, [makeWatch({ state: "ended" })])
    expect(hasActiveForgeWatch(42)).toBe(false)

    store.setConversationWatches(42, [makeWatch({ state: "watching" })])
    expect(hasActiveForgeWatch(42)).toBe(true)

    store.setConversationWatches(42, [])
    expect(hasActiveForgeWatch(42)).toBe(false)
  })

  it("clears all entries on clearAll and backend-scoped store reset", () => {
    const store = useForgeWatchStore.getState()
    store.setEnabled(false)
    store.setConversationWatches(10, [makeWatch({ conversation_id: 10 })])
    store.setConversationWatches(20, [makeWatch({ conversation_id: 20 })])
    expect(hasActiveForgeWatch(10)).toBe(false)
    expect(hasActiveForgeWatch(20)).toBe(false)

    store.setEnabled(true)
    expect(hasActiveForgeWatch(10)).toBe(true)
    expect(hasActiveForgeWatch(20)).toBe(true)

    resetBackendScopedStores()
    expect(useForgeWatchStore.getState().enabled).toBe(true)
    expect(hasActiveForgeWatch(10)).toBe(false)
    expect(hasActiveForgeWatch(20)).toBe(false)
  })

  it("gates hasActiveForgeWatch on the enabled setting even when watches are populated later", () => {
    const store = useForgeWatchStore.getState()
    store.setEnabled(false)
    store.setConversationWatches(42, [makeWatch({ conversation_id: 42 })])
    expect(hasActiveForgeWatch(42)).toBe(false)

    store.setEnabled(true)
    expect(hasActiveForgeWatch(42)).toBe(true)

    store.setEnabled(false)
    expect(hasActiveForgeWatch(42)).toBe(false)
  })
})
