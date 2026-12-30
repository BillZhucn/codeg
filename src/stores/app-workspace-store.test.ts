import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
  watchConversationCreation,
} from "./app-workspace-store"
import {
  uncheckedStorageKey,
  useConversationUncheckedStore,
} from "./conversation-unchecked-store"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"

vi.mock("@/lib/api", () => ({
  getFolder: vi.fn(),
  getGitHead: vi.fn(),
  listOpenFolderDetails: vi.fn(async () => []),
  listAllFolderDetails: vi.fn(async () => []),
  listFolderGroups: vi.fn(async () => []),
  listAllConversations: vi.fn(async () => []),
  listConversationSummaries: vi.fn(async () => []),
  openFolder: vi.fn(),
  openFolderById: vi.fn(),
  openWorktreeFolder: vi.fn(),
  removeFolderFromWorkspace: vi.fn(),
  applySidebarLayout: vi.fn(),
  createFolderGroup: vi.fn(),
  updateFolderGroup: vi.fn(),
  deleteFolderGroup: vi.fn(),
  setFolderGroup: vi.fn(),
}))

const {
  getFolder,
  getGitHead,
  listAllConversations,
  listConversationSummaries,
  listAllFolderDetails,
  listOpenFolderDetails,
  listFolderGroups: readFolderGroups,
  openFolder: apiOpenFolder,
  openFolderById: apiOpenFolderById,
  openWorktreeFolder: apiOpenWorktreeFolder,
} = await import("@/lib/api")
const mockGetFolder = vi.mocked(getFolder)
const mockGetGitHead = vi.mocked(getGitHead)
const mockListAllConversations = vi.mocked(listAllConversations)
const mockSummaries = vi.mocked(listConversationSummaries)
const mockListAllFolders = vi.mocked(listAllFolderDetails)
const mockListOpenFolders = vi.mocked(listOpenFolderDetails)
const mockListFolderGroups = vi.mocked(readFolderGroups)
const mockOpenFolder = vi.mocked(apiOpenFolder)
const mockOpenFolderById = vi.mocked(apiOpenFolderById)
const mockOpenWorktreeFolder = vi.mocked(apiOpenWorktreeFolder)

function makeSummary(
  overrides: Partial<DbConversationSummary> & { id: number }
): DbConversationSummary {
  return {
    folder_id: 1,
    title: null,
    title_locked: false,
    agent_type: "claude_code",
    status: "in_progress",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    pinned_at: null,
    parent_id: null,
    parent_tool_use_id: null,
    delegation_call_id: null,
    ...overrides,
  }
}

beforeEach(() => {
  resetAppWorkspaceStore()
})

describe("draft creation reconciles only missing summaries", () => {
  beforeEach(() => {
    mockListAllConversations.mockClear()
    mockSummaries.mockClear()
  })

  it("needs no reads after regular, chat and ask events arrive", async () => {
    const store = useAppWorkspaceStore.getState()
    const regular = watchConversationCreation()
    store.applyConversationUpsert(makeSummary({ id: 1, agent_type: "codex" }))
    await regular(1)
    const chat = watchConversationCreation()
    store.applyConversationUpsert(makeSummary({ id: 2, kind: "chat" }))
    await chat(2)
    const ask = watchConversationCreation()
    store.applyConversationUpsert(
      makeSummary({
        id: 3,
        parent_id: 1,
        kind: "ask",
        agent_type: "antigravity",
      })
    )
    store.applyConversationUpsert(makeSummary({ id: 1, child_count: 1 }))
    await ask(3, 1)
    expect(mockSummaries).not.toHaveBeenCalled()
    expect(mockListAllConversations).not.toHaveBeenCalled()
    expect(
      useAppWorkspaceStore.getState().conversations.map((c) => c.id)
    ).toEqual([2, 1])
  })

  it("repairs missed ask and parent events in a single unordered batch", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(makeSummary({ id: 1 }))
    const repair = watchConversationCreation()
    mockSummaries.mockResolvedValueOnce([
      makeSummary({ id: 2, kind: "ask", parent_id: 1 }),
      makeSummary({ id: 1, child_count: 1 }),
    ])
    await repair(2, 1)
    expect(mockSummaries).toHaveBeenCalledExactlyOnceWith([1, 2], {
      fallbackToDetail: false,
    })
    expect(mockListAllConversations).not.toHaveBeenCalled()
    const state = useAppWorkspaceStore.getState()
    expect(state.parentByConversationId.get(2)).toBe(1)
    expect(state.conversations).toMatchObject([{ id: 1, child_count: 1 }])
  })

  it("preserves a newer root and deletion while repairing missed events", async () => {
    const store = useAppWorkspaceStore.getState()
    mockSummaries.mockResolvedValueOnce([makeSummary({ id: 1 })])
    const first = watchConversationCreation()(1)
    store.applyConversationUpsert(makeSummary({ id: 1, title: "newer" }))
    mockSummaries.mockResolvedValueOnce([makeSummary({ id: 2 })])
    const second = watchConversationCreation()(2)
    store.applyConversationRemove(2)
    await Promise.all([first, second])
    expect(useAppWorkspaceStore.getState().conversations).toMatchObject([
      { id: 1, title: "newer" },
    ])
  })

  it("keeps new rows and updated child counts through a stale reconnect snapshot", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(makeSummary({ id: 1 }))
    mockListAllConversations.mockResolvedValueOnce([makeSummary({ id: 1 })])
    const pending = store.refreshConversations()
    const root = watchConversationCreation()
    store.applyConversationUpsert(makeSummary({ id: 2 }))
    const ask = watchConversationCreation()
    store.applyConversationUpsert(
      makeSummary({ id: 3, kind: "ask", parent_id: 1 })
    )
    store.applyConversationUpsert(makeSummary({ id: 1, child_count: 1 }))
    await Promise.all([root(2), ask(3, 1), pending])
    expect(useAppWorkspaceStore.getState().conversations).toMatchObject([
      { id: 2 },
      { id: 1, child_count: 1 },
    ])
    expect(mockSummaries).not.toHaveBeenCalled()
  })

  it("falls back to a snapshot on older servers and ignores backend changes", async () => {
    mockSummaries.mockRejectedValueOnce(new Error("unsupported"))
    mockListAllConversations.mockResolvedValueOnce([makeSummary({ id: 1 })])
    await watchConversationCreation()(1)
    expect(mockListAllConversations).toHaveBeenCalledTimes(1)
    expect(useAppWorkspaceStore.getState().conversations[0]?.id).toBe(1)
    mockSummaries.mockResolvedValueOnce([makeSummary({ id: 2 })])
    const pending = watchConversationCreation()(2)
    resetAppWorkspaceStore()
    await pending
    expect(useAppWorkspaceStore.getState().conversations).toEqual([])
  })
})

