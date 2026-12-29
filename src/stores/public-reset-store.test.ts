import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { PublicResetStatus } from "@/lib/types"
import { useAgyResetStore, useCodexResetStore } from "./public-reset-store"

const h = vi.hoisted(() => ({
  codexReset: vi.fn(),
  agyReset: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  usageLimitsCodexResetStatus: h.codexReset,
  usageLimitsAgyResetStatus: h.agyReset,
}))

const emptyStatus: PublicResetStatus = {
  state: {
    kind: "available",
    latest_global: null,
    latest_banked: null,
    next_scheduled: null,
  },
  fetched_at: "2026-12-26T00:00:00Z",
  next_read_at: "2026-12-26T00:01:00Z",
  retry_at: null,
}

describe("useCodexResetStore.watch", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    h.agyReset.mockResolvedValue(null)
    h.codexReset.mockResolvedValue(emptyStatus)
    useCodexResetStore.setState({ status: null, lang: null, loading: false })
    useAgyResetStore.setState({ status: null, lang: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("shares one interval and visibility listener across concurrent watchers until the last stops", async () => {
    const stopFirst = useCodexResetStore.getState().watch("en")
    await Promise.resolve()
    expect(h.codexReset).toHaveBeenCalledTimes(1)

    const stopSecond = useCodexResetStore.getState().watch("en")
    await Promise.resolve()
    expect(h.codexReset).toHaveBeenCalledTimes(2)

    // One shared 60s tick serves both watchers.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.codexReset).toHaveBeenCalledTimes(3)

    // Stopping the first watcher twice is idempotent; the second still polls.
    stopFirst()
    stopFirst()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.codexReset).toHaveBeenCalledTimes(4)

    // Stopping the last watcher tears down the timer and visibility listener.
    stopSecond()
    await vi.advanceTimersByTimeAsync(120_000)
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
    expect(h.codexReset).toHaveBeenCalledTimes(4)
  })
})
