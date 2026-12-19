import { beforeEach, describe, expect, it } from "vitest"

import {
  DEFAULT_FILES_FOLLOW_SESSION,
  followStoredSessionFileTabsPreference,
  resetSessionFileTabsStore,
  sessionScopeForTab,
  useSessionFileTabsStore,
} from "./session-file-tabs-store"

beforeEach(() => {
  localStorage.clear()
  resetSessionFileTabsStore()
})

describe("sessionScopeForTab", () => {
  it("maps persisted conversations and drafts to distinct scopes", () => {
    expect(sessionScopeForTab(null)).toBeNull()
    expect(sessionScopeForTab({ id: "tab-1", conversationId: 42 })).toBe(
      "conv:42"
    )
    expect(sessionScopeForTab({ id: "draft-1", conversationId: null })).toBe(
      "draft:draft-1"
    )
  })
})

describe("useSessionFileTabsStore", () => {
  it("defaults to enabled and persists preference changes across windows", () => {
    expect(DEFAULT_FILES_FOLLOW_SESSION).toBe(true)
    expect(useSessionFileTabsStore.getState().enabled).toBe(true)

    useSessionFileTabsStore.getState().setEnabled(false)
    expect(localStorage.getItem("workspace:files-follow-session:local")).toBe(
      "false"
    )

    resetSessionFileTabsStore()
    useSessionFileTabsStore.getState().hydratePreference()
    expect(useSessionFileTabsStore.getState().enabled).toBe(false)

    localStorage.setItem("workspace:files-follow-session:local", "true")
    followStoredSessionFileTabsPreference(
      new StorageEvent("storage", {
        key: "workspace:files-follow-session:local",
      })
    )
    expect(useSessionFileTabsStore.getState().enabled).toBe(true)
  })

  it("manages per-session file refs, selection, reordering, and shared removal", () => {
    const store = useSessionFileTabsStore.getState()
    store.addFile("file:/a.ts", "conv:1")
    store.addFile("file:/b.ts", "conv:1")
    store.addFile("file:/c.ts", "conv:1", false)
    store.addFile("file:/b.ts", "conv:2")

    expect(useSessionFileTabsStore.getState().fileRefs["conv:1"]).toEqual([
      "file:/a.ts",
      "file:/b.ts",
      "file:/c.ts",
    ])
    expect(useSessionFileTabsStore.getState().fileSelection["conv:1"]).toBe(
      "file:/b.ts"
    )

    store.reorderFiles(["file:/c.ts", "file:/a.ts"], "conv:1")
    expect(useSessionFileTabsStore.getState().fileRefs["conv:1"]).toEqual([
      "file:/c.ts",
      "file:/a.ts",
      "file:/b.ts",
    ])

    expect(store.isReferencedElsewhere("file:/b.ts", "conv:1")).toBe(true)
    expect(store.isReferencedElsewhere("file:/a.ts", "conv:1")).toBe(false)

    // Removing shared file from conv:1 leaves conv:2 intact and selects neighbor.
    expect(store.removeFile("file:/b.ts", "conv:1")).toBe(true)
    expect(useSessionFileTabsStore.getState().fileSelection["conv:1"]).toBe(
      "file:/a.ts"
    )
    expect(useSessionFileTabsStore.getState().fileRefs["conv:2"]).toEqual([
      "file:/b.ts",
    ])

    // Removing unshared file returns false and drops empty scope entry.
    expect(store.removeFile("file:/b.ts", "conv:2")).toBe(false)
    expect("conv:2" in useSessionFileTabsStore.getState().fileRefs).toBe(false)

    // forgetFile removes from every remaining scope in one pass.
    store.addFile("file:/a.ts", "conv:3")
    store.forgetFile("file:/a.ts")
    expect(useSessionFileTabsStore.getState().fileRefs["conv:1"]).toEqual([
      "file:/c.ts",
    ])
    expect("conv:3" in useSessionFileTabsStore.getState().fileRefs).toBe(false)
  })

  it("migrates draft scopes cleanly into persisted conversations and drops orphaned scopes", () => {
    const store = useSessionFileTabsStore.getState()
    store.addFile("file:/draft.ts", "draft:tab-1")
    store.addFile("file:/shared.ts", "draft:tab-1")
    store.addFile("file:/existing.ts", "conv:9")
    store.addFile("file:/shared.ts", "conv:9", false)
    store.selectFile("file:/draft.ts", "draft:tab-1")

    store.migrateScope("draft:tab-1", "conv:9")
    expect("draft:tab-1" in useSessionFileTabsStore.getState().fileRefs).toBe(
      false
    )
    expect(useSessionFileTabsStore.getState().fileRefs["conv:9"]).toEqual([
      "file:/existing.ts",
      "file:/shared.ts",
      "file:/draft.ts",
    ])
    expect(useSessionFileTabsStore.getState().fileSelection["conv:9"]).toBe(
      "file:/draft.ts"
    )

    store.addFile("file:/shared.ts", "conv:10")
    expect(store.dropScope("conv:9")).toEqual([
      "file:/existing.ts",
      "file:/draft.ts",
    ])
    expect(store.findScopeOfFile("file:/shared.ts", "conv:9")).toBe("conv:10")
  })
})
