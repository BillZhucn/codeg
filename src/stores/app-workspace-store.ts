import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { forgetPrompts } from "@/stores/unsent-prompts-store"
import {
  getCheckableInProgressConversationIds,
  getPendingUnknownKindConversationIds,
  getUncheckedStatusMutationSeq,
  hasKnownConversationKind,
  resetConversationUncheckedStore,
  setUnknownConversationResolver,
  useConversationUncheckedStore,
} from "@/stores/conversation-unchecked-store"
import {
  applySidebarLayout as apiApplySidebarLayout,
  createFolderGroup as apiCreateFolderGroup,
  deleteFolderGroup as apiDeleteFolderGroup,
  getFolder as apiGetFolder,
  getGitHead,
  listAllConversations,
  listConversationSummaries,
  listAllFolderDetails,
  listFolderGroups,
  listOpenFolderDetails,
  openFolder as apiOpenFolder,
  openFolderById as apiOpenFolderById,
  openWorktreeFolder as apiOpenWorktreeFolder,
  removeFolderFromWorkspace as apiRemoveFolderFromWorkspace,
  setFolderGroup as apiSetFolderGroup,
  updateFolderGroup as apiUpdateFolderGroup,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import {
  forgetClosedConversation,
  forgetClosedTabsInFolder,
} from "@/lib/closed-tab-stack"
import type {
  AgentStats,
  AgentType,
  DbConversationSummary,
  FolderDetail,
  FolderGroupChange,
  FolderGroupDetail,
  GitHeadInfo,
  SidebarLayoutEntry,
} from "@/lib/types"
import { withLaterReadState } from "@/lib/conversation-read"
import type { FolderThemeColor } from "@/lib/theme-presets"

/**
 * Workspace-level shared state (folders, conversations, branches) as a Zustand
 * store. Components subscribe to the narrowest slice they render via
 * `useAppWorkspaceStore(selector)`; event bridges and callbacks read fresh
 * state through `useAppWorkspaceStore.getState()` instead of ref mirrors.
 *
 * Event wiring (side-channel subscriptions, branch polling, initial fetches)
 * stays in `AppWorkspaceProvider` — the store itself is transport-agnostic.
 */
export interface AppWorkspaceStoreState {
  folders: FolderDetail[]
  allFolders: FolderDetail[]
  /**
   * Sidebar folder groups, in `sort_order`. Fetched alongside the folder lists
   * (one `fetchFolders`), since a group without its members — or a member whose
   * group hasn't arrived — would render a half-built sidebar.
   */
  folderGroups: FolderGroupDetail[]
  /** True only after a successful folder snapshot, so an offline start cannot
   * mistake an unknown folder list for deleted folders and prune drafts. */
  foldersHydrated: boolean
  foldersLoading: boolean

  conversations: DbConversationSummary[]
  conversationsLoading: boolean
  /** The first fetch of `conversations` has finished (either way): before
   * it, an empty list means "not known yet", not "none". */
  conversationsHydrated: boolean
  conversationsError: string | null
  /**
   * Child → direct parent mapping for known sub-sessions (`parent_id != null`).
   * Updated on child upserts, lazy child fetches, ask re-attachments, and
   * removals so workspace-wide surfaces (such as the Sidebar Activity badge)
   * can attribute blocked child prompts (`attention`) and optimistic child
   * activity timestamps back to their ancestor conversation tree.
   */
  parentByConversationId: Map<number, number>

  /**
   * Display branch name per folder (null when detached or non-repo).
   */
  branches: Map<number, string | null>

  /**
   * Full HEAD state per folder (repo-ness, detached, short sha). The poll keeps
   * this in sync alongside `branches`; consumers that only need the display
   * branch name keep reading `branches`. `BranchDropdown` reads this to tell a
   * detached HEAD apart from a non-git folder (issue #279).
   */
  gitHeads: Map<number, GitHeadInfo | null>

  /**
   * Derived from `conversations` on every write so subscribers get a stable
   * reference between conversation changes.
   */
  stats: AgentStats | null

  /**
   * Currently-active folder id as driven by the active tab.
   * TabProvider sets this; `useActiveFolder` / other consumers read it.
   */
  activeFolderId: number | null

  /**
   * Shows what this device kept from the last time (`mobile-snapshot`) until
   * the server's own arrives. Nothing is marked hydrated or loaded for it:
   * whatever prunes by these lists goes on waiting for the real ones.
   */
  restoreLists: (kept: {
    conversations: DbConversationSummary[]
    folders: FolderDetail[]
    allFolders: FolderDetail[]
  }) => void
  fetchFolders: () => Promise<void>
  refreshConversations: () => Promise<void>
  /**
   * Non-reactive by-id lookup for callbacks/effects. Render-time reads must
   * use a selector (`useAppWorkspaceStore((s) => s.allFolders.find(...))`)
   * instead, or they won't update when the folder changes.
   */
  getFolder: (id: number) => FolderDetail | undefined
  updateConversationLocal: (
    id: number,
    patch: Partial<
      Pick<DbConversationSummary, "status" | "title" | "pinned_at" | "tag_ids">
    >
  ) => void
  /** The read watermark moved (a `read` change): patch `read_through_at`
   *  forward only, without touching `updated_at` — reading is not activity. */
  applyConversationRead: (id: number, readThroughAt: number) => void
  applyConversationUpsert: (summary: DbConversationSummary) => void
  applyConversationRemove: (id: number) => void
  recordConversationParents: (
    summaries: readonly Pick<DbConversationSummary, "id" | "parent_id">[],
    reconcileParent?: { parentId: number; seqAtRequest: number }
  ) => void
  ensureConversationParentKnown: (id: number) => void
  getParentMutationSeq: () => number
  wasParentMutatedSince: (id: number, seq: number) => boolean
  getBranch: (folderId: number) => string | null | undefined
  setBranch: (folderId: number, branch: string | null) => void
  /** Equality-guarded merge of one folder's polled HEAD into branches/gitHeads. */
  applyGitHead: (folderId: number, head: GitHeadInfo) => void
  /**
   * Resolve one folder's HEAD on demand, for a surface showing a folder the
   * active-folder poll isn't covering. Fire-and-forget and idempotent: a folder
   * whose HEAD is already known, or whose fetch is already in flight, costs
   * nothing, so N mounted branch chips across M folders make M requests.
   */
  ensureGitHead: (folderId: number, path: string) => void
  /**
   * Insert/replace a folder in local state, mirroring the backend's list
   * split: a `kind === "chat"` folder goes into `allFolders` only (matching
   * `list_open_folder_details`, which excludes chat folders from the
   * user-facing list), every other kind into both lists.
   */
  upsertFolder: (detail: FolderDetail) => void
  /**
   * Insert/replace a folder in `allFolders` ONLY, leaving the open sidebar
   * `folders` list untouched. Used for closed folders created headlessly (e.g.
   * delegation child or `codeg-cli` run in an unopened directory) so session
   * tabs can resolve cwd, breadcrumbs, branch info, and ACP auto-connect.
   */
  upsertKnownFolder: (detail: FolderDetail) => void
  /**
   * Ensure a folder id exists in `allFolders` by fetching `getFolder(folderId)`
   * once if absent. Deduplicates concurrent requests and caches misses until
   * the next `fetchFolders` snapshot.
   */
  ensureFolderLoaded: (folderId: number) => Promise<FolderDetail | null>
  /**
   * Drop a folder that no longer exists (a removed task worktree) from local
   * state — both lists plus its branch/HEAD entries. Idempotent: an unknown id
   * writes nothing, so a duplicate broadcast costs no re-render. The removal is
   * also stamped so a `fetchFolders` that was already in flight can't put the
   * folder back (see `removedFolderSeq`). Distinct from
   * `removeFolderFromWorkspace`, which merely CLOSES a still-existing folder
   * (and so leaves it in `allFolders` for by-id cwd lookups).
   */
  applyFolderRemove: (folderId: number) => void
  openFolder: (path: string) => Promise<FolderDetail>
  openWorktreeFolder: (
    path: string,
    sourceFolderId: number
  ) => Promise<FolderDetail>
  addFolderToWorkspaceById: (folderId: number) => Promise<FolderDetail>
  removeFolderFromWorkspace: (folderId: number) => Promise<void>
  /**
   * Persist a whole sidebar layout (top-level order + each group's members)
   * after a drag. Optimistic: local `group_id` / `sort_order` are patched first
   * and rolled back if the write fails, so the list never snaps back mid-drop.
   */
  applySidebarLayout: (entries: SidebarLayoutEntry[]) => Promise<void>
  createFolderGroup: (
    name: string,
    color?: FolderThemeColor
  ) => Promise<FolderGroupDetail>
  updateFolderGroup: (
    groupId: number,
    patch: { name?: string; color?: FolderThemeColor }
  ) => Promise<void>
  /** Delete a group; its member folders return to the top level (never closed). */
  deleteFolderGroup: (groupId: number) => Promise<void>
  /** Move one folder into (`groupId`) or out of (`null`) a group, appending it. */
  setFolderGroup: (folderId: number, groupId: number | null) => Promise<void>
  /** Apply a `folder-group://changed` broadcast from another window/client. */
  applyFolderGroupChange: (change: FolderGroupChange) => void
  refreshFolder: (id: number) => Promise<void>
  setActiveFolderId: (id: number | null) => void
}

function computeStats(conversations: DbConversationSummary[]): AgentStats {
  const byAgent = new Map<AgentType, number>()
  let totalMessages = 0

  for (const s of conversations) {
    byAgent.set(s.agent_type, (byAgent.get(s.agent_type) ?? 0) + 1)
    totalMessages += s.message_count
  }

  return {
    total_conversations: conversations.length,
    total_messages: totalMessages,
    by_agent: Array.from(byAgent.entries()).map(([agent_type, count]) => ({
      agent_type,
      conversation_count: count,
    })),
  }
}

/** Keep `stats` in lockstep with every `conversations` write. */
function withConversations(conversations: DbConversationSummary[]) {
  return {
    conversations,
    stats: conversations.length > 0 ? computeStats(conversations) : null,
  }
}

const MAX_PARENT_CHAIN_HOPS = 32
const parentLinkSeq = new Map<number, number>()
let parentMutationSeq = 0

function stampParentLinkMutation(
  id: number,
  activeParents: ReadonlyMap<number, number>
): void {
  parentMutationSeq += 1
  parentLinkSeq.delete(id)
  parentLinkSeq.set(id, parentMutationSeq)
  if (parentLinkSeq.size > DELETED_TOMBSTONE_CAP) {
    for (const key of parentLinkSeq.keys()) {
      if (!activeParents.has(key)) {
        parentLinkSeq.delete(key)
        if (parentLinkSeq.size <= DELETED_TOMBSTONE_CAP) break
      }
    }
  }
}

function resolveAncestorRootId(
  startId: number,
  parentByConversationId: ReadonlyMap<number, number>,
  rootIdSet: ReadonlySet<number>
): number | null {
  let cur: number | undefined = startId
  const visited = new Set<number>()
  for (let hop = 0; hop < MAX_PARENT_CHAIN_HOPS; hop += 1) {
    if (cur === undefined || visited.has(cur) || deletedIds.has(cur)) {
      return null
    }
    visited.add(cur)
    const nextParent = parentByConversationId.get(cur)
    if (nextParent === undefined) {
      return rootIdSet.has(cur) ? cur : null
    }
    if (deletedIds.has(nextParent)) return null
    if (rootIdSet.has(nextParent)) return nextParent
    cur = nextParent
  }
  return null
}

// Bound on the soft-delete tombstone set (see `deletedIds`). The eviction
// window — 512 deletions — far exceeds any realistic late/out-of-order event
// delay, so a row can never be resurrected in practice while memory stays
// bounded across a long-lived session.
const DELETED_TOMBSTONE_CAP = 512

// Tombstones for soft-deleted ids: a stale/out-of-order `upsert` that lands
// after a `deleted` (e.g. a concurrent rename racing a delete from another
// client) must not resurrect the row. Ids are DB autoincrement and never
// reused, so the tombstone is permanent; the set is FIFO-bounded.
const deletedIds = new Set<number>()

const queuedUnknownConversationIds = new Set<number>()
const queuedReconcileStatusIds = new Set<number>()
const resolvedNonChildIds = new Set<number>()
let unknownMetadataEpoch = 0
let unknownMetadataFlushScheduled = false
let unknownMetadataFetchInFlight = false

// Only allocated for an in-flight snapshot. A draft can be created while
// that older response is on the wire, including during reconnect.
let createdDuringRefresh: Set<number> | null = null

/**
 * Start just before creating a draft's row. Both transports publish the row
 * before acknowledging the create, but delivery can lag or be interrupted.
 * Check the returned parent too: an ask inside another ask belongs to its
 * main conversation. Never put the repair on the prompt's critical path.
 */
export function watchConversationCreation() {
  const epoch = unknownMetadataEpoch
  let before: DbConversationSummary[] | undefined =
    useAppWorkspaceStore.getState().conversations
  return async (id: number, parentId?: number) => {
    const previous =
      parentId == null ? undefined : before?.find((c) => c.id === parentId)
    before = undefined // Do not retain the old workspace through a long first turn.
    if (epoch !== unknownMetadataEpoch || deletedIds.has(id)) return
    const state = useAppWorkspaceStore.getState()
    const ids: number[] = []
    if (parentId != null && !deletedIds.has(parentId)) {
      const current = state.conversations.find((row) => row.id === parentId)
      if (!current || current.child_count <= (previous?.child_count ?? 0)) {
        ids.push(parentId)
      } else {
        createdDuringRefresh?.add(parentId)
      }
    }
    if (
      !state.parentByConversationId.has(id) &&
      !state.conversations.some((row) => row.id === id)
    ) {
      ids.push(id)
    }
    createdDuringRefresh?.add(id)
    if (!ids.length) return

    const seq = parentMutationSeq
    try {
      const rows = await listConversationSummaries(ids, {
        fallbackToDetail: false,
      })
      if (epoch !== unknownMetadataEpoch) return
      // Parent first, even if the response is unordered. A delayed event,
      // move, delete or status patch that landed during the read wins.
      for (const key of ids) {
        const row = rows.find((c) => c.id === key)
        const live = useAppWorkspaceStore.getState()
        if (
          !row ||
          deletedIds.has(key) ||
          live.wasParentMutatedSince(key, seq) ||
          live.conversations.find((c) => c.id === key) !==
            state.conversations.find((c) => c.id === key)
        ) {
          continue
        }
        createdDuringRefresh?.add(key)
        live.applyConversationUpsert(row)
      }
    } catch {
      // Older servers may not support the targeted summary request.
      if (epoch === unknownMetadataEpoch && !deletedIds.has(id)) {
        await useAppWorkspaceStore.getState().refreshConversations()
      }
    }
  }
}

function needsConversationMetadata(
  id: number,
  state: AppWorkspaceStoreState
): boolean {
  if (id <= 0 || deletedIds.has(id)) return false
  const rootIds = new Set(state.conversations.map((c) => c.id))
  if (rootIds.has(id)) return false
  if (!hasKnownConversationKind(id)) return true
  if (resolvedNonChildIds.has(id)) return false
  return (
    resolveAncestorRootId(id, state.parentByConversationId, rootIds) === null
  )
}

function flushUnknownConversationMetadata(): void {
  unknownMetadataFlushScheduled = false
  if (
    unknownMetadataFetchInFlight ||
    (queuedUnknownConversationIds.size === 0 &&
      queuedReconcileStatusIds.size === 0)
  ) {
    return
  }
  const state = useAppWorkspaceStore.getState()
  const rootIds = new Set(state.conversations.map((c) => c.id))
  for (const id of Array.from(queuedUnknownConversationIds)) {
    if (!needsConversationMetadata(id, state)) {
      queuedUnknownConversationIds.delete(id)
    }
  }
  const stillRunning = new Set(getCheckableInProgressConversationIds())
  const currentUncheckedIds =
    useConversationUncheckedStore.getState().uncheckedIds
  for (const id of Array.from(queuedReconcileStatusIds)) {
    if (
      id <= 0 ||
      deletedIds.has(id) ||
      rootIds.has(id) ||
      (!stillRunning.has(id) && !currentUncheckedIds.has(id))
    ) {
      queuedReconcileStatusIds.delete(id)
    }
  }
  if (
    queuedUnknownConversationIds.size === 0 &&
    queuedReconcileStatusIds.size === 0
  ) {
    return
  }

  const batchIds = new Set<number>()
  for (const id of queuedUnknownConversationIds) batchIds.add(id)
  for (const id of queuedReconcileStatusIds) batchIds.add(id)
  queuedUnknownConversationIds.clear()
  queuedReconcileStatusIds.clear()
  const epoch = unknownMetadataEpoch
  const parentSeqAtRequest = parentMutationSeq
  const uncheckedSeqAtRequest = getUncheckedStatusMutationSeq()
  unknownMetadataFetchInFlight = true

  void listAllConversations({ include_children: true })
    .then((rawList) => {
      if (epoch !== unknownMetadataEpoch) return
      const seenIds = new Set<number>()
      const liveRows: DbConversationSummary[] = []
      for (const row of rawList) {
        seenIds.add(row.id)
        if (deletedIds.has(row.id)) continue
        liveRows.push(row)
        if (row.parent_id == null || row.kind === "delegate") {
          resolvedNonChildIds.add(row.id)
        } else {
          resolvedNonChildIds.delete(row.id)
        }
      }

      const currentState = useAppWorkspaceStore.getState()
      const prevParents = currentState.parentByConversationId
      let nextParents: Map<number, number> | null = null
      for (const row of liveRows) {
        if (row.parent_id == null) continue
        if ((parentLinkSeq.get(row.id) ?? 0) > parentSeqAtRequest) continue
        const target = nextParents ?? prevParents
        if (target.get(row.id) !== row.parent_id) {
          nextParents = nextParents ?? new Map(prevParents)
          nextParents.set(row.id, row.parent_id)
        }
        if (!parentLinkSeq.has(row.id)) {
          parentLinkSeq.set(row.id, parentSeqAtRequest)
        }
      }

      const activeParents = nextParents ?? prevParents
      const prevConvs = currentState.conversations
      let nextConvs: DbConversationSummary[] | null = null
      const liveRootIds = new Set(prevConvs.map((c) => c.id))
      for (const row of liveRows) {
        if (!batchIds.has(row.id) || row.parent_id == null) continue
        const rootId = resolveAncestorRootId(row.id, activeParents, liveRootIds)
        if (rootId === null) continue
        const list = nextConvs ?? prevConvs
        const rootIdx = list.findIndex((c) => c.id === rootId)
        if (rootIdx < 0) continue
        const childStamp = row.tree_updated_at ?? row.updated_at
        const childTs = Date.parse(childStamp)
        if (Number.isNaN(childTs)) continue
        const root = list[rootIdx]
        const rootTs = Date.parse(root.tree_updated_at ?? root.updated_at)
        if (Number.isNaN(rootTs) || childTs > rootTs) {
          nextConvs = nextConvs ?? prevConvs.slice()
          nextConvs[rootIdx] = { ...root, tree_updated_at: childStamp }
        }
      }

      if (nextParents || nextConvs) {
        useAppWorkspaceStore.setState({
          ...(nextParents ? { parentByConversationId: nextParents } : {}),
          ...(nextConvs
            ? { conversations: nextConvs, stats: currentState.stats }
            : {}),
        })
      }

      const absentIds: number[] = []
      for (const id of batchIds) {
        if (!seenIds.has(id) && !deletedIds.has(id)) {
          absentIds.push(id)
          resolvedNonChildIds.add(id)
        }
      }
      const uncheckedStore = useConversationUncheckedStore.getState()
      uncheckedStore.observeSnapshot(liveRows, {
        snapshotSeq: uncheckedSeqAtRequest,
      })
      uncheckedStore.observeConversationKinds(liveRows, absentIds)
    })
    .catch(() => {
      // Keep pending unknown-kind transitions intact so a later subtree load or
      // live upsert can still recover them.
    })
    .finally(() => {
      if (epoch !== unknownMetadataEpoch) return
      unknownMetadataFetchInFlight = false
      if (
        (queuedUnknownConversationIds.size > 0 ||
          queuedReconcileStatusIds.size > 0) &&
        !unknownMetadataFlushScheduled
      ) {
        unknownMetadataFlushScheduled = true
        queueMicrotask(flushUnknownConversationMetadata)
      }
    })
}

function scheduleUnknownConversationMetadataFetch(
  id: number,
  opts?: { reconcileStatus?: boolean }
): void {
  const state = useAppWorkspaceStore.getState()
  if (opts?.reconcileStatus) {
    if (
      id <= 0 ||
      deletedIds.has(id) ||
      state.conversations.some((c) => c.id === id)
    ) {
      return
    }
    queuedReconcileStatusIds.add(id)
  } else {
    if (!needsConversationMetadata(id, state)) return
    queuedUnknownConversationIds.add(id)
  }
  if (!unknownMetadataFlushScheduled && !unknownMetadataFetchInFlight) {
    unknownMetadataFlushScheduled = true
    queueMicrotask(flushUnknownConversationMetadata)
  }
}

/**
 * Has this client seen `id` deleted? `reopen_last_closed_tab` asks before it
 * restores a conversation: `applyConversationRemove` purges what is on the
 * stack at that moment, but a tab that was still OPEN when the delete landed
 * gets recorded afterwards, when the user closes it by hand. Consulting the
 * tombstone at restore time means a deletion seen at any point wins.
 */
export function isConversationDeleted(id: number): boolean {
  return deletedIds.has(id)
}

// Folder removals, as `folder id → the mutation sequence number it landed at`.
// `fetchFolders` replaces both lists wholesale, so a snapshot that was ALREADY
// IN FLIGHT when a removal arrived would put the folder straight back on screen;
// a fetch subtracts exactly the ids removed AFTER it requested its snapshot.
//
// Scoped by sequence rather than kept as a permanent tombstone (the way
// `deletedIds` is for conversations) because folder ids ARE reused: a row is
// revived by path — `folder_service::add_folder` clears `deleted_at` on the same
// row — so a task retried after its worktree was cleaned re-creates that exact
// folder id. A LATER fetch must therefore be trusted verbatim; it may be the
// only place a revive is ever learned, since the reconnect refetch exists
// precisely to reconcile events dropped while the socket was down.
const removedFolderSeq = new Map<number, number>()
let folderMutationSeq = 0

/** True when `folderId` was removed after a snapshot requested at `seq`. */
function removedSince(folderId: number, seq: number): boolean {
  const at = removedFolderSeq.get(folderId)
  return at !== undefined && at > seq
}

function forgetRemovedFolder(folderId: number): void {
  // The folder exists again, so no snapshot should be filtered on its account.
  removedFolderSeq.delete(folderId)
}

function rememberRemovedFolder(folderId: number): void {
  folderMutationSeq += 1
  removedFolderSeq.set(folderId, folderMutationSeq)
  if (removedFolderSeq.size > DELETED_TOMBSTONE_CAP) {
    // FIFO eviction — Map preserves insertion order. Evicting the oldest is
    // safe: an old entry can only ever fail the `removedSince` test anyway.
    const oldest = removedFolderSeq.keys().next().value
    if (oldest !== undefined) removedFolderSeq.delete(oldest)
  }
}

// Folder upserts, stamped on the same sequence for the opposite reason: a
// snapshot already in flight when a folder was opened does not list it, and
// replacing both lists with that snapshot would take the folder off screen until
// the next refetch. Only a folder MISSING from the snapshot is put back; one it
// does list keeps the snapshot's row.
const upsertedFolderSeq = new Map<number, number>()

function rememberUpsertedFolder(folderId: number): void {
  folderMutationSeq += 1
  // Re-inserted, so the eviction below drops the least recently upserted.
  upsertedFolderSeq.delete(folderId)
  upsertedFolderSeq.set(folderId, folderMutationSeq)
  if (upsertedFolderSeq.size > DELETED_TOMBSTONE_CAP) {
    const oldest = upsertedFolderSeq.keys().next().value
    if (oldest !== undefined) upsertedFolderSeq.delete(oldest)
  }
}

/**
 * `snapshot` (requested at `seq`) plus the folders of `current` upserted since
 * then that it lacks. A folder removed or closed after its upsert has already
 * left `current`, so it is not brought back.
 */
function withFoldersUpsertedSince(
  snapshot: FolderDetail[],
  current: FolderDetail[],
  seq: number
): FolderDetail[] {
  const missing = current.filter(
    (f) =>
      (upsertedFolderSeq.get(f.id) ?? 0) > seq &&
      !snapshot.some((s) => s.id === f.id)
  )
  return missing.length === 0 ? snapshot : [...snapshot, ...missing]
}

// Group deletions, stamped the same way and for the same reason: `fetchFolders`
// replaces `folderGroups` wholesale, so a snapshot already in flight when a
// delete landed would put the band straight back on screen — and nothing would
// take it down again, because the `deleted` broadcast has already been applied
// and no-ops the second time. Folders pointing at a filtered-out group fall back
// to the top level on their own (`buildSidebarLayout` treats an unknown
// `group_id` as ungrouped), so filtering the group list is the whole fix.
const deletedGroupSeq = new Map<number, number>()

// In-flight and failed on-demand `getFolder(folderId)` lookups for
// `ensureFolderLoaded`.
const folderLoadInFlight = new Map<
  number,
  { token: symbol; promise: Promise<FolderDetail | null> }
>()
const missingFolderIds = new Set<number>()

function rememberMissingFolder(folderId: number): void {
  missingFolderIds.add(folderId)
  if (missingFolderIds.size > DELETED_TOMBSTONE_CAP) {
    const oldest = missingFolderIds.values().next().value
    if (oldest !== undefined) missingFolderIds.delete(oldest)
  }
}

function sameFolderDetail(a: FolderDetail, b: FolderDetail): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.path === b.path &&
    a.git_branch === b.git_branch &&
    a.default_agent_type === b.default_agent_type &&
    a.last_opened_at === b.last_opened_at &&
    a.sort_order === b.sort_order &&
    a.color === b.color &&
    a.parent_id === b.parent_id &&
    a.kind === b.kind &&
    a.alias === b.alias &&
    a.group_id === b.group_id
  )
}