describe("applyConversationUpsert — rows the sidebar doesn't list", () => {
  it("keeps an ask conversation out, and takes it in once unlinked", () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(makeSummary({ id: 1 }))
    store.applyConversationUpsert(
      makeSummary({ id: 2, kind: "ask", parent_id: 1 })
    )
    expect(
      useAppWorkspaceStore.getState().conversations.map((c) => c.id)
    ).toEqual([1])

    // "Convert to a normal conversation" broadcasts the row without its link.
    store.applyConversationUpsert(
      makeSummary({ id: 2, kind: "regular", parent_id: null })
    )
    expect(
      useAppWorkspaceStore.getState().conversations.map((c) => c.id)
    ).toEqual([2, 1])

    // Re-linking broadcasts the row with `parent_id` set again; it leaves the root list.
    store.applyConversationUpsert(
      makeSummary({ id: 2, kind: "ask", parent_id: 1 })
    )
    expect(
      useAppWorkspaceStore.getState().conversations.map((c) => c.id)
    ).toEqual([1])
    expect(useAppWorkspaceStore.getState().parentByConversationId.get(2)).toBe(
      1
    )
  })

  it("propagates sub-session activity timestamps and parent links to the root tree without perturbing stats", () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({
        id: 10,
        status: "pending_review",
        message_count: 5,
        updated_at: "2026-01-01T10:00:00.000Z",
      })
    )
    const statsBefore = useAppWorkspaceStore.getState().stats

    // Direct child + nested grandchild upserts advance root `tree_updated_at`.
    store.applyConversationUpsert(
      makeSummary({
        id: 11,
        kind: "delegate",
        parent_id: 10,
        updated_at: "2026-01-01T11:00:00.000Z",
      })
    )
    store.applyConversationUpsert(
      makeSummary({
        id: 12,
        kind: "delegate",
        parent_id: 11,
        updated_at: "2026-01-01T12:30:00.000Z",
      })
    )

    const afterChildUpserts = useAppWorkspaceStore.getState()
    expect(afterChildUpserts.conversations.map((c) => c.id)).toEqual([10])
    expect(afterChildUpserts.conversations[0]?.tree_updated_at).toBe(
      "2026-01-01T12:30:00.000Z"
    )
    expect(afterChildUpserts.stats).toBe(statsBefore)
    expect(afterChildUpserts.parentByConversationId.get(11)).toBe(10)
    expect(afterChildUpserts.parentByConversationId.get(12)).toBe(11)

    // Optimistic local status patch on grandchild refreshes root `tree_updated_at`.
    store.updateConversationLocal(12, { status: "completed" })
    const afterLocalChildPatch = useAppWorkspaceStore.getState()
    expect(afterLocalChildPatch.stats).toBe(statsBefore)
    expect(
      Date.parse(afterLocalChildPatch.conversations[0]?.tree_updated_at ?? "")
    ).toBeGreaterThan(Date.parse("2026-01-01T12:30:00.000Z"))

    // Deleting intermediate parent 11 severs the chain so orphaned 12 stops routing to 10.
    store.applyConversationRemove(11)
    expect(useAppWorkspaceStore.getState().parentByConversationId.has(11)).toBe(
      false
    )
    const rootBeforeOrphanPatch =
      useAppWorkspaceStore.getState().conversations[0]?.tree_updated_at
    store.applyConversationUpsert(
      makeSummary({
        id: 12,
        kind: "delegate",
        parent_id: 11,
        updated_at: "2099-01-01T00:00:00.000Z",
      })
    )
    expect(
      useAppWorkspaceStore.getState().conversations[0]?.tree_updated_at
    ).toBe(rootBeforeOrphanPatch)
  })

  it("reconciles detached and stale parent links on refreshConversations while preserving mid-flight child upserts", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(makeSummary({ id: 1, child_count: 2 }))
    store.applyConversationUpsert(
      makeSummary({ id: 2, kind: "ask", parent_id: 1 })
    )
    store.applyConversationUpsert(
      makeSummary({ id: 3, kind: "delegate", parent_id: 1 })
    )
    store.applyConversationUpsert(makeSummary({ id: 4, child_count: 1 }))
    store.applyConversationUpsert(
      makeSummary({ id: 5, kind: "ask", parent_id: 4 })
    )

    let resolveRefresh!: (items: DbConversationSummary[]) => void
    mockListAllConversations.mockImplementationOnce(
      () =>
        new Promise<DbConversationSummary[]>((resolve) => {
          resolveRefresh = resolve
        })
    )

    const refreshPromise = store.refreshConversations()
    // Mid-flight child upsert arrives after refresh started.
    store.applyConversationUpsert(
      makeSummary({ id: 6, kind: "delegate", parent_id: 4 })
    )

    // Snapshot reflects: ask 2 detached into a root (`parent_id: null`), root 1
    // still has child 3 (`child_count: 1`), and root 4's pre-refresh child 5 was
    // deleted (`child_count: 0` at snapshot time).
    resolveRefresh([
      makeSummary({ id: 1, child_count: 1 }),
      makeSummary({ id: 2, kind: "regular", parent_id: null, child_count: 0 }),
      makeSummary({ id: 4, child_count: 0 }),
    ])
    await refreshPromise

    const after = useAppWorkspaceStore.getState()
    expect(after.conversations.map((c) => c.id)).toEqual([1, 2, 4])
    // Detached ask 2 is cleared from parentByConversationId; surviving child 3
    // and mid-flight child 6 stay linked; deleted pre-refresh child 5 is pruned.
    expect(after.parentByConversationId.has(2)).toBe(false)
    expect(after.parentByConversationId.get(3)).toBe(1)
    expect(after.parentByConversationId.has(5)).toBe(false)
    expect(after.parentByConversationId.get(6)).toBe(4)

    // A stale per-parent child snapshot requested before an ask was detached
    // and reattached under a different parent must not overwrite the newer link.
    const seqBeforeMove = store.getParentMutationSeq()
    store.applyConversationUpsert(
      makeSummary({ id: 3, kind: "regular", parent_id: null })
    )
    store.applyConversationUpsert(
      makeSummary({ id: 3, kind: "ask", parent_id: 4 })
    )
    store.recordConversationParents([{ id: 3, parent_id: 1 }], {
      parentId: 1,
      seqAtRequest: seqBeforeMove,
    })
    expect(useAppWorkspaceStore.getState().parentByConversationId.get(3)).toBe(
      4
    )
  })
})

describe("read state", () => {
  const row = (id: number) =>
    useAppWorkspaceStore.getState().conversations.find((c) => c.id === id)

  it("moves the watermark forward only, without touching updated_at", () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({ id: 1, turn_ended_at: 20, read_through_at: null })
    )
    const before = useAppWorkspaceStore.getState().conversations
    store.applyConversationRead(1, 20)
    expect(row(1)?.read_through_at).toBe(20)
    expect(row(1)?.updated_at).toBe("2026-01-01T00:00:00.000Z")
    const after = useAppWorkspaceStore.getState().conversations
    expect(after).not.toBe(before)
    store.applyConversationRead(1, 10)
    expect(useAppWorkspaceStore.getState().conversations).toBe(after)
    store.applyConversationRead(99, 10)
    expect(useAppWorkspaceStore.getState().conversations).toBe(after)
  })

  it("keeps a refresh fetched before a read from undoing it", async () => {
    const api = await import("@/lib/api")
    let answer!: (rows: DbConversationSummary[]) => void
    vi.mocked(api.listAllConversations).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    )
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({ id: 1, turn_ended_at: 20, read_through_at: null })
    )
    const refreshing = store.refreshConversations()
    store.applyConversationRead(1, 20)
    answer([
      makeSummary({ id: 1, turn_ended_at: 20, read_through_at: null }),
      makeSummary({ id: 2, turn_ended_at: 5, read_through_at: null }),
    ])
    await refreshing
    expect(row(1)).toMatchObject({ read_through_at: 20 })
    expect(row(2)).toMatchObject({ turn_ended_at: 5, read_through_at: null })
  })

  it("keeps an upsert fetched before a read from undoing it", () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({ id: 1, turn_ended_at: 20, read_through_at: null })
    )
    store.applyConversationRead(1, 20)
    store.applyConversationUpsert(
      makeSummary({
        id: 1,
        title: "renamed",
        turn_ended_at: 20,
        read_through_at: null,
      })
    )
    expect(row(1)).toMatchObject({ title: "renamed", read_through_at: 20 })
    // A newer turn still comes through.
    store.applyConversationUpsert(
      makeSummary({ id: 1, turn_ended_at: 30, read_through_at: 20 })
    )
    expect(row(1)).toMatchObject({ turn_ended_at: 30, read_through_at: 20 })
  })
})

