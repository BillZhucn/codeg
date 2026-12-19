"use client"

import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { getActiveRemoteConnectionId } from "@/lib/transport"

export type SessionFileScope = `conv:${number}` | `draft:${string}`

export const DEFAULT_FILES_FOLLOW_SESSION = true

export function sessionScopeForTab(
  tab: { id: string; conversationId?: number | null } | null | undefined
): SessionFileScope | null {
  if (!tab) return null
  return tab.conversationId != null
    ? `conv:${tab.conversationId}`
    : `draft:${tab.id}`
}

interface SessionFileTabsState {
  enabled: boolean
  // References own per-session view membership; WorkspaceProvider still owns
  // ONE buffer per tab id, including when several sessions share it.
  fileRefs: Record<string, string[]>
  fileSelection: Record<string, string | null>
  hydratePreference: () => void
  setEnabled: (enabled: boolean) => void
  addFile: (id: string, scope: SessionFileScope, select?: boolean) => void
  selectFile: (id: string | null, scope: SessionFileScope) => void
  removeFile: (id: string, scope: SessionFileScope) => boolean
  forgetFile: (id: string) => void
  reorderFiles: (ids: string[], scope: SessionFileScope) => void
  migrateScope: (fromScope: SessionFileScope, toScope: SessionFileScope) => void
  dropScope: (scope: SessionFileScope) => string[]
  isReferencedElsewhere: (id: string, excludeScope: SessionFileScope) => boolean
  findScopeOfFile: (
    id: string,
    preferred?: SessionFileScope | null
  ) => SessionFileScope | null
}

function preferenceKey() {
  const remoteId = getActiveRemoteConnectionId()
  return `workspace:files-follow-session:${remoteId ? `remote-${remoteId}` : "local"}`
}

function parsePreference(raw: string | null): boolean {
  if (raw === "false") return false
  if (raw === "true") return true
  return DEFAULT_FILES_FOLLOW_SESSION
}

const initialState = () => ({
  enabled: DEFAULT_FILES_FOLLOW_SESSION,
  fileRefs: {} as Record<string, string[]>,
  fileSelection: {} as Record<string, string | null>,
})

