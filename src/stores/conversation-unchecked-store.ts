import { useCallback } from "react"
import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { isRelayEmbedded } from "@/lib/relay/embedded"
import { getActiveRemoteConnectionId, getServerBaseUrl } from "@/lib/transport"
import type {
  ConversationKind,
  ConversationStatus,
  DbConversationSummary,
} from "@/lib/types"

export const EMPTY_UNCHECKED_IDS: ReadonlySet<number> = new Set()
export const EMPTY_CANVAS_SURFACES: ReadonlyMap<string, number> = new Map()
export const EMPTY_TILED_VISIBLE_TABS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map()
export const ATTENDED_CLEAR_DELAY_MS = 800

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const value of a) {
    if (!b.has(value)) return false
  }
  return true
}

const MAX_UNCHECKED_IDS = 512
const MAX_KNOWN_KINDS = 4096
const NON_CHECKABLE_KINDS: ReadonlySet<string> = new Set([
  "delegate",
  "personal",
  "loop",
])

/** An empty key means memory only. Relay frames can share an origin with
 * other computers. Old remote keys have no server identity, so leave them
 * untouched rather than guessing which server they belonged to. */
export function uncheckedStorageKey(): string {
  if (isRelayEmbedded()) return ""
  const remoteId = getActiveRemoteConnectionId()
  if (remoteId == null) return "workspace:unchecked-results:v1:local"
  try {
    const url = new URL(getServerBaseUrl())
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return ""
    const endpoint = url.origin + url.pathname.replace(/\/+$/, "")
    return `workspace:unchecked-results:v2:remote-${remoteId}:${encodeURIComponent(endpoint)}`
  } catch {
    return ""
  }
}

type IsAttendedPredicate = (conversationId: number) => boolean
let isAttendedPredicate: IsAttendedPredicate = () => false

export function setUncheckedAttendancePredicate(fn: IsAttendedPredicate): void {
  isAttendedPredicate = fn
}

type UnknownConversationResolver = (conversationId: number) => void
let unknownConversationResolver: UnknownConversationResolver | null = null

export function setUnknownConversationResolver(
  fn: UnknownConversationResolver | null
): void {
  unknownConversationResolver = fn
}

export function hasKnownConversationKind(id: number): boolean {
  return id > 0 && knownKinds.has(id)
}

export function getCheckableInProgressConversationIds(): number[] {
  const out: number[] = []
  for (const id of inProgressIds) {
    const kind = knownKinds.get(id)
    if (kind == null || !NON_CHECKABLE_KINDS.has(kind)) {
      out.push(id)
    }
  }
  return out
}

export function getPendingUnknownKindConversationIds(): number[] {
  return Array.from(pendingUnknownKindIds)
}

const inProgressIds = new Set<number>()
const pendingUnknownKindIds = new Set<number>()
const manualSettledSuppressUntil = new Map<number, number>()
const knownKinds = new Map<number, ConversationKind>()
const statusMutationSeqById = new Map<number, number>()
let statusMutationSeq = 0
const MANUAL_SETTLE_SUPPRESS_MS = 5000

function setPendingUnknownKind(id: number): void {
  if (id <= 0) return
  if (pendingUnknownKindIds.has(id)) {
    pendingUnknownKindIds.delete(id)
  }
  pendingUnknownKindIds.add(id)
  capSet(pendingUnknownKindIds)
}

function stampStatusMutation(id: number): void {
  if (id <= 0) return
  statusMutationSeq += 1
  if (statusMutationSeqById.has(id)) {
    statusMutationSeqById.delete(id)
  }
  statusMutationSeqById.set(id, statusMutationSeq)
  if (statusMutationSeqById.size > MAX_KNOWN_KINDS) {
    const oldest = statusMutationSeqById.keys().next().value
    if (oldest !== undefined) statusMutationSeqById.delete(oldest)
  }
}

export function getUncheckedStatusMutationSeq(): number {
  return statusMutationSeq
}

function setManualSettledSuppress(id: number, suppressUntil: number): void {
  if (manualSettledSuppressUntil.has(id)) {
    manualSettledSuppressUntil.delete(id)
  }
  manualSettledSuppressUntil.set(id, suppressUntil)
  while (manualSettledSuppressUntil.size > MAX_UNCHECKED_IDS) {
    const oldest = manualSettledSuppressUntil.keys().next().value
    if (oldest === undefined) break
    manualSettledSuppressUntil.delete(oldest)
  }
}