describe("updateConversationLocal — stats reference stability", () => {
  function seedTwo() {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(makeSummary({ id: 1, message_count: 3 }))
    store.applyConversationUpsert(makeSummary({ id: 2, message_count: 4 }))
  }

  it("reuses the stats reference on a status patch (no stat can change)", () => {
    seedTwo()
    const before = useAppWorkspaceStore.getState()
    const statsBefore = before.stats
    const conversationsBefore = before.conversations

    useAppWorkspaceStore
      .getState()
      .updateConversationLocal(1, { status: "pending_review" })

    const after = useAppWorkspaceStore.getState()
    // The regression guard: a turn-boundary status flip must NOT mint a fresh
    // `stats` object (which would re-render every stats subscriber for a no-op).
    expect(after.stats).toBe(statsBefore)
    // But the row's data genuinely changed, so `conversations` gets a new ref
    // (sidebar consumers must see the status update).
    expect(after.conversations).not.toBe(conversationsBefore)
    expect(after.conversations.find((c) => c.id === 1)?.status).toBe(
      "pending_review"
    )
  })

  it("reuses the stats reference on a title patch", () => {
    seedTwo()
    const statsBefore = useAppWorkspaceStore.getState().stats

    useAppWorkspaceStore
      .getState()
      .updateConversationLocal(2, { title: "Renamed" })

    const after = useAppWorkspaceStore.getState()
    expect(after.stats).toBe(statsBefore)
    expect(after.conversations.find((c) => c.id === 2)?.title).toBe("Renamed")
  })

  it("forgets that the last turn failed once the status moves on", () => {
    const store = useAppWorkspaceStore.getState()
    const failed = () =>
      useAppWorkspaceStore.getState().conversations[0].turn_failed
    store.applyConversationUpsert(
      makeSummary({ id: 1, status: "cancelled", turn_failed: true })
    )
    // The event behind the row that told it, and an edit of something else.
    store.updateConversationLocal(1, { status: "cancelled" })
    store.updateConversationLocal(1, { title: "Renamed" })
    expect(failed()).toBe(true)

    store.updateConversationLocal(1, { status: "in_progress" })
    expect(failed()).toBe(false)
    store.updateConversationLocal(1, { status: "cancelled" })
    expect(failed()).toBe(false)
  })

  it("leaves state untouched (stable refs) for an unknown id", () => {
    seedTwo()
    const before = useAppWorkspaceStore.getState()

    before.updateConversationLocal(999, { status: "cancelled" })

    const after = useAppWorkspaceStore.getState()
    expect(after.stats).toBe(before.stats)
    expect(after.conversations).toBe(before.conversations)
  })

  it("still tracks stats when message_count actually changes (via upsert)", () => {
    seedTwo()
    // total_messages = 3 + 4
    expect(useAppWorkspaceStore.getState().stats?.total_messages).toBe(7)

    // A real message_count change flows through applyConversationUpsert (whose
    // recompute we intentionally left intact), so stats update as before.
    useAppWorkspaceStore
      .getState()
      .applyConversationUpsert(makeSummary({ id: 1, message_count: 10 }))

    expect(useAppWorkspaceStore.getState().stats?.total_messages).toBe(14)
  })
})

function makeFolder(
  overrides: Partial<FolderDetail> & { id: number }
): FolderDetail {
  return {
    name: "repo",
    path: "/tmp/repo",
    git_branch: null,
    default_agent_type: null,
    last_opened_at: "2026-01-01T00:00:00.000Z",
    sort_order: 1,
    color: "#000000",
    parent_id: null,
    kind: "regular",
    alias: null,
    group_id: null,
    ...overrides,
  }
}

