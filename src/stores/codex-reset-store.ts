import { create } from "zustand"

import { usageLimitsCodexResetStatus } from "@/lib/api"
import type { CodexResetStatus } from "@/lib/types"
import { registerBackendScopedStoreReset } from "./backend-scoped-store-reset"

interface CodexResetStoreState {
  status: CodexResetStatus | null
  lang: string | null
  loading: boolean
  fetch: (lang: string, manual?: boolean) => Promise<CodexResetStatus | null>
}

let inFlightKey: string | null = null
let requestSeq = 0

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
}))

registerBackendScopedStoreReset(() => {
  requestSeq += 1
  inFlightKey = null
  useCodexResetStore.setState({ status: null, lang: null, loading: false })
})