function recordKnownKind(id: number, kind: ConversationKind): void {
  if (id <= 0) return
  if (knownKinds.has(id)) {
    knownKinds.delete(id)
  }
  knownKinds.set(id, kind)
  if (knownKinds.size > MAX_KNOWN_KINDS) {
    const oldest = knownKinds.keys().next().value
    if (oldest !== undefined) knownKinds.delete(oldest)
  }
}

function sameIdSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

function capSet(set: Set<number>): void {
  while (set.size > MAX_UNCHECKED_IDS) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function parseStoredIds(raw: string | null): ReadonlySet<number> {
  if (!raw) return EMPTY_UNCHECKED_IDS
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return EMPTY_UNCHECKED_IDS
    const next = new Set<number>()
    for (const value of parsed) {
      if (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value > 0 &&
        !inProgressIds.has(value)
      ) {
        if (!next.has(value)) next.add(value)
      }
    }
    capSet(next)
    return next.size === 0 ? EMPTY_UNCHECKED_IDS : next
  } catch {
    return EMPTY_UNCHECKED_IDS
  }
}

function persistUncheckedIds(ids: ReadonlySet<number>): void {
  if (typeof window === "undefined") return
  try {
    const key = uncheckedStorageKey()
    if (!key) return
    if (ids.size === 0) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, JSON.stringify(Array.from(ids)))
    }
  } catch {
    // Storage is optional (private windows, SSR, quota failures).
  }
}

function addUncheckedId(
  current: ReadonlySet<number>,
  draft: Set<number> | null,
  id: number
): Set<number> {
  const next = draft ?? new Set(current)
  if (next.has(id)) next.delete(id)
  next.add(id)
  capSet(next)
  return next
}

function removeUncheckedId(
  current: ReadonlySet<number>,
  draft: Set<number> | null,
  id: number
): Set<number> | null {
  const target = draft ?? current
  if (!target.has(id)) return draft
  const next = draft ?? new Set(current)
  next.delete(id)
  return next
}

function finalizeSet(
  current: ReadonlySet<number>,
  draft: Set<number> | null
): ReadonlySet<number> | null {
  if (!draft) return null
  const normalized = draft.size === 0 ? EMPTY_UNCHECKED_IDS : draft
  if (sameIdSet(current, normalized)) return null
  return normalized
}

export interface StatusTransitionOptions {
  kindHint?: ConversationKind
  previousStatus?: string
  isKnownRoot?: boolean
}

export interface ConversationUncheckedState {
  uncheckedIds: ReadonlySet<number>
  dockedAskConversationId: number | null
  conversationPaneVisible: boolean
  canvasVisibleBySurface: ReadonlyMap<string, number>
  tiledGroupVisibleTabIds: ReadonlyMap<string, ReadonlySet<string>>
  hydrate: () => void
  observeSnapshot: (
    summaries: readonly Pick<
      DbConversationSummary,
      "id" | "status" | "kind" | "parent_id"
    >[],
    opts?: { snapshotSeq?: number }
  ) => void
  observeConversationKinds: (
    summaries: readonly Pick<DbConversationSummary, "id" | "kind">[],
    absentIds?: Iterable<number>
  ) => void
  observeConversationUpsert: (
    summary: Pick<
      DbConversationSummary,
      "id" | "status" | "kind" | "parent_id"
    >,
    previousStatus?: string
  ) => void
  observeStatusTransition: (
    id: number,
    status: string,
    opts?: StatusTransitionOptions
  ) => void
  markChecked: (id: number) => void
  markManyChecked: (ids: Iterable<number>) => void
  clearAllUnchecked: () => void
  markManualStatusChange: (id: number, nextStatus: ConversationStatus) => void
  markManyManualStatusChange: (
    ids: Iterable<number>,
    nextStatus: ConversationStatus
  ) => void
  observeConversationRemoved: (id: number) => void
  setDockedAskConversationId: (id: number | null) => void
  setConversationPaneVisible: (visible: boolean) => void
  setCanvasSurfaceConversation: (
    surfaceKey: string,
    conversationId: number | null
  ) => void
  setTiledGroupVisibleTabIds: (
    groupId: string,
    tabIds: ReadonlySet<string>
  ) => void
  clearTiledGroupVisibleTabIds: (groupId?: string) => void
}

function commitUnchecked(
  set: (partial: Partial<ConversationUncheckedState>) => void,
  current: ReadonlySet<number>,
  draft: Set<number> | null
): void {
  const next = finalizeSet(current, draft)
  if (!next) return
  persistUncheckedIds(next)
  set({ uncheckedIds: next })
}