describe("fetchFolders — offline hydration safety", () => {
  let errors: MockInstance

  beforeEach(() => {
    mockListOpenFolders.mockReset().mockResolvedValue([])
    mockListAllFolders.mockReset().mockResolvedValue([])
    mockListFolderGroups.mockReset().mockResolvedValue([])
    errors = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => errors.mockRestore())

  it.each(["open", "all", "groups"] as const)(
    "keeps folders unknown when the initial %s read fails, then hydrates on recovery",
    async (failedRead) => {
      const reads = {
        open: mockListOpenFolders,
        all: mockListAllFolders,
        groups: mockListFolderGroups,
      }
      reads[failedRead].mockRejectedValueOnce(new Error("remote offline"))

      await useAppWorkspaceStore.getState().fetchFolders()

      // TabProvider gates orphan-draft pruning on foldersHydrated. A failed
      // snapshot must keep that gate closed, even though loading has settled.
      expect(useAppWorkspaceStore.getState()).toMatchObject({
        foldersLoading: false,
        foldersHydrated: false,
        allFolders: [],
      })

      const folder = makeFolder({ id: 1 })
      mockListOpenFolders.mockResolvedValueOnce([folder])
      mockListAllFolders.mockResolvedValueOnce([folder])
      await useAppWorkspaceStore.getState().fetchFolders()

      expect(useAppWorkspaceStore.getState()).toMatchObject({
        foldersLoading: false,
        foldersHydrated: true,
        folders: [folder],
        allFolders: [folder],
      })
    }
  )

  it("keeps the last authoritative snapshot hydrated when a refresh fails", async () => {
    const folder = makeFolder({ id: 1 })
    mockListOpenFolders.mockResolvedValueOnce([folder])
    mockListAllFolders.mockResolvedValueOnce([folder])
    await useAppWorkspaceStore.getState().fetchFolders()
    const before = useAppWorkspaceStore.getState()

    mockListAllFolders.mockRejectedValueOnce(new Error("remote offline"))
    await useAppWorkspaceStore.getState().fetchFolders()

    const after = useAppWorkspaceStore.getState()
    expect(after.foldersLoading).toBe(false)
    expect(after.foldersHydrated).toBe(true)
    expect(after.folders).toBe(before.folders)
    expect(after.allFolders).toBe(before.allFolders)
    expect(after.folderGroups).toBe(before.folderGroups)
  })

  it("accepts a successful empty snapshot as authoritative", async () => {
    await useAppWorkspaceStore.getState().fetchFolders()

    expect(useAppWorkspaceStore.getState()).toMatchObject({
      foldersLoading: false,
      foldersHydrated: true,
      folders: [],
      allFolders: [],
    })
  })
})

describe("refreshFolder — branch null-guard", () => {
  it("keeps the poll-resolved branch when the refreshed row's git_branch is null", async () => {
    // Git-head polling has populated the display branch; the folder row's
    // `git_branch` column is null (it always is today), so the refresh must
    // leave the polled name alone.
    useAppWorkspaceStore.getState().setBranch(1, "feature/x")
    mockGetFolder.mockResolvedValue(makeFolder({ id: 1, git_branch: null }))

    await useAppWorkspaceStore.getState().refreshFolder(1)

    // Regression guard for the "no branch" flash: a null DB branch must not
    // clobber the polled name (which would blank the bottom selector until the
    // next poll, up to 10s later).
    expect(useAppWorkspaceStore.getState().branches.get(1)).toBe("feature/x")
  })

  it("adopts the refreshed branch when the row actually carries one", async () => {
    useAppWorkspaceStore.getState().setBranch(1, "old")
    mockGetFolder.mockResolvedValue(makeFolder({ id: 1, git_branch: "main" }))

    await useAppWorkspaceStore.getState().refreshFolder(1)

    expect(useAppWorkspaceStore.getState().branches.get(1)).toBe("main")
  })
})

describe("openFolder / openWorktreeFolder / addFolderToWorkspaceById — branch null-guard", () => {
  it("preserves an already-resolved branch when openFolder returns git_branch: null", async () => {
    useAppWorkspaceStore.getState().setBranch(1, "feature/live")
    mockOpenFolder.mockResolvedValue(makeFolder({ id: 1, git_branch: null }))

    await useAppWorkspaceStore.getState().openFolder("/tmp/f-1")

    expect(useAppWorkspaceStore.getState().branches.get(1)).toBe("feature/live")
  })

  it("preserves an already-resolved branch when openWorktreeFolder returns git_branch: null", async () => {
    useAppWorkspaceStore.getState().setBranch(2, "wt/branch")
    mockOpenWorktreeFolder.mockResolvedValue(
      makeFolder({ id: 2, parent_id: 1, git_branch: null })
    )

    await useAppWorkspaceStore.getState().openWorktreeFolder("/tmp/f-2", 1)

    expect(useAppWorkspaceStore.getState().branches.get(2)).toBe("wt/branch")
  })

  it("preserves an already-resolved branch when addFolderToWorkspaceById returns git_branch: null", async () => {
    useAppWorkspaceStore.getState().setBranch(3, "release/1")
    mockOpenFolderById.mockResolvedValue(
      makeFolder({ id: 3, git_branch: null })
    )

    await useAppWorkspaceStore.getState().addFolderToWorkspaceById(3)

    expect(useAppWorkspaceStore.getState().branches.get(3)).toBe("release/1")
  })

  it("adopts a non-null git_branch returned by openFolder", async () => {
    useAppWorkspaceStore.getState().setBranch(4, "old")
    mockOpenFolder.mockResolvedValue(makeFolder({ id: 4, git_branch: "main" }))

    await useAppWorkspaceStore.getState().openFolder("/tmp/f-4")

    expect(useAppWorkspaceStore.getState().branches.get(4)).toBe("main")
  })
})

describe("applyFolderRemove", () => {
  it("drops the folder and its branch/HEAD entries from every list", () => {
    const store = useAppWorkspaceStore.getState()
    store.upsertFolder(makeFolder({ id: 1 }))
    store.upsertFolder(makeFolder({ id: 2, parent_id: 1 }))
    store.setBranch(2, "task/7")
    store.applyGitHead(2, {
      is_repo: true,
      branch: "task/7",
      detached: false,
      short_sha: "abc1234",
    })

    useAppWorkspaceStore.getState().applyFolderRemove(2)

    const after = useAppWorkspaceStore.getState()
    expect(after.folders.map((f) => f.id)).toEqual([1])
    expect(after.allFolders.map((f) => f.id)).toEqual([1])
    // Stale branch/HEAD entries would resurface if the id were ever reused.
    expect(after.branches.has(2)).toBe(false)
    expect(after.gitHeads.has(2)).toBe(false)
  })

  it("writes nothing for an unknown id (stable refs, no re-render)", () => {
    useAppWorkspaceStore.getState().upsertFolder(makeFolder({ id: 1 }))
    const before = useAppWorkspaceStore.getState()

    useAppWorkspaceStore.getState().applyFolderRemove(404)

    const after = useAppWorkspaceStore.getState()
    expect(after.folders).toBe(before.folders)
    expect(after.allFolders).toBe(before.allFolders)
    expect(after.branches).toBe(before.branches)
    expect(after.gitHeads).toBe(before.gitHeads)
  })
})

describe("upsertKnownFolder and ensureFolderLoaded", () => {
  beforeEach(() => {
    mockGetFolder.mockReset()
    mockListOpenFolders.mockReset()
    mockListAllFolders.mockReset()
    mockListFolderGroups.mockReset()
    mockListOpenFolders.mockResolvedValue([])
    mockListAllFolders.mockResolvedValue([])
    mockListFolderGroups.mockResolvedValue([])
  })

  it("inserts into allFolders only, updates in place, and no-ops on identical payload", () => {
    const store = useAppWorkspaceStore.getState()
    const closed = makeFolder({ id: 30, name: "wt-a", path: "/wt/a" })
    store.upsertKnownFolder(closed)

    expect(useAppWorkspaceStore.getState().folders).toEqual([])
    expect(useAppWorkspaceStore.getState().allFolders).toEqual([closed])

    const beforeSame = useAppWorkspaceStore.getState().allFolders
    store.upsertKnownFolder({ ...closed })
    expect(useAppWorkspaceStore.getState().allFolders).toBe(beforeSame)

    const updated = { ...closed, name: "wt-a-renamed", git_branch: "fix/x" }
    store.upsertKnownFolder(updated)
    expect(useAppWorkspaceStore.getState().folders).toEqual([])
    expect(useAppWorkspaceStore.getState().allFolders).toEqual([updated])
    expect(useAppWorkspaceStore.getState().branches.get(30)).toBe("fix/x")
  })

  it("fetches a missing folder once into allFolders, deduplicates concurrent calls, and caches misses until fetchFolders", async () => {
    let resolveFolder: ((f: FolderDetail) => void) | null = null
    mockGetFolder.mockImplementationOnce(
      () =>
        new Promise<FolderDetail>((resolve) => {
          resolveFolder = resolve
        })
    )

    const p1 = useAppWorkspaceStore.getState().ensureFolderLoaded(41)
    const p2 = useAppWorkspaceStore.getState().ensureFolderLoaded(41)
    expect(mockGetFolder).toHaveBeenCalledTimes(1)
    expect(mockGetFolder).toHaveBeenCalledWith(41)

    const loaded = makeFolder({ id: 41, path: "/wt/41" })
    resolveFolder!(loaded)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(loaded)
    expect(r2).toEqual(loaded)
    expect(useAppWorkspaceStore.getState().folders).toEqual([])
    expect(useAppWorkspaceStore.getState().allFolders).toEqual([loaded])

    // Short-circuits when already present in allFolders.
    const r3 = await useAppWorkspaceStore.getState().ensureFolderLoaded(41)
    expect(r3).toEqual(loaded)
    expect(mockGetFolder).toHaveBeenCalledTimes(1)

    // Failed lookup is cached until the next fetchFolders snapshot.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mockGetFolder.mockRejectedValueOnce(new Error("not found"))
    expect(await useAppWorkspaceStore.getState().ensureFolderLoaded(99)).toBe(
      null
    )
    expect(await useAppWorkspaceStore.getState().ensureFolderLoaded(99)).toBe(
      null
    )
    expect(mockGetFolder).toHaveBeenCalledTimes(2)

    await useAppWorkspaceStore.getState().fetchFolders()
    const revived = makeFolder({ id: 99, path: "/wt/99" })
    mockGetFolder.mockResolvedValueOnce(revived)
    expect(
      await useAppWorkspaceStore.getState().ensureFolderLoaded(99)
    ).toEqual(revived)
    expect(mockGetFolder).toHaveBeenCalledTimes(3)
    errSpy.mockRestore()
  })

  it("discards an in-flight ensureFolderLoaded response if applyFolderRemove runs mid-request", async () => {
    let resolveFolder: ((f: FolderDetail) => void) | null = null
    mockGetFolder.mockImplementationOnce(
      () =>
        new Promise<FolderDetail>((resolve) => {
          resolveFolder = resolve
        })
    )

    const pending = useAppWorkspaceStore.getState().ensureFolderLoaded(52)
    useAppWorkspaceStore.getState().applyFolderRemove(52)
    resolveFolder!(makeFolder({ id: 52, path: "/wt/52" }))

    expect(await pending).toBe(null)
    expect(useAppWorkspaceStore.getState().allFolders).toEqual([])
  })

  it("preserves a newly upserted closed folder in allFolders across a stale fetchFolders snapshot", async () => {
    let resolveAll: ((list: FolderDetail[]) => void) | null = null
    mockListOpenFolders.mockResolvedValueOnce([])
    mockListFolderGroups.mockResolvedValueOnce([])
    mockListAllFolders.mockImplementationOnce(
      () =>
        new Promise<FolderDetail[]>((resolve) => {
          resolveAll = resolve
        })
    )

    const fetchPromise = useAppWorkspaceStore.getState().fetchFolders()
    const closed = makeFolder({ id: 63, path: "/wt/63" })
    useAppWorkspaceStore.getState().upsertKnownFolder(closed)

    resolveAll!([])
    await fetchPromise

    expect(useAppWorkspaceStore.getState().folders).toEqual([])
    expect(useAppWorkspaceStore.getState().allFolders).toEqual([closed])
  })
})

describe("applyFolderRemove — in-flight fetch resurrection guard", () => {
  it("subtracts a removed folder from a snapshot that was already in flight", async () => {
    // Mount / reconnect `fetchFolders` replaces both lists wholesale. A
    // response captured BEFORE the worktree was deleted would otherwise put it
    // straight back on screen.
    const alive = [makeFolder({ id: 1 }), makeFolder({ id: 2, parent_id: 1 })]
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockListOpenFolders.mockImplementation(async () => {
      await gate
      return alive
    })
    mockListAllFolders.mockImplementation(async () => {
      await gate
      return alive
    })

    const inFlight = useAppWorkspaceStore.getState().fetchFolders()
    useAppWorkspaceStore.getState().applyFolderRemove(2)
    release()
    await inFlight

    const after = useAppWorkspaceStore.getState()
    expect(after.folders.map((f) => f.id)).toEqual([1])
    expect(after.allFolders.map((f) => f.id)).toEqual([1])
  })

  it("keeps a folder a LATER snapshot still reports (revived while disconnected)", async () => {
    // The reconnect refetch is the reconciliation, and it may be the only place
    // a revive is ever learned: folder ids are reused (a row is revived by path
    // onto the same id), so a task retried after its worktree was cleaned
    // re-creates that exact folder while the socket is down and its upsert
    // event is dropped. Filtering a snapshot requested AFTER the removal would
    // hide that folder forever — and with it every conversation inside it.
    useAppWorkspaceStore.getState().applyFolderRemove(2)

    mockListOpenFolders.mockResolvedValue([makeFolder({ id: 2 })])
    mockListAllFolders.mockResolvedValue([makeFolder({ id: 2 })])
    await useAppWorkspaceStore.getState().fetchFolders()

    expect(useAppWorkspaceStore.getState().folders.map((f) => f.id)).toEqual([
      2,
    ])
    expect(useAppWorkspaceStore.getState().allFolders.map((f) => f.id)).toEqual(
      [2]
    )
  })

  it("lets a later upsert revive the id (a retried task re-creates its worktree)", async () => {
    useAppWorkspaceStore.getState().upsertFolder(makeFolder({ id: 2 }))
    useAppWorkspaceStore.getState().applyFolderRemove(2)
    useAppWorkspaceStore.getState().upsertFolder(makeFolder({ id: 2 }))

    mockListOpenFolders.mockResolvedValue([makeFolder({ id: 2 })])
    mockListAllFolders.mockResolvedValue([makeFolder({ id: 2 })])
    await useAppWorkspaceStore.getState().fetchFolders()

    expect(useAppWorkspaceStore.getState().folders.map((f) => f.id)).toEqual([
      2,
    ])
  })

  it("still filters an in-flight snapshot when a LATER removal is pending", async () => {
    // Two removals, one before the fetch and one during it: only the second may
    // be subtracted, and the first must not smuggle its id back in.
    useAppWorkspaceStore.getState().applyFolderRemove(3)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const snapshot = [makeFolder({ id: 1 }), makeFolder({ id: 2 })]
    mockListOpenFolders.mockImplementation(async () => {
      await gate
      return snapshot
    })
    mockListAllFolders.mockImplementation(async () => {
      await gate
      return snapshot
    })

    const inFlight = useAppWorkspaceStore.getState().fetchFolders()
    useAppWorkspaceStore.getState().applyFolderRemove(2)
    release()
    await inFlight

    expect(useAppWorkspaceStore.getState().folders.map((f) => f.id)).toEqual([
      1,
    ])
  })
})

describe("upsertFolder — in-flight fetch must not drop an opened folder", () => {
  /** Both list reads answer `snapshot`, but only once `release` is called. */
  function gateSnapshot(snapshot: FolderDetail[]): () => void {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const answer = async () => {
      await gate
      return snapshot
    }
    mockListOpenFolders.mockImplementation(answer)
    mockListAllFolders.mockImplementation(answer)
    return release
  }
  const ids = (list: FolderDetail[]) => list.map((f) => f.id)

  it("keeps a folder opened after the snapshot was requested", async () => {
    const release = gateSnapshot([makeFolder({ id: 1 })])
    const store = useAppWorkspaceStore.getState()

    const inFlight = store.fetchFolders()
    store.upsertFolder(makeFolder({ id: 2 }))
    store.upsertFolder(makeFolder({ id: 3, kind: "chat" }))
    release()
    await inFlight

    const after = useAppWorkspaceStore.getState()
    expect(ids(after.folders)).toEqual([1, 2])
    expect(ids(after.allFolders)).toEqual([1, 2, 3])
  })

  it("keeps the snapshot's row for a folder it does list", async () => {
    const release = gateSnapshot([makeFolder({ id: 1, name: "snapshot" })])
    const store = useAppWorkspaceStore.getState()

    const inFlight = store.fetchFolders()
    store.upsertFolder(makeFolder({ id: 1, name: "event" }))
    release()
    await inFlight

    const { folders } = useAppWorkspaceStore.getState()
    expect(folders.map((f) => f.name)).toEqual(["snapshot"])
  })

  it("does not bring back a folder removed after its upsert", async () => {
    const release = gateSnapshot([makeFolder({ id: 1 })])
    const store = useAppWorkspaceStore.getState()

    const inFlight = store.fetchFolders()
    store.upsertFolder(makeFolder({ id: 2 }))
    store.applyFolderRemove(2)
    release()
    await inFlight

    expect(ids(useAppWorkspaceStore.getState().folders)).toEqual([1])
    expect(ids(useAppWorkspaceStore.getState().allFolders)).toEqual([1])
  })

  it("trusts a snapshot requested after the upsert", async () => {
    // Closed or removed elsewhere since: the newer snapshot is the truth.
    useAppWorkspaceStore.getState().upsertFolder(makeFolder({ id: 2 }))
    const release = gateSnapshot([makeFolder({ id: 1 })])
    release()
    await useAppWorkspaceStore.getState().fetchFolders()

    expect(ids(useAppWorkspaceStore.getState().folders)).toEqual([1])
  })
})

const {
  applySidebarLayout,
  createFolderGroup,
  deleteFolderGroup,
  listFolderGroups,
  setFolderGroup,
  updateFolderGroup,
} = await import("@/lib/api")

describe("folder groups — in-flight fetch ordering", () => {
  const mockListGroups = vi.mocked(listFolderGroups)
  const mockDeleteGroup = vi.mocked(deleteFolderGroup)

  beforeEach(() => {
    resetAppWorkspaceStore()
    mockListOpenFolders.mockReset().mockResolvedValue([])
    mockListAllFolders.mockReset().mockResolvedValue([])
    mockListGroups.mockReset().mockResolvedValue([])
    mockDeleteGroup.mockReset().mockResolvedValue(undefined)
  })

  it("subtracts a deleted group from a snapshot that was already in flight", async () => {
    // `fetchFolders` replaces `folderGroups` wholesale, so a response captured
    // BEFORE the delete would put the band straight back on screen — and
    // nothing would take it down again: the `deleted` broadcast has already
    // been applied and no-ops the second time.
    const group = { id: 7, name: "Work", color: "inherit", sort_order: 1 }
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockListGroups.mockImplementation(async () => {
      await gate
      return [group]
    })
    useAppWorkspaceStore.setState({ folderGroups: [group] })

    const inFlight = useAppWorkspaceStore.getState().fetchFolders()
    await useAppWorkspaceStore.getState().deleteFolderGroup(7)
    release()
    await inFlight

    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([])
  })

  it("keeps a group a LATER snapshot still reports", async () => {
    // The mirror of the guard above: filtering a snapshot requested AFTER the
    // delete would hide a group that was re-created since, and the reconnect
    // refetch may be the only place that re-creation is ever learned.
    await useAppWorkspaceStore.getState().deleteFolderGroup(7)

    const revived = { id: 7, name: "Work", color: "inherit", sort_order: 1 }
    mockListGroups.mockResolvedValue([revived])
    await useAppWorkspaceStore.getState().fetchFolders()

    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([revived])
  })

  it("discards a snapshot older than one already applied", async () => {
    // Every drag ends in a `layout` nudge that triggers a refetch, so two
    // fetches are routinely in flight. If the earlier one resolves last, the
    // sidebar would settle on the second-to-last order with nothing left to
    // correct it.
    const older = [{ id: 1, name: "Old", color: "inherit", sort_order: 1 }]
    const newer = [{ id: 2, name: "New", color: "inherit", sort_order: 1 }]
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    mockListGroups
      .mockImplementationOnce(async () => {
        await firstGate
        return older
      })
      .mockImplementationOnce(async () => newer)

    const first = useAppWorkspaceStore.getState().fetchFolders()
    await useAppWorkspaceStore.getState().fetchFolders()
    expect(useAppWorkspaceStore.getState().folderGroups).toEqual(newer)

    releaseFirst()
    await first
    expect(useAppWorkspaceStore.getState().folderGroups).toEqual(newer)
  })
})

describe("folder groups", () => {
  const mockApplyLayout = vi.mocked(applySidebarLayout)
  const mockCreateGroup = vi.mocked(createFolderGroup)
  const mockDeleteGroup = vi.mocked(deleteFolderGroup)
  const mockSetGroup = vi.mocked(setFolderGroup)
  const mockUpdateGroup = vi.mocked(updateFolderGroup)
  const mockListGroups = vi.mocked(listFolderGroups)

  /** Let the resync a failed mutation kicks off settle before asserting. */
  const flushResync = () => new Promise((resolve) => setTimeout(resolve, 0))

  beforeEach(() => {
    resetAppWorkspaceStore()
    mockListOpenFolders.mockReset().mockResolvedValue([])
    mockListAllFolders.mockReset().mockResolvedValue([])
    mockListGroups.mockReset().mockResolvedValue([])
    mockApplyLayout.mockReset().mockResolvedValue(undefined)
    mockCreateGroup.mockReset()
    mockDeleteGroup.mockReset().mockResolvedValue(undefined)
    mockSetGroup.mockReset().mockResolvedValue(undefined)
    mockUpdateGroup.mockReset().mockResolvedValue({
      id: 7,
      name: "Work",
      color: "inherit",
      sort_order: 1,
    })
  })

  it("mirrors the backend's per-container counter when applying a layout", async () => {
    const folders = [
      makeFolder({ id: 1, sort_order: 9 }),
      makeFolder({ id: 5, sort_order: 9 }),
      makeFolder({ id: 6, sort_order: 9 }),
    ]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 9 }],
    })

    await useAppWorkspaceStore.getState().applySidebarLayout([
      { kind: "folder", id: 1, groupId: null },
      { kind: "group", id: 7, groupId: null },
      { kind: "folder", id: 5, groupId: 7 },
      { kind: "folder", id: 6, groupId: 7 },
    ])

    const byId = new Map(
      useAppWorkspaceStore.getState().folders.map((f) => [f.id, f])
    )
    // Top level: folder 1 then group 7 — one shared 1-based sequence.
    expect(byId.get(1)).toMatchObject({ sort_order: 1, group_id: null })
    expect(useAppWorkspaceStore.getState().folderGroups[0].sort_order).toBe(2)
    // Inside the group: its own 1..n.
    expect(byId.get(5)).toMatchObject({ sort_order: 1, group_id: 7 })
    expect(byId.get(6)).toMatchObject({ sort_order: 2, group_id: 7 })
  })

  it("rolls the optimistic layout back when the write fails, then resyncs", async () => {
    const folders = [makeFolder({ id: 1, sort_order: 3, group_id: null })]
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
    mockApplyLayout.mockRejectedValue(new Error("boom"))
    // Nothing was written, so the server still holds the pre-drag order.
    mockListOpenFolders.mockResolvedValue(folders)
    mockListAllFolders.mockResolvedValue(folders)

    await expect(
      useAppWorkspaceStore
        .getState()
        .applySidebarLayout([{ kind: "folder", id: 1, groupId: 7 }])
    ).rejects.toThrow("boom")

    // Restored straight away, so the sidebar snaps back without waiting on a
    // round trip...
    expect(useAppWorkspaceStore.getState().folders[0]).toMatchObject({
      sort_order: 3,
      group_id: null,
    })
    // ...and the resync then confirms it against the server, which is what
    // stops the restore from erasing anything that landed mid-request.
    await flushResync()
    expect(mockListOpenFolders).toHaveBeenCalled()
    expect(useAppWorkspaceStore.getState().folders[0]).toMatchObject({
      sort_order: 3,
      group_id: null,
    })
  })

  it("inserts a created group immediately so a follow-up move can land in it", async () => {
    mockCreateGroup.mockResolvedValue({
      id: 7,
      name: "Work",
      color: "inherit",
      sort_order: 1,
    })
    await useAppWorkspaceStore.getState().createFolderGroup("Work")
    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([
      { id: 7, name: "Work", color: "inherit", sort_order: 1 },
    ])
  })

  it("keeps a deleted group's folders, returning them to the top level", async () => {
    const folders = [
      makeFolder({ id: 5, group_id: 7 }),
      makeFolder({ id: 6, group_id: 7 }),
    ]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 1 }],
    })

    await useAppWorkspaceStore.getState().deleteFolderGroup(7)

    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([])
    // The folders must survive — "delete group" is not "close these folders".
    expect(useAppWorkspaceStore.getState().folders.map((f) => f.id)).toEqual([
      5, 6,
    ])
    expect(
      useAppWorkspaceStore.getState().folders.every((f) => f.group_id === null)
    ).toBe(true)
  })

  it("restores the group and its members when the delete fails", async () => {
    const folders = [makeFolder({ id: 5, group_id: 7 })]
    const group = { id: 7, name: "Work", color: "inherit", sort_order: 1 }
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group],
    })
    mockDeleteGroup.mockRejectedValue(new Error("nope"))
    // The delete failed, so the server still has the group and its member.
    mockListOpenFolders.mockResolvedValue(folders)
    mockListAllFolders.mockResolvedValue(folders)
    mockListGroups.mockResolvedValue([group])

    await expect(
      useAppWorkspaceStore.getState().deleteFolderGroup(7)
    ).rejects.toThrow("nope")

    expect(useAppWorkspaceStore.getState().folderGroups).toHaveLength(1)
    expect(useAppWorkspaceStore.getState().folders[0].group_id).toBe(7)
    // The failed delete must also drop its tombstone, or the resync it kicks
    // off would filter the group right back out of the snapshot.
    await flushResync()
    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([group])
  })

  it("moves one folder into and back out of a group", async () => {
    const folders = [makeFolder({ id: 5 })]
    useAppWorkspaceStore.setState({ folders, allFolders: folders })

    await useAppWorkspaceStore.getState().setFolderGroup(5, 7)
    expect(useAppWorkspaceStore.getState().folders[0].group_id).toBe(7)
    expect(mockSetGroup).toHaveBeenCalledWith(5, 7)

    await useAppWorkspaceStore.getState().setFolderGroup(5, null)
    expect(useAppWorkspaceStore.getState().folders[0].group_id).toBeNull()
  })

  it("patches only the named fields on update", async () => {
    useAppWorkspaceStore.setState({
      folderGroups: [{ id: 7, name: "Work", color: "red", sort_order: 1 }],
    })
    await useAppWorkspaceStore.getState().updateFolderGroup(7, { name: "Day" })
    // A rename must not reset the color the picker set.
    expect(useAppWorkspaceStore.getState().folderGroups[0]).toMatchObject({
      name: "Day",
      color: "red",
    })
  })

  it("applies upsert / deleted broadcasts without a refetch", () => {
    const folders = [makeFolder({ id: 5, group_id: 7 })]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 1 }],
    })

    useAppWorkspaceStore.getState().applyFolderGroupChange({
      kind: "upsert",
      group: { id: 7, name: "Renamed", color: "blue", sort_order: 1 },
    })
    expect(useAppWorkspaceStore.getState().folderGroups[0]).toMatchObject({
      name: "Renamed",
      color: "blue",
    })

    useAppWorkspaceStore
      .getState()
      .applyFolderGroupChange({ kind: "deleted", id: 7 })
    expect(useAppWorkspaceStore.getState().folderGroups).toEqual([])
    // A peer's delete releases the members here too, so they don't render as
    // belonging to a group that no longer exists.
    expect(useAppWorkspaceStore.getState().folders[0].group_id).toBeNull()
  })

  it("answers a layout broadcast with a re-read", async () => {
    mockListOpenFolders.mockResolvedValue([makeFolder({ id: 5, group_id: 7 })])
    mockListAllFolders.mockResolvedValue([makeFolder({ id: 5, group_id: 7 })])

    useAppWorkspaceStore.getState().applyFolderGroupChange({ kind: "layout" })
    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().folders).toHaveLength(1)
    })
    expect(useAppWorkspaceStore.getState().folders[0].group_id).toBe(7)
  })
})