/** True when `groupId` was deleted after a snapshot requested at `seq`. */
function groupDeletedSince(groupId: number, seq: number): boolean {
  const at = deletedGroupSeq.get(groupId)
  return at !== undefined && at > seq
}

function rememberDeletedGroup(groupId: number): void {
  folderMutationSeq += 1
  deletedGroupSeq.set(groupId, folderMutationSeq)
  if (deletedGroupSeq.size > DELETED_TOMBSTONE_CAP) {
    const oldest = deletedGroupSeq.keys().next().value
    if (oldest !== undefined) deletedGroupSeq.delete(oldest)
  }
}

function forgetDeletedGroup(groupId: number): void {
  // A group with this id exists again, so no snapshot should be filtered on its
  // account. (Group ids come from an AUTOINCREMENT column and so are not reused
  // in practice; this keeps the map honest anyway, and bounded.)
  deletedGroupSeq.delete(groupId)
}

// Monotonic id per `fetchFolders` call, so an older snapshot can never land on
// top of a newer one. Every drag now ends in a `layout` nudge that triggers a
// refetch, so two fetches are routinely in flight at once and out-of-order
// completion would leave the sidebar showing the second-to-last order.
let folderFetchSeq = 0
let lastAppliedFolderFetch = 0

/**
 * Folders whose on-demand HEAD read is in flight (see `ensureGitHead`), each
 * stamped with a token identifying the read that owns the slot. A canvas board
 * mounts one branch chip per card, so without this the same folder would be
 * asked N times in the same frame.
 *
 * A token rather than a bare id because a folder row can be removed and revived
 * under the SAME id — a retried task re-creating its worktree does exactly that
 * (see `upsertFolder`). `removedFolderSeq` cannot tell the two incarnations
 * apart, since `upsertFolder` forgets the tombstone the moment the row is back.
 * `applyFolderRemove` drops the slot, so the revived folder is free to ask
 * again, and the older read recognises that it no longer owns the slot and
 * discards its answer instead of writing the departed directory's branch onto
 * the new one.
 */