export const useConversationUncheckedStore =
  create<ConversationUncheckedState>()((set, get) => ({
    uncheckedIds: EMPTY_UNCHECKED_IDS,
    dockedAskConversationId: null,
    conversationPaneVisible: true,
    canvasVisibleBySurface: EMPTY_CANVAS_SURFACES,
    tiledGroupVisibleTabIds: EMPTY_TILED_VISIBLE_TABS,

    hydrate: () => {
      if (typeof window === "undefined") return
      try {
        const key = uncheckedStorageKey()
        if (!key) return
        const stored = parseStoredIds(localStorage.getItem(key))
        const current = get().uncheckedIds
        let next: ReadonlySet<number> = stored
        if (current.size > 0) {
          const merged = new Set<number>(stored)
          for (const id of current) {
            if (!inProgressIds.has(id)) merged.add(id)
          }
          capSet(merged)
          next = merged.size === 0 ? EMPTY_UNCHECKED_IDS : merged
        }
        if (!sameIdSet(current, next)) {
          set({ uncheckedIds: next })
        }
      } catch {
        // Storage is optional (private windows, SSR, quota failures).
      }
    },

    observeSnapshot: (summaries, opts) => {
      const current = get().uncheckedIds
      const snapshotSeq = opts?.snapshotSeq
      let draft: Set<number> | null = null
      for (const s of summaries) {
        if (s.id <= 0) continue
        recordKnownKind(s.id, s.kind)
        if (
          snapshotSeq !== undefined &&
          (statusMutationSeqById.get(s.id) ?? 0) > snapshotSeq
        ) {
          if (
            pendingUnknownKindIds.delete(s.id) &&
            !NON_CHECKABLE_KINDS.has(s.kind) &&
            !inProgressIds.has(s.id) &&
            !isAttendedPredicate(s.id)
          ) {
            draft = addUncheckedId(current, draft, s.id)
          }
          continue
        }
        if (s.status === "in_progress") {
          pendingUnknownKindIds.delete(s.id)
          inProgressIds.add(s.id)
          draft = removeUncheckedId(current, draft, s.id)
        } else if (s.status === "completed") {
          pendingUnknownKindIds.delete(s.id)
          inProgressIds.delete(s.id)
          draft = removeUncheckedId(current, draft, s.id)
        } else if (s.status === "pending_review" || s.status === "cancelled") {
          const wasRunning =
            inProgressIds.delete(s.id) || pendingUnknownKindIds.delete(s.id)
          if (
            wasRunning &&
            !NON_CHECKABLE_KINDS.has(s.kind) &&
            !isAttendedPredicate(s.id)
          ) {
            draft = addUncheckedId(current, draft, s.id)
          }
        }
      }
      commitUnchecked(set, current, draft)
    },

    observeConversationKinds: (summaries, absentIds) => {
      const current = get().uncheckedIds
      let draft: Set<number> | null = null
      for (const s of summaries) {
        if (s.id <= 0) continue
        recordKnownKind(s.id, s.kind)
        if (NON_CHECKABLE_KINDS.has(s.kind)) {
          pendingUnknownKindIds.delete(s.id)
          draft = removeUncheckedId(current, draft, s.id)
        } else if (
          pendingUnknownKindIds.delete(s.id) &&
          !inProgressIds.has(s.id) &&
          !isAttendedPredicate(s.id)
        ) {
          draft = addUncheckedId(current, draft, s.id)
        }
      }
      if (absentIds) {
        for (const id of absentIds) {
          if (id <= 0) continue
          inProgressIds.delete(id)
          pendingUnknownKindIds.delete(id)
          draft = removeUncheckedId(current, draft, id)
          if (!knownKinds.has(id)) {
            recordKnownKind(id, "personal")
          }
        }
      }
      commitUnchecked(set, current, draft)
    },

    observeConversationUpsert: (summary, previousStatus) => {
      recordKnownKind(summary.id, summary.kind)
      get().observeStatusTransition(summary.id, summary.status, {
        kindHint: summary.kind,
        previousStatus,
        isKnownRoot: summary.parent_id == null,
      })
    },

    observeStatusTransition: (id, status, opts) => {
      if (id <= 0) return
      if (opts?.kindHint) {
        recordKnownKind(id, opts.kindHint)
      }
      const current = get().uncheckedIds
      if (status === "in_progress") {
        stampStatusMutation(id)
        manualSettledSuppressUntil.delete(id)
        pendingUnknownKindIds.delete(id)
        inProgressIds.add(id)
        commitUnchecked(set, current, removeUncheckedId(current, null, id))
        if (!knownKinds.has(id) && opts?.isKnownRoot !== true) {
          unknownConversationResolver?.(id)
        }
        return
      }
      if (status === "completed") {
        stampStatusMutation(id)
        manualSettledSuppressUntil.delete(id)
        pendingUnknownKindIds.delete(id)
        inProgressIds.delete(id)
        commitUnchecked(set, current, removeUncheckedId(current, null, id))
        return
      }
      if (status === "pending_review" || status === "cancelled") {
        stampStatusMutation(id)
        const suppressedUntil = manualSettledSuppressUntil.get(id)
        if (suppressedUntil !== undefined) {
          inProgressIds.delete(id)
          pendingUnknownKindIds.delete(id)
          if (Date.now() <= suppressedUntil) return
          manualSettledSuppressUntil.delete(id)
        }
        const wasPendingUnknown = pendingUnknownKindIds.delete(id)
        const wasRunning =
          inProgressIds.delete(id) ||
          wasPendingUnknown ||
          opts?.previousStatus === "in_progress"
        if (!wasRunning) return
        const kind = opts?.kindHint ?? knownKinds.get(id)
        if (kind == null && opts?.isKnownRoot !== true) {
          if (isAttendedPredicate(id)) return
          setPendingUnknownKind(id)
          unknownConversationResolver?.(id)
          return
        }
        const eligible =
          (kind != null && !NON_CHECKABLE_KINDS.has(kind)) ||
          (kind == null && opts?.isKnownRoot === true)
        if (!eligible || isAttendedPredicate(id)) return
        commitUnchecked(set, current, addUncheckedId(current, null, id))
      }
    },

    markChecked: (id) => {
      if (id <= 0) return
      const hadPending = pendingUnknownKindIds.delete(id)
      const current = get().uncheckedIds
      if (!hadPending && !current.has(id)) return
      stampStatusMutation(id)
      commitUnchecked(set, current, removeUncheckedId(current, null, id))
    },

    markManyChecked: (ids) => {
      const current = get().uncheckedIds
      if (current.size === 0 && pendingUnknownKindIds.size === 0) return
      let draft: Set<number> | null = null
      for (const id of ids) {
        if (id <= 0) continue
        const hadPending = pendingUnknownKindIds.delete(id)
        if (!hadPending && !current.has(id)) continue
        stampStatusMutation(id)
        draft = removeUncheckedId(current, draft, id)
      }
      commitUnchecked(set, current, draft)
    },

    clearAllUnchecked: () => {
      const current = get().uncheckedIds
      if (current.size === 0 && pendingUnknownKindIds.size === 0) return
      for (const id of pendingUnknownKindIds) {
        stampStatusMutation(id)
      }
      pendingUnknownKindIds.clear()
      for (const id of current) {
        stampStatusMutation(id)
      }
      if (current.size === 0) return
      persistUncheckedIds(EMPTY_UNCHECKED_IDS)
      set({ uncheckedIds: EMPTY_UNCHECKED_IDS })
    },

    markManualStatusChange: (id, nextStatus) => {
      if (id <= 0) return
      stampStatusMutation(id)
      pendingUnknownKindIds.delete(id)
      if (nextStatus === "in_progress") {
        manualSettledSuppressUntil.delete(id)
        inProgressIds.add(id)
      } else {
        inProgressIds.delete(id)
        setManualSettledSuppress(id, Date.now() + MANUAL_SETTLE_SUPPRESS_MS)
      }
      const current = get().uncheckedIds
      commitUnchecked(set, current, removeUncheckedId(current, null, id))
    },

    markManyManualStatusChange: (ids, nextStatus) => {
      const current = get().uncheckedIds
      let draft: Set<number> | null = null
      const suppressUntil = Date.now() + MANUAL_SETTLE_SUPPRESS_MS
      for (const id of ids) {
        if (id <= 0) continue
        stampStatusMutation(id)
        pendingUnknownKindIds.delete(id)
        if (nextStatus === "in_progress") {
          manualSettledSuppressUntil.delete(id)
          inProgressIds.add(id)
        } else {
          inProgressIds.delete(id)
          setManualSettledSuppress(id, suppressUntil)
        }
        draft = removeUncheckedId(current, draft, id)
      }
      commitUnchecked(set, current, draft)
    },

    observeConversationRemoved: (id) => {
      if (id <= 0) return
      stampStatusMutation(id)
      manualSettledSuppressUntil.delete(id)
      pendingUnknownKindIds.delete(id)
      inProgressIds.delete(id)
      knownKinds.delete(id)
      const current = get().uncheckedIds
      commitUnchecked(set, current, removeUncheckedId(current, null, id))
    },

    setDockedAskConversationId: (id) => {
      if (get().dockedAskConversationId !== id) {
        set({ dockedAskConversationId: id })
      }
      if (id != null && id > 0) {
        get().markChecked(id)
      }
    },

    setConversationPaneVisible: (visible) => {
      if (get().conversationPaneVisible !== visible) {
        set({ conversationPaneVisible: visible })
      }
    },

    setCanvasSurfaceConversation: (surfaceKey, conversationId) => {
      if (!surfaceKey) return
      const prev = get().canvasVisibleBySurface
      if (conversationId == null || conversationId <= 0) {
        if (!prev.has(surfaceKey)) return
        if (prev.size === 1) {
          set({ canvasVisibleBySurface: EMPTY_CANVAS_SURFACES })
          return
        }
        const next = new Map(prev)
        next.delete(surfaceKey)
        set({ canvasVisibleBySurface: next })
        return
      }
      if (prev.get(surfaceKey) === conversationId) return
      const next = new Map(prev)
      next.set(surfaceKey, conversationId)
      set({ canvasVisibleBySurface: next })
    },

    setTiledGroupVisibleTabIds: (groupId, tabIds) => {
      if (!groupId) return
      const prev = get().tiledGroupVisibleTabIds
      const existing = prev.get(groupId)
      if (existing && sameStringSet(existing, tabIds)) return
      const next = new Map(prev)
      next.set(groupId, new Set(tabIds))
      set({ tiledGroupVisibleTabIds: next })
    },

    clearTiledGroupVisibleTabIds: (groupId) => {
      const prev = get().tiledGroupVisibleTabIds
      if (groupId === undefined) {
        if (prev.size === 0) return
        set({ tiledGroupVisibleTabIds: EMPTY_TILED_VISIBLE_TABS })
        return
      }
      if (!prev.has(groupId)) return
      if (prev.size === 1) {
        set({ tiledGroupVisibleTabIds: EMPTY_TILED_VISIBLE_TABS })
        return
      }
      const next = new Map(prev)
      next.delete(groupId)
      set({ tiledGroupVisibleTabIds: next })
    },
  }))

