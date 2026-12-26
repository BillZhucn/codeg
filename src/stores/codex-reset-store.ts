import { create } from "zustand"

import { usageLimitsCodexResetStatus } from "@/lib/api"
import type { CodexResetStatus } from "@/lib/types"
import { registerBackendScopedStoreReset } from "./backend-scoped-store-reset"

const WATCH_TICK_MS = 60_000

interface CodexResetStoreState {
  status: CodexResetStatus | null
  lang: string | null
  loading: boolean
  fetch: (lang: string, manual?: boolean) => Promise<CodexResetStatus | null>
  /** Poll public reset status while visible until the returned stop runs. */
  watch: (lang: string) => () => void
}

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
  void useCodexResetStore.getState().fetch(lang, false)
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

export const useCodexResetStore = create<CodexResetStoreState>((set, get) => ({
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
      const next = await usageLimitsCodexResetStatus({ lang, manual })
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
    const token = Symbol("codex-reset-watcher")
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
  useCodexResetStore.setState({ status: null, lang: null, loading: false })
})
