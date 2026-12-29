import { create } from "zustand"

import {
  usageLimitsAgyResetStatus,
  usageLimitsCodexResetStatus,
} from "@/lib/api"
import type { PublicResetStatus } from "@/lib/types"
import { registerBackendScopedStoreReset } from "./backend-scoped-store-reset"

const WATCH_TICK_MS = 60_000

interface PublicResetStoreState {
  status: PublicResetStatus | null
  lang: string | null
  loading: boolean
  fetch: (lang: string, manual?: boolean) => Promise<PublicResetStatus | null>
  /** Poll public reset status while visible until the returned stop runs. */
  watch: (lang: string) => () => void
}

function createPublicResetStore(
  readStatus: typeof usageLimitsCodexResetStatus
) {
  let inFlightKey: string | null = null
  let requestSeq = 0
  const activeWatchers = new Map<symbol, string>()
  let watchTicker: number | null = null
  let visibilityListening = false

  function currentWatchLang(): string | null {
    let latest: string | null = null
    for (const lang of activeWatchers.values()) {
      latest = lang
    }
    return latest
  }

  function refreshActiveIfVisible() {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return
    }
    const lang = currentWatchLang()
    if (!lang) return
    void useResetStore.getState().fetch(lang, false)
  }

  function startWatchListeners() {
    if (watchTicker === null && typeof window !== "undefined") {
      watchTicker = window.setInterval(refreshActiveIfVisible, WATCH_TICK_MS)
    }
    if (!visibilityListening && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", refreshActiveIfVisible)
      visibilityListening = true
    }
  }

  function stopWatchListeners() {
    if (watchTicker !== null) {
      window.clearInterval(watchTicker)
      watchTicker = null
    }
    if (visibilityListening && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", refreshActiveIfVisible)
      visibilityListening = false
    }
  }

  const useResetStore = create<PublicResetStoreState>((set, get) => ({
    status: null,
    lang: null,
    loading: false,
    fetch: async (lang, manual = false) => {
      const key = `${lang}:${manual ? "manual" : "auto"}`
      if (!manual && inFlightKey === key) {
        return get().status
      }
      const seq = ++requestSeq
      inFlightKey = key
      set({ loading: true })
      try {
        const next = await readStatus({ lang, manual })
        if (seq !== requestSeq) {
          return get().status
        }
        set({ status: next, lang, loading: false })
        return next
      } catch {
        if (seq === requestSeq) {
          set({ loading: false })
        }
        return get().status
      } finally {
        if (seq === requestSeq && inFlightKey === key) {
          inFlightKey = null
        }
      }
    },
    watch: (lang) => {
      const token = Symbol("public-reset-watcher")
      activeWatchers.set(token, lang)
      startWatchListeners()
      refreshActiveIfVisible()
      let stopped = false
      return () => {
        if (stopped) return
        stopped = true
        activeWatchers.delete(token)
        if (activeWatchers.size === 0) {
          stopWatchListeners()
        }
      }
    },
  }))

  registerBackendScopedStoreReset(() => {
    requestSeq += 1
    inFlightKey = null
    useResetStore.setState({ status: null, lang: null, loading: false })
  })

  return useResetStore
}

export const useCodexResetStore = createPublicResetStore((options) =>
  usageLimitsCodexResetStatus(options)
)
export const useAgyResetStore = createPublicResetStore((options) =>
  usageLimitsAgyResetStatus(options)
)