describe("ensureGitHead — HEAD for a folder the poll doesn't cover", () => {
  // The workspace polls exactly ONE folder (the active tab's), and the folder
  // row's `git_branch` column is never written — so any surface showing several
  // folders at once (a canvas board of conversation cards) had no way to learn
  // its folders' branches and rendered every chip as "no branch".
  beforeEach(() => {
    mockGetGitHead.mockReset()
  })

  it("resolves an unknown folder's HEAD into branches and gitHeads", async () => {
    mockGetGitHead.mockResolvedValue({
      is_repo: true,
      branch: "feature/x",
      detached: false,
      short_sha: "abc1234",
    })

    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")

    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().gitHeads.get(9)?.branch).toBe(
        "feature/x"
      )
    })
    // Both maps, because the chip reads `branches` for the label and `gitHeads`
    // for "is this a repo at all".
    expect(useAppWorkspaceStore.getState().branches.get(9)).toBe("feature/x")
    expect(mockGetGitHead).toHaveBeenCalledWith("/tmp/repo")
  })

  it("does not re-ask for a folder whose HEAD is already known", () => {
    useAppWorkspaceStore.getState().applyGitHead(9, {
      is_repo: true,
      branch: "main",
      detached: false,
      short_sha: "abc1234",
    })

    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")

    expect(mockGetGitHead).not.toHaveBeenCalled()
  })

  it("asks once when every card on a board asks at the same time", async () => {
    // A board mounts one branch chip per card. Without in-flight dedup, twenty
    // cards over one folder would be twenty `git rev-parse` round trips in a
    // single frame — and `gitHeads` cannot answer for them, because none of them
    // has resolved yet.
    let resolveHead: (value: {
      is_repo: boolean
      branch: string | null
      detached: boolean
      short_sha: string | null
    }) => void = () => {}
    mockGetGitHead.mockReturnValue(
      new Promise((resolve) => {
        resolveHead = resolve
      })
    )

    const { ensureGitHead } = useAppWorkspaceStore.getState()
    ensureGitHead(9, "/tmp/repo")
    ensureGitHead(9, "/tmp/repo")
    ensureGitHead(9, "/tmp/repo")

    expect(mockGetGitHead).toHaveBeenCalledTimes(1)

    resolveHead({
      is_repo: true,
      branch: "main",
      detached: false,
      short_sha: "abc1234",
    })
    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().gitHeads.has(9)).toBe(true)
    })
  })

  it("lets a failed read be retried instead of pinning the folder to 'no branch'", async () => {
    mockGetGitHead.mockRejectedValueOnce(new Error("boom"))
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})

    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")
    await vi.waitFor(() => {
      expect(errors).toHaveBeenCalled()
    })
    expect(useAppWorkspaceStore.getState().gitHeads.has(9)).toBe(false)

    // The in-flight slot has to be released on failure too — otherwise a folder
    // that was mid-clone (or briefly unreachable) reads "no branch" for the rest
    // of the session, with nothing left to ask again.
    mockGetGitHead.mockResolvedValue({
      is_repo: true,
      branch: "main",
      detached: false,
      short_sha: "abc1234",
    })
    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")
    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().gitHeads.get(9)?.branch).toBe(
        "main"
      )
    })
    errors.mockRestore()
  })

  it("does not revive the HEAD of a folder removed while the read was in flight", async () => {
    let resolveHead: (value: {
      is_repo: boolean
      branch: string | null
      detached: boolean
      short_sha: string | null
    }) => void = () => {}
    mockGetGitHead.mockReturnValue(
      new Promise((resolve) => {
        resolveHead = resolve
      })
    )
    useAppWorkspaceStore.setState({ allFolders: [makeFolder({ id: 9 })] })

    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")
    useAppWorkspaceStore.getState().applyFolderRemove(9)
    resolveHead({
      is_repo: true,
      branch: "main",
      detached: false,
      short_sha: "abc1234",
    })

    await vi.waitFor(() => {
      expect(mockGetGitHead).toHaveBeenCalled()
    })
    expect(useAppWorkspaceStore.getState().gitHeads.has(9)).toBe(false)
  })

  it("re-reads for a folder id that was removed and revived mid-flight", async () => {
    // A retried task re-creates its worktree and `upsertFolder` revives the very
    // same row id — which also forgets the removal tombstone. So "was this id
    // removed since my request started?" cannot be the guard: by the time the
    // old read lands, the tombstone is gone and its answer describes a directory
    // that no longer exists.
    const settle: Array<
      (value: {
        is_repo: boolean
        branch: string | null
        detached: boolean
        short_sha: string | null
      }) => void
    > = []
    mockGetGitHead.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle.push(resolve)
        })
    )
    useAppWorkspaceStore.setState({ allFolders: [makeFolder({ id: 9 })] })

    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")
    useAppWorkspaceStore.getState().applyFolderRemove(9)
    useAppWorkspaceStore.getState().upsertFolder(makeFolder({ id: 9 }))

    // The revived folder's chip must not be silenced by the dead read's slot.
    useAppWorkspaceStore.getState().ensureGitHead(9, "/tmp/repo")
    expect(mockGetGitHead).toHaveBeenCalledTimes(2)

    // Old read lands last and must lose: it is the departed worktree's branch.
    settle[1]({
      is_repo: true,
      branch: "task/new",
      detached: false,
      short_sha: "bbb2222",
    })
    settle[0]({
      is_repo: true,
      branch: "task/gone",
      detached: false,
      short_sha: "aaa1111",
    })

    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().gitHeads.get(9)?.branch).toBe(
        "task/new"
      )
    })
    // A moment for the stale resolution to have had its chance to overwrite.
    await Promise.resolve()
    expect(useAppWorkspaceStore.getState().gitHeads.get(9)?.branch).toBe(
      "task/new"
    )
  })
})