export const useSessionFileTabsStore = create<SessionFileTabsState>()(
  (set, get) => ({
    ...initialState(),
    hydratePreference: () => {
      if (typeof window === "undefined") return
      try {
        const stored = parsePreference(localStorage.getItem(preferenceKey()))
        if (stored !== get().enabled) {
          set({ enabled: stored })
        }
      } catch {
        // Storage is optional (private windows, SSR, quota failures).
      }
    },
    setEnabled: (enabled) => {
      if (enabled === get().enabled) return
      set({ enabled })
      if (typeof window === "undefined") return
      try {
        localStorage.setItem(preferenceKey(), String(enabled))
      } catch {
        // The in-memory preference still works when storage is unavailable.
      }
    },
    addFile: (id, scope, select = true) => {
      const state = get()
      const refs = state.fileRefs[scope] ?? []
      const alreadyPresent = refs.includes(id)
      const selected = select ? id : (state.fileSelection[scope] ?? id)
      if (alreadyPresent && selected === state.fileSelection[scope]) return
      set({
        fileRefs: {
          ...state.fileRefs,
          [scope]: alreadyPresent ? refs : [...refs, id],
        },
        fileSelection: {
          ...state.fileSelection,
          [scope]: selected,
        },
      })
    },
    selectFile: (id, scope) => {
      const state = get()
      if (id != null && !state.fileRefs[scope]?.includes(id)) return
      if (state.fileSelection[scope] === id) return
      set({
        fileSelection: {
          ...state.fileSelection,
          [scope]: id,
        },
      })
    },
    removeFile: (id, scope) => {
      const state = get()
      const refs = state.fileRefs[scope]
      if (!refs) {
        return Object.values(state.fileRefs).some((ids) => ids.includes(id))
      }
      const idx = refs.indexOf(id)
      if (idx < 0) {
        return Object.values(state.fileRefs).some((ids) => ids.includes(id))
      }
      const next = refs.filter((ref) => ref !== id)
      const nextFileRefs = { ...state.fileRefs }
      const nextFileSelection = { ...state.fileSelection }
      if (next.length === 0) {
        delete nextFileRefs[scope]
        delete nextFileSelection[scope]
      } else {
        nextFileRefs[scope] = next
        if (state.fileSelection[scope] === id) {
          nextFileSelection[scope] =
            next[Math.min(idx, next.length - 1)] ?? null
        }
      }
      set({ fileRefs: nextFileRefs, fileSelection: nextFileSelection })
      return Object.values(nextFileRefs).some((ids) => ids.includes(id))
    },
    forgetFile: (id) => {
      const state = get()
      let changed = false
      const nextFileRefs: Record<string, string[]> = {}
      const nextFileSelection: Record<string, string | null> = {}
      for (const [scope, refs] of Object.entries(state.fileRefs)) {
        const idx = refs.indexOf(id)
        if (idx < 0) {
          nextFileRefs[scope] = refs
          if (scope in state.fileSelection) {
            nextFileSelection[scope] = state.fileSelection[scope]
          }
          continue
        }
        changed = true
        const next = refs.filter((ref) => ref !== id)
        if (next.length > 0) {
          nextFileRefs[scope] = next
          nextFileSelection[scope] =
            state.fileSelection[scope] === id
              ? (next[Math.min(idx, next.length - 1)] ?? null)
              : (state.fileSelection[scope] ?? next[0] ?? null)
        }
      }
      if (!changed) return
      set({ fileRefs: nextFileRefs, fileSelection: nextFileSelection })
    },
    reorderFiles: (ids, scope) => {
      const state = get()
      const refs = state.fileRefs[scope] ?? []
      if (refs.length === 0) return
      const order = ids.filter((id) => refs.includes(id))
      set({
        fileRefs: {
          ...state.fileRefs,
          [scope]: [...order, ...refs.filter((id) => !order.includes(id))],
        },
      })
    },
    migrateScope: (fromScope, toScope) => {
      if (fromScope === toScope) return
      const state = get()
      const fromRefs = state.fileRefs[fromScope]
      const hasSelection = fromScope in state.fileSelection
      if ((!fromRefs || fromRefs.length === 0) && !hasSelection) return
      const toRefs = state.fileRefs[toScope] ?? []
      const merged = [...toRefs]
      for (const id of fromRefs ?? []) {
        if (!merged.includes(id)) merged.push(id)
      }
      const nextFileRefs = { ...state.fileRefs }
      const nextFileSelection = { ...state.fileSelection }
      delete nextFileRefs[fromScope]
      delete nextFileSelection[fromScope]
      if (merged.length > 0) {
        nextFileRefs[toScope] = merged
        const migratedSel = state.fileSelection[fromScope]
        nextFileSelection[toScope] =
          migratedSel != null && merged.includes(migratedSel)
            ? migratedSel
            : (state.fileSelection[toScope] ?? merged[0] ?? null)
      }
      set({ fileRefs: nextFileRefs, fileSelection: nextFileSelection })
    },
    dropScope: (scope) => {
      const state = get()
      const dropped = state.fileRefs[scope]
      const hasSelection = scope in state.fileSelection
      if (!dropped && !hasSelection) return []
      const nextFileRefs = { ...state.fileRefs }
      const nextFileSelection = { ...state.fileSelection }
      delete nextFileRefs[scope]
      delete nextFileSelection[scope]
      set({ fileRefs: nextFileRefs, fileSelection: nextFileSelection })
      if (!dropped || dropped.length === 0) return []
      const remaining = new Set(Object.values(nextFileRefs).flat())
      return dropped.filter((id) => !remaining.has(id))
    },
    isReferencedElsewhere: (id, excludeScope) => {
      const { fileRefs } = get()
      return Object.entries(fileRefs).some(
        ([scope, ids]) => scope !== excludeScope && ids.includes(id)
      )
    },
    findScopeOfFile: (id, preferred = null) => {
      const { fileRefs } = get()
      if (preferred && fileRefs[preferred]?.includes(id)) {
        return preferred
      }
      for (const [scope, ids] of Object.entries(fileRefs)) {
        if (ids.includes(id)) {
          return scope as SessionFileScope
        }
      }
      return preferred ?? null
    },
  })
)

/**
 * `storage` listener: another window toggled `filesFollowSession`, so this
 * window follows without overwriting storage.
 */
export function followStoredSessionFileTabsPreference(event: StorageEvent) {
  const key = preferenceKey()
  if (event.key !== null && event.key !== key) return
  let stored: string | null
  try {
    stored = localStorage.getItem(key)
  } catch {
    return
  }
  useSessionFileTabsStore.setState({ enabled: parsePreference(stored) })
}

export function resetSessionFileTabsStore() {
  useSessionFileTabsStore.setState(initialState())
}
registerBackendScopedStoreReset(resetSessionFileTabsStore)