const gitHeadInFlight = new Map<number, symbol>()

/**
 * Undo an optimistic folder/group mutation whose request failed, then re-read
 * from the server.
 *
 * The restore alone is not enough. It reinstates a snapshot captured before the
 * request, so anything that landed WHILE the request was in flight — a peer's
 * layout change, another window's rename — is erased along with our own failed
 * write. The refetch is what converges: it is ordered against every other fetch
 * by `folderFetchSeq`, so whatever the server actually holds wins. The restore
 * still happens first so the sidebar snaps back immediately instead of sitting
 * on a lie for a round trip.
 */
function rollbackAndResync(
  set: (partial: Partial<AppWorkspaceStoreState>) => void,
  get: () => AppWorkspaceStoreState,
  restore: Partial<AppWorkspaceStoreState>
): void {
  set(restore)
  void get().fetchFolders()
}

export const useAppWorkspaceStore = create<AppWorkspaceStoreState>()(
  (set, get) => ({
    folders: [],
    allFolders: [],
    folderGroups: [],
    foldersHydrated: false,
    foldersLoading: true,

    conversations: [],
    conversationsLoading: true,
    conversationsHydrated: false,
    conversationsError: null,
    parentByConversationId: new Map(),

    branches: new Map(),
    gitHeads: new Map(),
    stats: null,
    activeFolderId: null,

    restoreLists: ({ conversations, folders, allFolders }) => {
      const state = get()
      if (!state.conversationsHydrated && state.conversations.length === 0) {
        set(withConversations(conversations))
      }
      if (!state.foldersHydrated && state.allFolders.length === 0) {
        set({ folders, allFolders })
      }
    },

    fetchFolders: async () => {
      set({ foldersLoading: true })
      // Stamped BEFORE the requests go out: anything removed from here on is
      // newer than the snapshot they return.
      const seqAtRequest = folderMutationSeq
      const fetchId = ++folderFetchSeq
      try {
        const [openRaw, allRaw, groups] = await Promise.all([
          listOpenFolderDetails(),
          listAllFolderDetails(),
          // Fetched in the SAME round trip as the folders: a snapshot where one
          // has landed and the other hasn't renders a group with no members (or
          // members whose group is unknown, which fall back to the top level and
          // visibly jump once the other arrives).
          listFolderGroups(),
        ])
        // Both lists are replaced wholesale, so a snapshot that predates a
        // removal would resurrect the folder. Subtract only what was removed
        // AFTER this snapshot was requested — an earlier removal is already
        // reflected in it, and if that row was since revived the snapshot is
        // the truth (this is how a revive during a disconnect is learned).
        // A snapshot older than one already applied is thrown away wholesale
        // rather than merged: it is not "extra information", it is a strictly
        // earlier view of the same three lists, and applying it would undo the
        // newer one.
        if (fetchId < lastAppliedFolderFetch) return
        lastAppliedFolderFetch = fetchId
        missingFolderIds.clear()
        const live = (list: FolderDetail[]) =>
          removedFolderSeq.size === 0
            ? list
            : list.filter((f) => !removedSince(f.id, seqAtRequest))
        const openList = withFoldersUpsertedSince(
          live(openRaw),
          get().folders,
          seqAtRequest
        )
        const allList = withFoldersUpsertedSince(
          live(allRaw),
          get().allFolders,
          seqAtRequest
        )
        // Same subtraction for groups deleted after this snapshot was requested.
        const groupList =
          deletedGroupSeq.size === 0
            ? groups
            : groups.filter((g) => !groupDeletedSince(g.id, seqAtRequest))
        const branches = new Map(get().branches)
        for (const f of allList) {
          if (!branches.has(f.id)) {
            branches.set(f.id, f.git_branch ?? null)
          }
        }
        set({
          folders: openList,
          allFolders: allList,
          folderGroups: groupList,
          branches,
          foldersHydrated: true,
        })
      } catch (err) {
        console.error("[AppWorkspace] fetchFolders failed:", err)
      } finally {
        set({ foldersLoading: false })
      }
    },

    refreshConversations: async () => {
      const created = new Set<number>()
      createdDuringRefresh = created
      set({ conversationsLoading: true })
      const seqAtRequest = parentMutationSeq
      const uncheckedSeqAtRequest = getUncheckedStatusMutationSeq()
      try {
        let rawList = await listAllConversations()
        if (createdDuringRefresh !== created) return
        if (created.size > 0) {
          const held = new Map(
            get()
              .conversations.filter((c) => created.has(c.id))
              .map((c) => [c.id, c])
          )
          rawList = rawList.map((row) => {
            const newer = held.get(row.id)
            held.delete(row.id)
            return newer ?? row
          })
          rawList.unshift(...held.values())
        }
        const prevParents = get().parentByConversationId
        let nextParents = prevParents
        const liveRootIds = new Set<number>()
        const liveRootsWithChildren = new Set<number>()
        for (const c of rawList) {
          if (deletedIds.has(c.id)) continue
          // A child re-attached AFTER `listAllConversations()` started stays a
          // child; otherwise the snapshot is authoritative for root promotion.
          if (
            prevParents.has(c.id) &&
            (parentLinkSeq.get(c.id) ?? 0) > seqAtRequest
          ) {
            continue
          }
          liveRootIds.add(c.id)
          if (c.child_count > 0) liveRootsWithChildren.add(c.id)
        }
        if (prevParents.size > 0) {
          let candidate: Map<number, number> | null = null
          for (const [childId, parentId] of prevParents) {
            if ((parentLinkSeq.get(childId) ?? 0) > seqAtRequest) continue
            if (
              deletedIds.has(childId) ||
              deletedIds.has(parentId) ||
              liveRootIds.has(childId)
            ) {
              candidate = candidate ?? new Map(prevParents)
              candidate.delete(childId)
              parentLinkSeq.delete(childId)
            }
          }
          const working = candidate ?? prevParents
          for (const childId of Array.from(working.keys())) {
            if ((parentLinkSeq.get(childId) ?? 0) > seqAtRequest) continue
            if (
              resolveAncestorRootId(childId, working, liveRootsWithChildren) ===
              null
            ) {
              candidate = candidate ?? new Map(working)
              candidate.delete(childId)
              parentLinkSeq.delete(childId)
            }
          }
          if (candidate) nextParents = candidate
        }
        // Fetched before it lands: a `read` change (or an upsert) applied in
        // between may be newer than the list — read state never moves back.
        const held = new Map(get().conversations.map((c) => [c.id, c]))
        const list = rawList
          .filter((c) => !deletedIds.has(c.id) && !nextParents.has(c.id))
          .map((row) => {
            const prev = held.get(row.id)
            return prev ? withLaterReadState(prev, row) : row
          })
        useConversationUncheckedStore
          .getState()
          .observeSnapshot(list, { snapshotSeq: uncheckedSeqAtRequest })
        set({
          ...(nextParents !== prevParents
            ? { parentByConversationId: nextParents }
            : {}),
          ...withConversations(list),
          conversationsError: null,
        })
        const uncheckedIds =
          useConversationUncheckedStore.getState().uncheckedIds
        if (uncheckedIds.size > 0) {
          for (const uncheckedId of uncheckedIds) {
            if (deletedIds.has(uncheckedId) || liveRootIds.has(uncheckedId)) {
              continue
            }
            scheduleUnknownConversationMetadataFetch(uncheckedId, {
              reconcileStatus: true,
            })
          }
        }
        for (const pendingId of getPendingUnknownKindConversationIds()) {
          if (deletedIds.has(pendingId) || liveRootIds.has(pendingId)) {
            continue
          }
          scheduleUnknownConversationMetadataFetch(pendingId)
        }
        for (const runningId of getCheckableInProgressConversationIds()) {
          if (deletedIds.has(runningId) || liveRootIds.has(runningId)) {
            continue
          }
          scheduleUnknownConversationMetadataFetch(runningId, {
            reconcileStatus: true,
          })
        }
      } catch (err) {
        if (createdDuringRefresh === created) {
          set({ conversationsError: toErrorMessage(err) })
        }
      } finally {
        if (createdDuringRefresh === created) {
          createdDuringRefresh = null
          set({ conversationsLoading: false, conversationsHydrated: true })
        }
      }
    },

    getFolder: (id) => get().allFolders.find((f) => f.id === id),

    applyConversationRead: (id, readThroughAt) => {
      const prev = get().conversations
      const idx = prev.findIndex((c) => c.id === id)
      if (idx < 0) return
      const cur = prev[idx]
      // Forward only: a read change that arrives after a newer one, or after
      // a full refresh already carried it, changes nothing.
      if (cur.read_through_at != null && cur.read_through_at >= readThroughAt) {
        return
      }
      const next = prev.slice()
      next[idx] = { ...cur, read_through_at: readThroughAt }
      // In place, not a stat input: `stats` stays (see below).
      set({ conversations: next })
    },

    updateConversationLocal: (id, patch) => {
      const prev = get().conversations
      const idx = prev.findIndex((c) => c.id === id)
      const prevConv = idx >= 0 ? prev[idx] : undefined
      if (patch.status !== undefined) {
        useConversationUncheckedStore
          .getState()
          .observeStatusTransition(id, patch.status, {
            kindHint: prevConv?.kind,
            previousStatus: prevConv?.status,
            isKnownRoot: idx >= 0,
          })
      }
      const bumpUpdatedAt = !("pinned_at" in patch) && !("tag_ids" in patch)
      if (idx < 0) {
        // When a known sub-session gets an optimistic status/title bump, advance
        // its live root ancestor's `tree_updated_at` immediately while keeping
        // `stats` referentially identical; truly unknown ids remain a pure no-op.
        const parentMap = get().parentByConversationId
        if (!bumpUpdatedAt || !parentMap.has(id)) return
        const rootId = resolveAncestorRootId(
          id,
          parentMap,
          new Set(prev.map((c) => c.id))
        )
        if (rootId === null) return
        const rootIdx = prev.findIndex((c) => c.id === rootId)
        if (rootIdx < 0) return
        const nowIso = new Date().toISOString()
        const root = prev[rootIdx]
        const prevEffective = Date.parse(
          root.tree_updated_at ?? root.updated_at
        )
        if (
          !Number.isNaN(prevEffective) &&
          prevEffective >= Date.parse(nowIso)
        ) {
          return
        }
        const next = prev.slice()
        next[rootIdx] = { ...root, tree_updated_at: nowIso }
        set({ conversations: next, stats: get().stats })
        return
      }
      const next = prev.slice()
      // A pin toggle is a view preference, not activity — mirror the backend
      // (`update_pin`) and leave `updated_at` untouched so an updated-sorted
      // folder doesn't briefly float the row. Tagging is the same kind of
      // edit (the backend never touches the row for it). Status/title patches
      // still bump.
      const nowIso = bumpUpdatedAt ? new Date().toISOString() : null
      const existingTreeTs =
        nowIso && next[idx].tree_updated_at
          ? Date.parse(next[idx].tree_updated_at!)
          : 0
      const keepNewerTreeUpdatedAt =
        nowIso != null &&
        existingTreeTs > Date.parse(nowIso) &&
        !Number.isNaN(existingTreeTs)
      // How the last turn ended goes with the status it was told with. The row
      // that says a turn failed comes ahead of its status, which then changes
      // nothing here.
      const statusChanges =
        patch.status !== undefined && patch.status !== next[idx].status
      next[idx] = {
        ...next[idx],
        ...patch,
        ...(statusChanges ? { turn_failed: false } : {}),
        ...(nowIso != null
          ? {
              updated_at: nowIso,
              tree_updated_at: keepNewerTreeUpdatedAt
                ? next[idx].tree_updated_at
                : undefined,
            }
          : {}),
      }
      // `stats` (computeStats) depends ONLY on the conversation count and each
      // row's agent_type/message_count. This path replaces a row IN PLACE (count
      // never changes), and the patch type is restricted to status/title/
      // pinned_at/tag_ids — none of which is a stat input — so a patch here can
      // never move a stat.
      // Reuse the existing `stats` reference instead of recomputing O(n) and
      // minting a fresh object: otherwise every turn-boundary
      // `conversation_status_changed` tick (one per turn start/stop, per running
      // agent) would re-render every `stats` subscriber for a no-op. The
      // `statsAffecting` guard keeps this self-correcting if the patch type is
      // ever widened to include a stat input (it recomputes then); today it is
      // always false, i.e. always reuse.
      const statsAffecting = "message_count" in patch || "agent_type" in patch
      set(
        statsAffecting
          ? withConversations(next)
          : { conversations: next, stats: get().stats }
      )
    },

    // Insert-or-replace a conversation by id (create + field updates). Root-only:
    // children (parent_id set) — delegation sub-sessions and ask conversations
    // — are not root rows; `useSubsessionSync` nests them under their parent.
    // New rows prepend (most-recent-first); existing rows replace in place to
    // keep their position.
    applyConversationUpsert: (summary) => {
      if (deletedIds.has(summary.id)) return
      const prevRoot = get().conversations.find((c) => c.id === summary.id)
      useConversationUncheckedStore
        .getState()
        .observeConversationUpsert(summary, prevRoot?.status)
      if (summary.parent_id != null) {
        resolvedNonChildIds.delete(summary.id)
        const prevParents = get().parentByConversationId
        let nextParents = prevParents
        if (prevParents.get(summary.id) !== summary.parent_id) {
          nextParents = new Map(prevParents)
          nextParents.set(summary.id, summary.parent_id)
        }
        stampParentLinkMutation(summary.id, nextParents)
        const prev = get().conversations
        let nextConvs = prev.some((c) => c.id === summary.id)
          ? prev.filter((c) => c.id !== summary.id)
          : prev
        const rootId = resolveAncestorRootId(
          summary.id,
          nextParents,
          new Set(nextConvs.map((c) => c.id))
        )
        if (rootId === null && summary.kind !== "delegate") {
          scheduleUnknownConversationMetadataFetch(summary.id)
        }
        const childStamp = summary.tree_updated_at ?? summary.updated_at
        const childTs = Date.parse(childStamp)
        let bumpedRootOnly = false
        if (rootId !== null && !Number.isNaN(childTs)) {
          const rootIdx = nextConvs.findIndex((c) => c.id === rootId)
          if (rootIdx >= 0) {
            const root = nextConvs[rootIdx]
            const rootTs = Date.parse(root.tree_updated_at ?? root.updated_at)
            if (Number.isNaN(rootTs) || childTs > rootTs) {
              const copy = nextConvs.slice()
              copy[rootIdx] = { ...root, tree_updated_at: childStamp }
              bumpedRootOnly = nextConvs === prev
              nextConvs = copy
            }
          }
        }
        if (nextConvs !== prev || nextParents !== prevParents) {
          set({
            ...(nextParents !== prevParents
              ? { parentByConversationId: nextParents }
              : {}),
            ...(nextConvs !== prev
              ? bumpedRootOnly
                ? { conversations: nextConvs, stats: get().stats }
                : withConversations(nextConvs)
              : {}),
          })
        }
        return
      }
      const prevParents = get().parentByConversationId
      let parentPatch: Partial<AppWorkspaceStoreState> | undefined
      if (prevParents.has(summary.id)) {
        const nextParents = new Map(prevParents)
        nextParents.delete(summary.id)
        stampParentLinkMutation(summary.id, nextParents)
        parentPatch = { parentByConversationId: nextParents }
      }
      // The personal agent's own sessions live on its page, never in the
      // sidebar (the backend's list leaves them out too).
      if (summary.kind === "personal") {
        if (parentPatch) set(parentPatch)
        return
      }
      const prev = get().conversations
      const idx = prev.findIndex((c) => c.id === summary.id)
      if (idx < 0) {
        set({ ...parentPatch, ...withConversations([summary, ...prev]) })
        return
      }
      const next = prev.slice()
      // Fetched when it was emitted, so it may be older than a `read` change
      // already applied: read state never moves back.
      next[idx] = withLaterReadState(prev[idx], summary)
      set({ ...parentPatch, ...withConversations(next) })
    },

    // Remove a conversation by id. Idempotent: an unknown id leaves state
    // untouched (no re-render; keeps `stats` stable).
    applyConversationRemove: (id) => {
      useConversationUncheckedStore.getState().observeConversationRemoved(id)
      // The single funnel for "this conversation is gone": the backend
      // broadcasts Deleted to every client including the one that asked, so
      // this covers a local delete, another window's, and a partially-failed
      // bulk delete (each success emits on its own). Reaching into the
      // closed-tab stack here is what stops `reopen_last_closed_tab` from
      // restoring a conversation that was closed BEFORE it was deleted — the
      // close-time opt-out only sees tabs that are still open.
      forgetClosedConversation(id)
      forgetPrompts(id)
      deletedIds.add(id)
      if (deletedIds.size > DELETED_TOMBSTONE_CAP) {
        // FIFO eviction — Set preserves insertion order.
        const oldest = deletedIds.values().next().value
        if (oldest !== undefined) deletedIds.delete(oldest)
      }
      const prevParents = get().parentByConversationId
      let nextParents: Map<number, number> | null = null
      if (prevParents.has(id)) {
        nextParents = new Map(prevParents)
        nextParents.delete(id)
        stampParentLinkMutation(id, nextParents)
      }
      const prev = get().conversations
      const idx = prev.findIndex((c) => c.id === id)
      if (idx < 0) {
        if (nextParents) set({ parentByConversationId: nextParents })
        return
      }
      const next = prev.slice()
      next.splice(idx, 1)
      set({
        ...(nextParents ? { parentByConversationId: nextParents } : {}),
        ...withConversations(next),
      })
    },

    recordConversationParents: (summaries, reconcileParent) => {
      if (summaries.length === 0 && !reconcileParent) return
      const prevParents = get().parentByConversationId
      let nextParents: Map<number, number> | null = null
      if (reconcileParent && prevParents.size > 0) {
        const liveChildIds = new Set(
          summaries
            .filter((s) => !deletedIds.has(s.id) && s.parent_id != null)
            .map((s) => s.id)
        )
        const dropped = new Set<number>()
        for (const [childId, pid] of prevParents) {
          if (
            pid === reconcileParent.parentId &&
            !liveChildIds.has(childId) &&
            (parentLinkSeq.get(childId) ?? 0) <= reconcileParent.seqAtRequest
          ) {
            nextParents = nextParents ?? new Map(prevParents)
            nextParents.delete(childId)
            parentLinkSeq.delete(childId)
            dropped.add(childId)
          }
        }
        if (dropped.size > 0 && nextParents) {
          let progressed = true
          while (progressed) {
            progressed = false
            for (const [cid, pid] of Array.from(nextParents.entries())) {
              if (
                dropped.has(pid) &&
                (parentLinkSeq.get(cid) ?? 0) <= reconcileParent.seqAtRequest
              ) {
                nextParents.delete(cid)
                parentLinkSeq.delete(cid)
                dropped.add(cid)
                progressed = true
              }
            }
          }
        }
      }
      for (const s of summaries) {
        if (deletedIds.has(s.id)) continue
        if (
          reconcileParent &&
          (parentLinkSeq.get(s.id) ?? 0) > reconcileParent.seqAtRequest
        ) {
          continue
        }
        if (s.parent_id != null) {
          if ((nextParents ?? prevParents).get(s.id) !== s.parent_id) {
            nextParents = nextParents ?? new Map(prevParents)
            nextParents.set(s.id, s.parent_id)
          }
          if (!reconcileParent) {
            stampParentLinkMutation(s.id, nextParents ?? prevParents)
          } else if (!parentLinkSeq.has(s.id)) {
            parentLinkSeq.set(s.id, reconcileParent.seqAtRequest)
          }
        } else if ((nextParents ?? prevParents).has(s.id)) {
          nextParents = nextParents ?? new Map(prevParents)
          nextParents.delete(s.id)
          if (!reconcileParent) {
            stampParentLinkMutation(s.id, nextParents)
          }
        }
      }
      if (nextParents) set({ parentByConversationId: nextParents })
    },

    ensureConversationParentKnown: (id) => {
      scheduleUnknownConversationMetadataFetch(id)
    },

    getParentMutationSeq: () => parentMutationSeq,

    wasParentMutatedSince: (id, seq) => (parentLinkSeq.get(id) ?? 0) > seq,

    getBranch: (folderId) => get().branches.get(folderId),

    setBranch: (folderId, branch) => {
      const next = new Map(get().branches)
      next.set(folderId, branch)
      set({ branches: next })
    },

    applyGitHead: (folderId, head) => {
      const { branches, gitHeads } = get()
      const patch: Partial<AppWorkspaceStoreState> = {}
      // `branches` stays the display branch name (null when detached or
      // non-repo) — unchanged contract for tab-bar/context-bar consumers.
      if (branches.get(folderId) !== head.branch) {
        const next = new Map(branches)
        next.set(folderId, head.branch)
        patch.branches = next
      }
      const existing = gitHeads.get(folderId)
      if (
        !existing ||
        existing.is_repo !== head.is_repo ||
        existing.branch !== head.branch ||
        existing.detached !== head.detached ||
        existing.short_sha !== head.short_sha
      ) {
        const next = new Map(gitHeads)
        next.set(folderId, head)
        patch.gitHeads = next
      }
      if (Object.keys(patch).length > 0) set(patch)
    },

    ensureGitHead: (folderId, path) => {
      if (!path) return
      // Already resolved, or someone else is already asking. `gitHeads` is the
      // authority here rather than `branches`: `branches` is pre-seeded from the
      // folder row's `git_branch` (always null today) for EVERY folder, so it
      // can never answer "do we know this folder's HEAD?".
      if (get().gitHeads.has(folderId)) return
      if (gitHeadInFlight.has(folderId)) return
      const token = Symbol(folderId)
      gitHeadInFlight.set(folderId, token)
      void getGitHead(path)
        .then((head) => {
          // Only if this read still owns the slot. A folder removed (and maybe
          // revived under the same id) while we were waiting has had the slot
          // dropped by `applyFolderRemove`, and the answer we are holding is
          // about the directory that used to be there.
          if (gitHeadInFlight.get(folderId) !== token) return
          get().applyGitHead(folderId, head)
        })
        .catch((err) => {
          console.error("[AppWorkspace] ensureGitHead failed:", err)
        })
        .finally(() => {
          // Released on failure too, so a folder that was mid-clone (or briefly
          // unreachable) can be asked again on the next mount instead of being
          // stuck reading "no branch" for the rest of the session. Only ever OUR
          // slot: a newer read for a revived id owns it now and must not have it
          // cleared out from under it.
          if (gitHeadInFlight.get(folderId) === token) {
            gitHeadInFlight.delete(folderId)
          }
        })
    },

    upsertFolder: (detail) => {
      // The folder exists again (a retried task re-creating its worktree revives
      // the very same row/id) — drop any tombstone so refetches keep it.
      forgetRemovedFolder(detail.id)
      missingFolderIds.delete(detail.id)
      rememberUpsertedFolder(detail.id)
      const upsert = (prev: FolderDetail[]) => {
        const idx = prev.findIndex((f) => f.id === detail.id)
        if (idx >= 0) {
          const updated = [...prev]
          updated[idx] = detail
          return updated
        }
        return [...prev, detail]
      }
      const { folders, allFolders } = get()
      // Mirror the backend's list split: hidden chat folders are excluded from
      // `list_open_folder_details` (the user-facing `folders` list) but kept in
      // `list_all_folder_details` (`allFolders`, for by-id cwd / active-folder
      // lookups). Seeding a chat folder into `folders` would render a "Chat"
      // header row in the sidebar until the next refetch.
      set({
        ...(detail.kind !== "chat" && detail.kind !== "personal"
          ? { folders: upsert(folders) }
          : {}),
        allFolders: upsert(allFolders),
      })
    },

    upsertKnownFolder: (detail) => {
      forgetRemovedFolder(detail.id)
      missingFolderIds.delete(detail.id)
      rememberUpsertedFolder(detail.id)
      const { allFolders, branches } = get()
      const idx = allFolders.findIndex((f) => f.id === detail.id)
      const shouldSeedBranch =
        detail.git_branch != null && !branches.has(detail.id)
      if (idx >= 0 && sameFolderDetail(allFolders[idx], detail)) {
        if (shouldSeedBranch) {
          const nextBranches = new Map(branches)
          nextBranches.set(detail.id, detail.git_branch)
          set({ branches: nextBranches })
        }
        return
      }
      const nextAll =
        idx >= 0
          ? allFolders.map((f, i) => (i === idx ? detail : f))
          : [...allFolders, detail]
      const patch: Partial<AppWorkspaceStoreState> = { allFolders: nextAll }
      if (shouldSeedBranch) {
        const nextBranches = new Map(branches)
        nextBranches.set(detail.id, detail.git_branch)
        patch.branches = nextBranches
      }
      set(patch)
    },

    ensureFolderLoaded: (folderId) => {
      if (folderId <= 0) return Promise.resolve(null)
      const existing = get().allFolders.find((f) => f.id === folderId)
      if (existing) return Promise.resolve(existing)
      if (missingFolderIds.has(folderId)) return Promise.resolve(null)
      const inflight = folderLoadInFlight.get(folderId)
      if (inflight) return inflight.promise
      const seqAtRequest = folderMutationSeq
      const token = Symbol(folderId)
      const promise = apiGetFolder(folderId)
        .then((detail) => {
          if (
            folderLoadInFlight.get(folderId)?.token !== token ||
            removedSince(folderId, seqAtRequest)
          ) {
            return null
          }
          get().upsertKnownFolder(detail)
          return detail
        })
        .catch((err) => {
          console.error("[AppWorkspace] ensureFolderLoaded failed:", err)
          if (
            folderLoadInFlight.get(folderId)?.token === token &&
            !removedSince(folderId, seqAtRequest)
          ) {
            rememberMissingFolder(folderId)
          }
          return null
        })
        .finally(() => {
          if (folderLoadInFlight.get(folderId)?.token === token) {
            folderLoadInFlight.delete(folderId)
          }
        })
      folderLoadInFlight.set(folderId, { token, promise })
      return promise
    },

    applyFolderRemove: (folderId) => {
      // Same reasoning as `applyConversationRemove`: tabs closed while the
      // folder still existed are already on the reopen stack, and their cwd is
      // about to stop existing.
      forgetClosedTabsInFolder(folderId)
      rememberRemovedFolder(folderId)
      upsertedFolderSeq.delete(folderId)
      folderLoadInFlight.delete(folderId)
      missingFolderIds.delete(folderId)
      // Disown any on-demand HEAD read still running for this folder. Dropping
      // the slot does two things at once: the id is free to be asked about again
      // the moment it comes back (`upsertFolder` revives the very same row id
      // after a retried task re-creates its worktree), and the older read finds
      // itself no longer the owner and discards its answer instead of writing
      // the departed directory's branch onto the new one.
      gitHeadInFlight.delete(folderId)
      const { folders, allFolders, branches, gitHeads } = get()
      const patch: Partial<AppWorkspaceStoreState> = {}
      if (folders.some((f) => f.id === folderId)) {
        patch.folders = folders.filter((f) => f.id !== folderId)
      }
      if (allFolders.some((f) => f.id === folderId)) {
        patch.allFolders = allFolders.filter((f) => f.id !== folderId)
      }
      if (branches.has(folderId)) {
        const next = new Map(branches)
        next.delete(folderId)
        patch.branches = next
      }
      if (gitHeads.has(folderId)) {
        const next = new Map(gitHeads)
        next.delete(folderId)
        patch.gitHeads = next
      }
      if (Object.keys(patch).length > 0) set(patch)
    },

    openFolder: async (path) => {
      const detail = await apiOpenFolder(path)
      const { upsertFolder, setBranch, refreshConversations } = get()
      upsertFolder(detail)
      // Same null-guard as `refreshFolder` and the `folder://changed` handler:
      // `folder://changed` can arrive before this response (or the folder may
      // already be open with a live polled branch), so a null DB `git_branch`
      // must not clobber the resolved branch.
      if (detail.git_branch != null) {
        setBranch(detail.id, detail.git_branch)
      }
      void refreshConversations()
      return detail
    },

    openWorktreeFolder: async (path, sourceFolderId) => {
      const detail = await apiOpenWorktreeFolder(path, sourceFolderId)
      const { upsertFolder, setBranch, refreshConversations } = get()
      upsertFolder(detail)
      if (detail.git_branch != null) {
        setBranch(detail.id, detail.git_branch)
      }
      void refreshConversations()
      return detail
    },

    addFolderToWorkspaceById: async (folderId) => {
      const detail = await apiOpenFolderById(folderId)
      const { upsertFolder, setBranch, refreshConversations } = get()
      upsertFolder(detail)
      if (detail.git_branch != null) {
        setBranch(detail.id, detail.git_branch)
      }
      void refreshConversations()
      return detail
    },

    removeFolderFromWorkspace: async (folderId) => {
      await apiRemoveFolderFromWorkspace(folderId)
      const { folders, branches, refreshConversations } = get()
      const patch: Partial<AppWorkspaceStoreState> = {
        folders: folders.filter((f) => f.id !== folderId),
      }
      if (branches.has(folderId)) {
        const next = new Map(branches)
        next.delete(folderId)
        patch.branches = next
      }
      set(patch)
      void refreshConversations()
    },

    applySidebarLayout: async (entries) => {
      const {
        folders: prevFolders,
        allFolders: prevAllFolders,
        folderGroups: prevGroups,
      } = get()

      // Mirror the backend's per-container counter so local state matches what
      // was just written, without waiting for the `layout` broadcast to arrive.
      // Positions are 1-based there, so they are here too.
      const nextOrder = new Map<number | null, number>()
      const folderPatch = new Map<
        number,
        { sort: number; group: number | null }
      >()
      const groupPatch = new Map<number, number>()
      const seenFolders = new Set<number>()
      const seenGroups = new Set<number>()
      for (const entry of entries) {
        if (entry.kind === "group") {
          if (seenGroups.has(entry.id)) continue
          seenGroups.add(entry.id)
          const slot = (nextOrder.get(null) ?? 0) + 1
          nextOrder.set(null, slot)
          groupPatch.set(entry.id, slot)
        } else {
          if (seenFolders.has(entry.id)) continue
          seenFolders.add(entry.id)
          const container = entry.groupId ?? null
          const slot = (nextOrder.get(container) ?? 0) + 1
          nextOrder.set(container, slot)
          folderPatch.set(entry.id, { sort: slot, group: container })
        }
      }

      // Only the named rows change; everything else keeps its position, exactly
      // like the backend leaves unnamed rows alone. List ORDER is left as the
      // server returned it — the sidebar derives its own order from
      // `sort_order` / `group_id`, so re-sorting the arrays here would be a
      // second, divergent source of truth.
      const patchList = (prev: FolderDetail[]) =>
        prev.map((f) => {
          const patch = folderPatch.get(f.id)
          if (!patch) return f
          if (f.sort_order === patch.sort && f.group_id === patch.group)
            return f
          return { ...f, sort_order: patch.sort, group_id: patch.group }
        })

      set({
        folders: patchList(prevFolders),
        allFolders: patchList(prevAllFolders),
        folderGroups: prevGroups.map((g) => {
          const sort = groupPatch.get(g.id)
          if (sort === undefined || g.sort_order === sort) return g
          return { ...g, sort_order: sort }
        }),
      })

      try {
        await apiApplySidebarLayout(entries)
      } catch (err) {
        rollbackAndResync(set, get, {
          folders: prevFolders,
          allFolders: prevAllFolders,
          folderGroups: prevGroups,
        })
        throw err
      }
    },

    createFolderGroup: async (name, color) => {
      const group = await apiCreateFolderGroup(name, color)
      // A group with this id exists again, so an in-flight snapshot must no
      // longer be filtered on its account.
      forgetDeletedGroup(group.id)
      // Insert rather than refetch: the caller may immediately move a folder
      // into this group, and a group missing from local state would render that
      // folder back at the top level for a frame.
      const { folderGroups } = get()
      if (!folderGroups.some((g) => g.id === group.id)) {
        set({ folderGroups: [...folderGroups, group] })
      }
      return group
    },

    updateFolderGroup: async (groupId, patch) => {
      const prev = get().folderGroups
      const target = prev.find((g) => g.id === groupId)
      if (!target) return
      set({
        folderGroups: prev.map((g) =>
          g.id === groupId ? { ...g, ...patch } : g
        ),
      })
      try {
        await apiUpdateFolderGroup(groupId, patch)
      } catch (err) {
        rollbackAndResync(set, get, { folderGroups: prev })
        throw err
      }
    },

    deleteFolderGroup: async (groupId) => {
      const {
        folderGroups: prevGroups,
        folders: prevFolders,
        allFolders: prevAllFolders,
      } = get()
      // Members return to the top level — they are never closed or forgotten.
      // Their exact new `sort_order` comes from the server; clearing `group_id`
      // is enough for the sidebar to place them, and the `layout` broadcast
      // reconciles the positions.
      const ungroup = (list: FolderDetail[]) =>
        list.map((f) => (f.group_id === groupId ? { ...f, group_id: null } : f))
      // Stamped BEFORE the request: a `listFolderGroups` snapshot that was
      // already in flight would otherwise put this band back on screen, and the
      // `deleted` broadcast that would have taken it down has already been
      // applied (it no-ops the second time).
      rememberDeletedGroup(groupId)
      set({
        folderGroups: prevGroups.filter((g) => g.id !== groupId),
        folders: ungroup(prevFolders),
        allFolders: ungroup(prevAllFolders),
      })
      try {
        await apiDeleteFolderGroup(groupId)
      } catch (err) {
        forgetDeletedGroup(groupId)
        rollbackAndResync(set, get, {
          folderGroups: prevGroups,
          folders: prevFolders,
          allFolders: prevAllFolders,
        })
        throw err
      }
    },

    setFolderGroup: async (folderId, groupId) => {
      const { folders: prevFolders, allFolders: prevAllFolders } = get()
      const patchList = (list: FolderDetail[]) =>
        list.map((f) => (f.id === folderId ? { ...f, group_id: groupId } : f))
      set({
        folders: patchList(prevFolders),
        allFolders: patchList(prevAllFolders),
      })
      try {
        await apiSetFolderGroup(folderId, groupId)
      } catch (err) {
        rollbackAndResync(set, get, {
          folders: prevFolders,
          allFolders: prevAllFolders,
        })
        throw err
      }
    },

    applyFolderGroupChange: (change) => {
      if (change.kind === "upsert") {
        const { folderGroups } = get()
        forgetDeletedGroup(change.group.id)
        const idx = folderGroups.findIndex((g) => g.id === change.group.id)
        if (idx < 0) {
          set({ folderGroups: [...folderGroups, change.group] })
          return
        }
        const next = [...folderGroups]
        next[idx] = change.group
        set({ folderGroups: next })
        return
      }
      if (change.kind === "deleted") {
        const {
          folderGroups,
          folders: prevFolders,
          allFolders: prevAllFolders,
        } = get()
        // Stamped even when the group is already gone locally (our own echo):
        // a `listFolderGroups` snapshot from before the delete may still be in
        // flight, and this is the only record that would filter it out.
        rememberDeletedGroup(change.id)
        if (!folderGroups.some((g) => g.id === change.id)) return
        const ungroup = (list: FolderDetail[]) =>
          list.map((f) =>
            f.group_id === change.id ? { ...f, group_id: null } : f
          )
        set({
          folderGroups: folderGroups.filter((g) => g.id !== change.id),
          folders: ungroup(prevFolders),
          allFolders: ungroup(prevAllFolders),
        })
        return
      }
      // `layout`: membership/order changed somewhere. It carries no payload by
      // design, so re-read both lists.
      void get().fetchFolders()
    },

    refreshFolder: async (id) => {
      try {
        const detail = await apiGetFolder(id)
        const patchList = (prev: FolderDetail[]) => {
          const idx = prev.findIndex((f) => f.id === id)
          if (idx < 0) return prev
          const updated = [...prev]
          updated[idx] = detail
          return updated
        }
        const { folders, allFolders, branches } = get()
        const patch: Partial<AppWorkspaceStoreState> = {
          folders: patchList(folders),
          allFolders: patchList(allFolders),
        }
        // Only adopt the DB branch when the row actually carries one. A folder's
        // `git_branch` column is always null today — branch state is resolved by
        // git-head polling (`applyGitHead`) — so unconditionally writing it here
        // would clobber the polled branch name with null and make the selector
        // flash "no branch" until the next poll (up to 10s). Mirrors the same
        // null-guard the `folder://changed` handler already applies.
        if (detail.git_branch != null) {
          const nextBranches = new Map(branches)
          nextBranches.set(id, detail.git_branch)
          patch.branches = nextBranches
        }
        set(patch)
      } catch (err) {
        console.error("[AppWorkspace] refreshFolder failed:", err)
      }
    },

    setActiveFolderId: (id) => {
      if (get().activeFolderId === id) return
      set({ activeFolderId: id })
    },
  })
)

