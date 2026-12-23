export const MAX_CONCURRENT_CHILD_LOADS = 4
export const MAX_AUTO_CHILD_LOAD_RETRIES = 2
export const CHILD_LOAD_RETRY_BASE_MS = 1_500

export interface ChildLoadFailureRecord {
  attempts: number
  nextRetryAt: number
}

export interface SidebarChildLoadSchedulerOptions {
  maxConcurrent?: number
  maxAutoRetries?: number
  retryBaseMs?: number
  now?: () => number
}

export class SidebarChildLoadScheduler {
  private readonly maxConcurrent: number
  private readonly maxAutoRetries: number
  private readonly retryBaseMs: number
  private readonly now: () => number
  private readonly inFlight = new Set<number>()
  private readonly queue: number[] = []
  private readonly queuedSet = new Set<number>()
  private readonly manualQueued = new Set<number>()
  private readonly failures = new Map<number, ChildLoadFailureRecord>()

  constructor(options: SidebarChildLoadSchedulerOptions = {}) {
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ?? MAX_CONCURRENT_CHILD_LOADS
    )
    this.maxAutoRetries = Math.max(
      0,
      options.maxAutoRetries ?? MAX_AUTO_CHILD_LOAD_RETRIES
    )
    this.retryBaseMs = Math.max(
      0,
      options.retryBaseMs ?? CHILD_LOAD_RETRY_BASE_MS
    )
    this.now = options.now ?? Date.now
  }

  isInFlight(id: number): boolean {
    return this.inFlight.has(id)
  }

  isAutoRetryExhausted(id: number): boolean {
    const record = this.failures.get(id)
    return record !== undefined && !Number.isFinite(record.nextRetryAt)
  }

  isBlockedByFailure(id: number, currentTime = this.now()): boolean {
    const record = this.failures.get(id)
    if (!record) return false
    return currentTime < record.nextRetryAt
  }

  getNextRetryDelayMs(
    eligibleIds: ReadonlySet<number>,
    currentTime = this.now()
  ): number | null {
    let earliest: number | null = null
    for (const id of eligibleIds) {
      if (this.inFlight.has(id) || this.queuedSet.has(id)) continue
      const record = this.failures.get(id)
      if (!record || !Number.isFinite(record.nextRetryAt)) continue
      const delay = Math.max(0, record.nextRetryAt - currentTime)
      if (earliest === null || delay < earliest) {
        earliest = delay
      }
    }
    return earliest
  }

  syncEligible(
    eligibleIds: readonly number[],
    opts?: { canAutoLoad?: boolean }
  ): number[] {
    const eligibleSet = new Set(eligibleIds)
    // Prune stale queued ids (e.g. collapsed folder or switched list mode).
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const id = this.queue[i]
      if (!eligibleSet.has(id)) {
        this.queue.splice(i, 1)
        this.queuedSet.delete(id)
        this.manualQueued.delete(id)
      }
    }
    if (opts?.canAutoLoad === false) {
      return []
    }
    const currentTime = this.now()
    for (const id of eligibleIds) {
      if (this.inFlight.has(id) || this.queuedSet.has(id)) continue
      if (this.isBlockedByFailure(id, currentTime)) continue
      this.queue.push(id)
      this.queuedSet.add(id)
    }
    return this.dequeueNextBatch()
  }

  requestManual(id: number): number[] {
    this.failures.delete(id)
    if (this.inFlight.has(id)) {
      return []
    }
    if (this.queuedSet.has(id)) {
      const idx = this.queue.indexOf(id)
      if (idx > 0) {
        this.queue.splice(idx, 1)
        this.queue.unshift(id)
      }
    } else {
      this.queue.unshift(id)
      this.queuedSet.add(id)
    }
    this.manualQueued.add(id)
    return this.dequeueNextBatch({ canAutoLoad: false })
  }

  markSucceeded(id: number): void {
    this.inFlight.delete(id)
    this.failures.delete(id)
  }

  markFailed(id: number, opts?: { offline?: boolean }): ChildLoadFailureRecord {
    this.inFlight.delete(id)
    const prev = this.failures.get(id)
    const attempts = (prev?.attempts ?? 0) + 1
    let nextRetryAt: number
    if (opts?.offline) {
      nextRetryAt = Number.POSITIVE_INFINITY
    } else if (attempts <= this.maxAutoRetries) {
      nextRetryAt = this.now() + this.retryBaseMs * 2 ** (attempts - 1)
    } else {
      nextRetryAt = Number.POSITIVE_INFINITY
    }
    const record: ChildLoadFailureRecord = { attempts, nextRetryAt }
    this.failures.set(id, record)
    return record
  }

  dequeueNextBatch(opts?: { canAutoLoad?: boolean }): number[] {
    const allowAuto = opts?.canAutoLoad !== false
    if (!allowAuto && this.manualQueued.size === 0) {
      return []
    }
    const started: number[] = []
    for (
      let i = 0;
      i < this.queue.length && this.inFlight.size < this.maxConcurrent;
    ) {
      const id = this.queue[i]
      if (!allowAuto && !this.manualQueued.has(id)) {
        i += 1
        continue
      }
      this.queue.splice(i, 1)
      this.queuedSet.delete(id)
      this.manualQueued.delete(id)
      if (this.inFlight.has(id)) continue
      this.inFlight.add(id)
      started.push(id)
    }
    return started
  }

  resetOnReconnect(): void {
    this.failures.clear()
    this.queue.length = 0
    this.queuedSet.clear()
    this.manualQueued.clear()
  }

  clear(): void {
    this.queue.length = 0
    this.queuedSet.clear()
    this.manualQueued.clear()
    this.failures.clear()
    this.inFlight.clear()
  }
}

export function createSidebarChildLoadScheduler(
  options?: SidebarChildLoadSchedulerOptions
): SidebarChildLoadScheduler {
  return new SidebarChildLoadScheduler(options)
}