export function followStoredUncheckedResults(event: StorageEvent): void {
  const key = uncheckedStorageKey()
  if (!key || event.key !== key) return
  const prev = useConversationUncheckedStore.getState().uncheckedIds
  const next = parseStoredIds(event.newValue)
  if (!sameIdSet(prev, next)) {
    useConversationUncheckedStore.setState({ uncheckedIds: next })
    for (const id of next) {
      if (!prev.has(id) && !knownKinds.has(id)) {
        unknownConversationResolver?.(id)
      }
    }
  }
}

export function useIsConversationUnchecked(
  conversationId: number | null | undefined
): boolean {
  return useConversationUncheckedStore(
    useCallback(
      (s) =>
        conversationId != null &&
        conversationId > 0 &&
        s.uncheckedIds.has(conversationId),
      [conversationId]
    )
  )
}

export function resetConversationUncheckedStore(opts?: {
  clearPredicate?: boolean
  clearResolver?: boolean
}): void {
  inProgressIds.clear()
  pendingUnknownKindIds.clear()
  manualSettledSuppressUntil.clear()
  knownKinds.clear()
  statusMutationSeqById.clear()
  statusMutationSeq = 0
  if (opts?.clearPredicate) {
    isAttendedPredicate = () => false
  }
  if (opts?.clearResolver) {
    unknownConversationResolver = null
  }
  useConversationUncheckedStore.setState({
    uncheckedIds: EMPTY_UNCHECKED_IDS,
    dockedAskConversationId: null,
    conversationPaneVisible: true,
    canvasVisibleBySurface: EMPTY_CANVAS_SURFACES,
    tiledGroupVisibleTabIds: EMPTY_TILED_VISIBLE_TABS,
  })
}

registerBackendScopedStoreReset(() => {
  inProgressIds.clear()
  pendingUnknownKindIds.clear()
  manualSettledSuppressUntil.clear()
  knownKinds.clear()
  statusMutationSeqById.clear()
  statusMutationSeq = 0
  useConversationUncheckedStore.setState({
    uncheckedIds: EMPTY_UNCHECKED_IDS,
    dockedAskConversationId: null,
    conversationPaneVisible: true,
    canvasVisibleBySurface: EMPTY_CANVAS_SURFACES,
    tiledGroupVisibleTabIds: EMPTY_TILED_VISIBLE_TABS,
  })
  useConversationUncheckedStore.getState().hydrate()
})
