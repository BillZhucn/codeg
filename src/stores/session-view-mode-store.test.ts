import { beforeEach, describe, expect, it } from "vitest"

import {
  DEFAULT_SESSION_VIEW_MODE,
  followStoredSessionViewModePreference,
  resetSessionViewModeStore,
  SESSION_VIEW_MODE_STORAGE_KEY,
  useSessionViewModeStore,
} from "./session-view-mode-store"

describe("useSessionViewModeStore", () => {
  beforeEach(() => {
    localStorage.clear()
    resetSessionViewModeStore()
  })

  it("defaults to Codex-style focus view mode", () => {
    expect(useSessionViewModeStore.getState().mode).toBe(
      DEFAULT_SESSION_VIEW_MODE
    )
    expect(useSessionViewModeStore.getState().mode).toBe("focus")
  })

  it("switches modes and persists the preference to localStorage", () => {
    useSessionViewModeStore.getState().setMode("tabs")
    expect(useSessionViewModeStore.getState().mode).toBe("tabs")
    expect(localStorage.getItem(SESSION_VIEW_MODE_STORAGE_KEY)).toBe("tabs")

    useSessionViewModeStore.getState().toggleMode()
    expect(useSessionViewModeStore.getState().mode).toBe("focus")
    expect(localStorage.getItem(SESSION_VIEW_MODE_STORAGE_KEY)).toBe("focus")
  })

  it("hydrates from localStorage without clobbering unset values", () => {
    useSessionViewModeStore.getState().hydratePreference()
    expect(useSessionViewModeStore.getState().mode).toBe("focus")
    expect(localStorage.getItem(SESSION_VIEW_MODE_STORAGE_KEY)).toBeNull()

    localStorage.setItem(SESSION_VIEW_MODE_STORAGE_KEY, "invalid")
    useSessionViewModeStore.getState().hydratePreference()
    expect(useSessionViewModeStore.getState().mode).toBe("focus")

    localStorage.setItem(SESSION_VIEW_MODE_STORAGE_KEY, "tabs")
    useSessionViewModeStore.getState().hydratePreference()
    expect(useSessionViewModeStore.getState().mode).toBe("tabs")
  })

  it("follows cross-window storage events and ignores unrelated keys", () => {
    localStorage.setItem(SESSION_VIEW_MODE_STORAGE_KEY, "tabs")
    followStoredSessionViewModePreference(
      new StorageEvent("storage", {
        key: SESSION_VIEW_MODE_STORAGE_KEY,
        newValue: "tabs",
      })
    )
    expect(useSessionViewModeStore.getState().mode).toBe("tabs")

    // Unrelated key leaves current mode intact.
    localStorage.setItem(SESSION_VIEW_MODE_STORAGE_KEY, "focus")
    followStoredSessionViewModePreference(
      new StorageEvent("storage", { key: "other:key", newValue: "x" })
    )
    expect(useSessionViewModeStore.getState().mode).toBe("tabs")

    // Cleared storage resets back to default ("focus").
    localStorage.clear()
    followStoredSessionViewModePreference(
      new StorageEvent("storage", { key: null })
    )
    expect(useSessionViewModeStore.getState().mode).toBe("focus")
  })
})
