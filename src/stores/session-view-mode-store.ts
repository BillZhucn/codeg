"use client"

import { create } from "zustand"

export type SessionViewMode = "focus" | "tabs"

export const SESSION_VIEW_MODE_STORAGE_KEY = "workspace:session-view-mode"
export const DEFAULT_SESSION_VIEW_MODE: SessionViewMode = "focus"

interface SessionViewModeState {
  mode: SessionViewMode
  hydratePreference: () => void
  setMode: (mode: SessionViewMode) => void
  toggleMode: () => void
}

function parseSessionViewMode(raw: string | null): SessionViewMode | null {
  if (raw === "focus" || raw === "tabs") return raw
  return null
}

export const useSessionViewModeStore = create<SessionViewModeState>()(
  (set, get) => ({
    mode: DEFAULT_SESSION_VIEW_MODE,
    hydratePreference: () => {
      if (typeof window === "undefined") return
      try {
        const stored = parseSessionViewMode(
          localStorage.getItem(SESSION_VIEW_MODE_STORAGE_KEY)
        )
        if (stored && stored !== get().mode) {
          set({ mode: stored })
        }
      } catch {
        // Storage is optional (private windows, SSR, quota failures).
      }
    },
    setMode: (mode) => {
      if (mode === get().mode) return
      set({ mode })
      if (typeof window === "undefined") return
      try {
        localStorage.setItem(SESSION_VIEW_MODE_STORAGE_KEY, mode)
      } catch {
        // The in-memory preference still works when storage is unavailable.
      }
    },
    toggleMode: () => {
      get().setMode(get().mode === "focus" ? "tabs" : "focus")
    },
  })
)

/**
 * `storage` listener: another window switched between focus session mode and
 * the multi-tab strip, so this window follows without overwriting storage.
 */
export function followStoredSessionViewModePreference(event: StorageEvent) {
  if (event.key !== null && event.key !== SESSION_VIEW_MODE_STORAGE_KEY) {
    return
  }
  let stored: string | null
  try {
    stored = localStorage.getItem(SESSION_VIEW_MODE_STORAGE_KEY)
  } catch {
    return
  }
  const resolved = parseSessionViewMode(stored) ?? DEFAULT_SESSION_VIEW_MODE
  useSessionViewModeStore.setState({ mode: resolved })
}

export function resetSessionViewModeStore() {
  useSessionViewModeStore.setState({ mode: DEFAULT_SESSION_VIEW_MODE })
}