describe("unknown child metadata resolution for unchecked status events", () => {
  it("coalesces lookup for unexpanded children, records parent links, and marks only checkable kinds", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({
        id: 10,
        status: "completed",
        child_count: 2,
        updated_at: "2026-01-01T00:00:00.000Z",
      })
    )
    mockListAllConversations.mockClear()
    mockListAllConversations.mockResolvedValueOnce([
      makeSummary({ id: 10, status: "completed", child_count: 2 }),
      makeSummary({
        id: 99,
        kind: "ask",
        parent_id: 10,
        status: "pending_review",
        updated_at: "2026-01-01T00:05:00.000Z",
      }),
      makeSummary({
        id: 100,
        kind: "delegate",
        parent_id: 10,
        status: "pending_review",
        updated_at: "2026-01-01T00:04:00.000Z",
      }),
    ])

    store.updateConversationLocal(99, { status: "in_progress" })
    store.updateConversationLocal(100, { status: "in_progress" })
    store.updateConversationLocal(99, { status: "pending_review" })
    store.updateConversationLocal(100, { status: "pending_review" })

    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(1)
      expect(
        useConversationUncheckedStore.getState().uncheckedIds.has(99)
      ).toBe(true)
    })

    expect(mockListAllConversations).toHaveBeenCalledWith({
      include_children: true,
    })
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(100)).toBe(
      false
    )
    const after = useAppWorkspaceStore.getState()
    expect(after.parentByConversationId.get(99)).toBe(10)
    expect(after.parentByConversationId.get(100)).toBe(10)
    expect(after.conversations[0]?.tree_updated_at).toBe(
      "2026-01-01T00:05:00.000Z"
    )
  })

  it("resolves parent links for hydrated unchecked child ids after reload without refetching absent ids", async () => {
    localStorage.setItem(uncheckedStorageKey(), JSON.stringify([99, 999]))
    useConversationUncheckedStore.getState().hydrate()
    mockListAllConversations.mockClear()
    mockListAllConversations
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
      ])
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        makeSummary({
          id: 99,
          kind: "ask",
          parent_id: 10,
          status: "pending_review",
          updated_at: "2026-01-01T00:06:00.000Z",
        }),
      ])

    await useAppWorkspaceStore.getState().refreshConversations()

    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(2)
      expect(
        useAppWorkspaceStore.getState().parentByConversationId.get(99)
      ).toBe(10)
    })
    expect(mockListAllConversations).toHaveBeenNthCalledWith(2, {
      include_children: true,
    })
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(99)).toBe(
      true
    )
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(999)).toBe(
      false
    )
    expect(
      useAppWorkspaceStore.getState().conversations[0]?.tree_updated_at
    ).toBe("2026-01-01T00:06:00.000Z")

    // Subsequent refresh reconciles the already-linked unchecked child (99) so
    // a remote completion while disconnected clears its obsolete marker.
    mockListAllConversations
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
      ])
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        makeSummary({
          id: 99,
          kind: "ask",
          parent_id: 10,
          status: "completed",
          updated_at: "2026-01-01T00:07:00.000Z",
        }),
      ])
    await useAppWorkspaceStore.getState().refreshConversations()
    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(4)
      expect(
        useConversationUncheckedStore.getState().uncheckedIds.has(99)
      ).toBe(false)
    })

    // Once 99 is completed and 999 was pruned, another refresh fetches roots only.
    mockListAllConversations.mockResolvedValueOnce([
      makeSummary({
        id: 10,
        status: "completed",
        child_count: 1,
        updated_at: "2026-01-01T00:00:00.000Z",
      }),
    ])
    await useAppWorkspaceStore.getState().refreshConversations()
    await Promise.resolve()
    expect(mockListAllConversations).toHaveBeenCalledTimes(5)
    localStorage.clear()
  })

  it("reconciles running non-root children on refresh after reconnect even when already linked", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({
        id: 10,
        status: "completed",
        child_count: 2,
        updated_at: "2026-01-01T00:00:00.000Z",
      })
    )
    // Simulate previously expanded running Ask child (99) and another running
    // Ask child (101) that was deleted while disconnected.
    store.applyConversationUpsert(
      makeSummary({
        id: 99,
        kind: "ask",
        parent_id: 10,
        status: "in_progress",
      })
    )
    store.applyConversationUpsert(
      makeSummary({
        id: 101,
        kind: "ask",
        parent_id: 10,
        status: "in_progress",
      })
    )
    mockListAllConversations.mockClear()
    mockListAllConversations
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
      ])
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        makeSummary({
          id: 99,
          kind: "ask",
          parent_id: 10,
          status: "pending_review",
          updated_at: "2026-01-01T00:08:00.000Z",
        }),
      ])

    await useAppWorkspaceStore.getState().refreshConversations()

    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(2)
      expect(
        useConversationUncheckedStore.getState().uncheckedIds.has(99)
      ).toBe(true)
    })
    expect(mockListAllConversations).toHaveBeenNthCalledWith(2, {
      include_children: true,
    })

    // Mark 99 checked; next refresh should not re-fetch metadata since 101 was
    // cleared from inProgressIds when absent.
    useConversationUncheckedStore.getState().markChecked(99)
    mockListAllConversations.mockResolvedValueOnce([
      makeSummary({
        id: 10,
        status: "completed",
        child_count: 1,
        updated_at: "2026-01-01T00:00:00.000Z",
      }),
    ])
    await useAppWorkspaceStore.getState().refreshConversations()
    await Promise.resolve()
    expect(mockListAllConversations).toHaveBeenCalledTimes(3)
    localStorage.clear()
  })

  it("retries failed metadata lookups for pending unknown-kind finished children on reconnect refresh", async () => {
    const store = useAppWorkspaceStore.getState()
    store.applyConversationUpsert(
      makeSummary({
        id: 10,
        status: "completed",
        child_count: 1,
        updated_at: "2026-01-01T00:00:00.000Z",
      })
    )
    mockListAllConversations.mockClear()
    // First metadata lookup fails while the child finishes during disconnect.
    mockListAllConversations.mockRejectedValueOnce(new Error("offline"))

    store.updateConversationLocal(123, { status: "in_progress" })
    store.updateConversationLocal(123, { status: "pending_review" })
    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(1)
    })
    expect(useConversationUncheckedStore.getState().uncheckedIds.has(123)).toBe(
      false
    )

    // Reconnect refresh fetches roots only, then retries the pending child id.
    mockListAllConversations
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
      ])
      .mockResolvedValueOnce([
        makeSummary({
          id: 10,
          status: "completed",
          child_count: 1,
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        makeSummary({
          id: 123,
          kind: "ask",
          parent_id: 10,
          status: "pending_review",
          updated_at: "2026-01-01T00:09:00.000Z",
        }),
      ])

    await useAppWorkspaceStore.getState().refreshConversations()

    await vi.waitFor(() => {
      expect(mockListAllConversations).toHaveBeenCalledTimes(3)
      expect(
        useConversationUncheckedStore.getState().uncheckedIds.has(123)
      ).toBe(true)
    })
    expect(mockListAllConversations).toHaveBeenNthCalledWith(3, {
      include_children: true,
    })
    expect(
      useAppWorkspaceStore.getState().parentByConversationId.get(123)
    ).toBe(10)
    localStorage.clear()
  })

  it("ensureConversationParentKnown fetches metadata and records parentByConversationId for an unknown sub-session", async () => {
    mockListAllConversations.mockResolvedValueOnce([
      makeSummary({ id: 10, child_count: 1 }),
      makeSummary({
        id: 555,
        kind: "ask",
        parent_id: 10,
        status: "pending_review",
      }),
    ])
    useAppWorkspaceStore.setState({
      conversations: [makeSummary({ id: 10, child_count: 1 })],
    })

    useAppWorkspaceStore.getState().ensureConversationParentKnown(555)

    await vi.waitFor(() => {
      expect(
        useAppWorkspaceStore.getState().parentByConversationId.get(555)
      ).toBe(10)
    })
    expect(mockListAllConversations).toHaveBeenCalledWith({
      include_children: true,
    })
  })
})