/**
 * Restore the pristine initial state (including tombstones). Used by tests, and
 * by the backend-scoped reset registry if a realm's backend identity ever
 * changes (an invariant-violating transition that does not occur today — see
 * `RemoteConnectionGate`). In normal operation the store lives for the window's
 * lifetime and is never reset.
 */
export function resetAppWorkspaceStore() {
  // NOTE: this clears state only; `fetchFolders` has no
  // backend epoch, so a pre-reset in-flight fetch could re-commit stale data. Moot
  // today (the backend-identity guard never fires); a real in-place backend switch
  // would need per-store fetch epochs. See `RemoteConnectionGate`.
  deletedIds.clear()
  queuedUnknownConversationIds.clear()
  queuedReconcileStatusIds.clear()
  resolvedNonChildIds.clear()
  unknownMetadataEpoch += 1
  createdDuringRefresh = null
  unknownMetadataFlushScheduled = false
  unknownMetadataFetchInFlight = false
  parentLinkSeq.clear()
  removedFolderSeq.clear()
  upsertedFolderSeq.clear()
  deletedGroupSeq.clear()
  folderLoadInFlight.clear()
  missingFolderIds.clear()
  gitHeadInFlight.clear()
  parentMutationSeq = 0
  folderMutationSeq = 0
  folderFetchSeq = 0
  lastAppliedFolderFetch = 0
  resetConversationUncheckedStore()
  useAppWorkspaceStore.setState(useAppWorkspaceStore.getInitialState(), true)
}

setUnknownConversationResolver(scheduleUnknownConversationMetadataFetch)

// Reset this backend-scoped store on any (currently-unreachable) in-realm
// backend switch. See `backend-scoped-store-reset.ts`.
registerBackendScopedStoreReset(resetAppWorkspaceStore)
