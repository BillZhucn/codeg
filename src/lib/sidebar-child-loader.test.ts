import { describe, expect, it } from "vitest"
import {
  CHILD_LOAD_RETRY_BASE_MS,
  MAX_AUTO_CHILD_LOAD_RETRIES,
  MAX_CONCURRENT_CHILD_LOADS,
  createSidebarChildLoadScheduler,
} from "./sidebar-child-loader"

describe("SidebarChildLoadScheduler", () => {
  it("caps cross-parent concurrency and drains the queue in order", () => {
    const scheduler = createSidebarChildLoadScheduler()
    const eligible = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

    expect(scheduler.syncEligible(eligible)).toEqual([1, 2, 3, 4])
    expect(scheduler.isInFlight(1)).toBe(true)
    expect(scheduler.isInFlight(5)).toBe(false)

    // Calling again while saturated starts nothing new.
    expect(scheduler.syncEligible(eligible)).toEqual([])

    scheduler.markSucceeded(1)
    scheduler.markSucceeded(2)
    expect(scheduler.dequeueNextBatch()).toEqual([5, 6])

    for (const id of [3, 4, 5, 6]) {
      scheduler.markSucceeded(id)
    }
    expect(scheduler.dequeueNextBatch()).toEqual([7, 8, 9, 10])

    for (const id of [7, 8, 9, 10]) {
      scheduler.markSucceeded(id)
    }
    expect(scheduler.dequeueNextBatch()).toEqual([])
    expect(MAX_CONCURRENT_CHILD_LOADS).toBe(4)
  })

  it("prunes stale queued parents when eligible rows narrow", () => {
    const scheduler = createSidebarChildLoadScheduler({ maxConcurrent: 2 })
    expect(scheduler.syncEligible([1, 2, 3, 4, 5])).toEqual([1, 2])

    // Collapsing a folder drops 3 and 4 before they ever hit the network.
    expect(scheduler.syncEligible([1, 2, 5])).toEqual([])

    scheduler.markSucceeded(1)
    scheduler.markSucceeded(2)
    expect(scheduler.dequeueNextBatch()).toEqual([5])
  })

  it("stops infinite retry loops after bounded exponential backoff", () => {
    let now = 10_000
    const scheduler = createSidebarChildLoadScheduler({
      maxConcurrent: 2,
      maxAutoRetries: MAX_AUTO_CHILD_LOAD_RETRIES,
      retryBaseMs: CHILD_LOAD_RETRY_BASE_MS,
      now: () => now,
    })

    expect(scheduler.syncEligible([42])).toEqual([42])
    const first = scheduler.markFailed(42)
    expect(first.attempts).toBe(1)
    expect(first.nextRetryAt).toBe(10_000 + CHILD_LOAD_RETRY_BASE_MS)
    expect(scheduler.isAutoRetryExhausted(42)).toBe(false)
    expect(scheduler.syncEligible([42])).toEqual([])
    expect(scheduler.getNextRetryDelayMs(new Set([42]))).toBe(
      CHILD_LOAD_RETRY_BASE_MS
    )

    now += CHILD_LOAD_RETRY_BASE_MS
    expect(scheduler.syncEligible([42])).toEqual([42])
    const second = scheduler.markFailed(42)
    expect(second.attempts).toBe(2)
    expect(second.nextRetryAt).toBe(now + CHILD_LOAD_RETRY_BASE_MS * 2)
    expect(scheduler.isAutoRetryExhausted(42)).toBe(false)
    expect(scheduler.syncEligible([42])).toEqual([])

    now += CHILD_LOAD_RETRY_BASE_MS * 2
    expect(scheduler.syncEligible([42])).toEqual([42])
    const third = scheduler.markFailed(42)
    expect(third.attempts).toBe(3)
    expect(third.nextRetryAt).toBe(Number.POSITIVE_INFINITY)
    expect(scheduler.isAutoRetryExhausted(42)).toBe(true)
    expect(scheduler.getNextRetryDelayMs(new Set([42]))).toBeNull()

    // Even far in the future, auto-load stays halted until manual or reconnect.
    now += 600_000
    expect(scheduler.syncEligible([42])).toEqual([])
  })

  it("suppresses auto-loads while offline and resumes after reconnect reset", () => {
    const scheduler = createSidebarChildLoadScheduler({ maxConcurrent: 2 })
    expect(scheduler.isAutoRetryExhausted(1)).toBe(false)
    expect(scheduler.syncEligible([1, 2], { canAutoLoad: false })).toEqual([])

    expect(scheduler.syncEligible([1])).toEqual([1])
    const failure = scheduler.markFailed(1, { offline: true })
    expect(failure.nextRetryAt).toBe(Number.POSITIVE_INFINITY)
    expect(scheduler.isAutoRetryExhausted(1)).toBe(true)
    expect(scheduler.syncEligible([1])).toEqual([])

    scheduler.resetOnReconnect()
    expect(scheduler.isAutoRetryExhausted(1)).toBe(false)
    expect(scheduler.syncEligible([1])).toEqual([1])
  })

  it("lets manual requests clear failures and jump to the front of the queue", () => {
    const scheduler = createSidebarChildLoadScheduler({ maxConcurrent: 1 })
    expect(scheduler.syncEligible([1, 2, 3])).toEqual([1])

    // Mark 4 as exhausted, then manually request it.
    scheduler.markFailed(4, { offline: true })
    expect(scheduler.isAutoRetryExhausted(4)).toBe(true)
    expect(scheduler.requestManual(4)).toEqual([])
    expect(scheduler.isAutoRetryExhausted(4)).toBe(false)

    // Completing 1 starts 4 before queued 2 and 3.
    scheduler.markSucceeded(1)
    expect(scheduler.dequeueNextBatch()).toEqual([4])
    scheduler.markFailed(4, { offline: true })
    expect(scheduler.isAutoRetryExhausted(4)).toBe(true)
    scheduler.markSucceeded(4)
    expect(scheduler.isAutoRetryExhausted(4)).toBe(false)
  })

  it("excludes queued retries from retry-timer scheduling when all slots are saturated", () => {
    let now = 10_000
    const scheduler = createSidebarChildLoadScheduler({
      maxConcurrent: 1,
      retryBaseMs: CHILD_LOAD_RETRY_BASE_MS,
      now: () => now,
    })

    expect(scheduler.syncEligible([1])).toEqual([1])
    scheduler.markFailed(1)

    expect(scheduler.syncEligible([2, 1])).toEqual([2])
    now += CHILD_LOAD_RETRY_BASE_MS
    expect(scheduler.syncEligible([2, 1])).toEqual([])

    expect(scheduler.getNextRetryDelayMs(new Set([2, 1]))).toBeNull()

    scheduler.markSucceeded(2)
    expect(scheduler.dequeueNextBatch()).toEqual([1])
  })

  it("pauses automatic queue draining while offline while still allowing manual requests", () => {
    const scheduler = createSidebarChildLoadScheduler({ maxConcurrent: 2 })
    expect(scheduler.syncEligible([1, 2, 3, 4])).toEqual([1, 2])

    scheduler.markSucceeded(1)
    expect(scheduler.dequeueNextBatch({ canAutoLoad: false })).toEqual([])

    expect(scheduler.requestManual(5)).toEqual([5])

    scheduler.markSucceeded(2)
    scheduler.markSucceeded(5)
    expect(scheduler.dequeueNextBatch({ canAutoLoad: true })).toEqual([3, 4])
  })
})
