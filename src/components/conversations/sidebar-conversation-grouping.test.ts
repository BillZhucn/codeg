import { describe, expect, it } from "vitest"
import type { DbConversationSummary } from "@/lib/types"
import {
  applyReorder,
  buildOwnerHeaderIndex,
  buildRows,
  computeStickyState,
  conversationRowTimestamp,
  flatIndexOfConversation,
  folderHeaderFlatIndices,
  formatRelative,
  groupByFolderWithReuse,
  headerIndexForFolder,
  mergeChildrenById,
  nextHeaderAfter,
  pointerYToTargetIndex,
  RECENT_PAGE_SIZE,
  reuseSet,
  selectChatConversationsWithReuse,
  selectPinnedWithReuse,
  classifyActivityConversation,
  classifyRecentConversation,
  collectActiveSubtreeParentIds,
  collectSelectedSubtreeParentIds,
  collectSettledRetainedDescendantIds,
  conversationTreeUpdatedAt,
  countConversationTreeAwaiting,
  countConversationTreePriority,
  countConversationTreeRunning,
  countConversationTreeUnchecked,
  getSubsessionToggleState,
  hasConversationActiveDescendant,
  hasSelectedDescendant,
  isConversationActive,
  isConversationTreeAwaiting,
  resolveRootConversationForId,
  selectActivityConversationsWithReuse,
  selectRecentConversationsWithReuse,
  stickyBoundaryFlatIndices,
  worktreeChildrenByParent,
  worktreeHeaderAlias,
  type ConversationRow,
  type SidebarRow,
  type SubsessionVisibilityContext,
} from "./sidebar-conversation-grouping"

const MINUTE = 60_000

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const createdAt = new Date(1_700_000_000_000 + id * MINUTE).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: createdAt,
    updated_at: createdAt,
    pinned_at: null,
    ...overrides,
  }
}

describe("formatRelative", () => {
  const now = 1_700_000_000_000

  it("returns an empty string for an unparseable timestamp", () => {
    expect(formatRelative("", now)).toBe("")
    expect(formatRelative("not-a-date", now)).toBe("")
  })

  it("buckets the elapsed time into compact units", () => {
    expect(formatRelative(new Date(now - 30_000).toISOString(), now)).toBe(
      "now"
    )
    expect(formatRelative(new Date(now - 5 * MINUTE).toISOString(), now)).toBe(
      "5m"
    )
    expect(
      formatRelative(new Date(now - 3 * 60 * MINUTE).toISOString(), now)
    ).toBe("3h")
    expect(
      formatRelative(new Date(now - 2 * 24 * 60 * MINUTE).toISOString(), now)
    ).toBe("2d")
  })

  it("is deterministic for a given `now` regardless of the wall clock", () => {
    const iso = new Date(now - 5 * MINUTE).toISOString()
    // Same inputs → identical string, which is what keeps the card memo hit
    // across re-renders within one minute.
    expect(formatRelative(iso, now)).toBe(formatRelative(iso, now))
  })

  it("ages the label when `now` crosses a unit boundary", () => {
    const iso = new Date(now - 59 * MINUTE).toISOString()
    expect(formatRelative(iso, now)).toBe("59m")
    expect(formatRelative(iso, now + MINUTE)).toBe("1h")
  })
})

describe("conversationRowTimestamp", () => {
  // Created long ago, touched recently: the two stamps disagree, so every
  // assertion pins which one a row's label reads.
  const created = new Date(1_000).toISOString()
  const updated = new Date(9_000_000).toISOString()
  const parent = conv(1, 10, {
    child_count: 1,
    created_at: created,
    updated_at: updated,
  })
  const kid = conv(2, 10, {
    parent_id: 1,
    created_at: created,
    updated_at: updated,
  })
  // The parent is listed under its folder and in Recent, expanded both times,
  // so each conversation comes out twice: its canonical row, then its Recent
  // copy.
  const rows = buildRows({
    pinned: [],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, [parent]]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, 1]]),
    foldersExpanded: true,
    chatConversations: [],
    chatsExpanded: true,
    recentConversations: [parent],
    showRecent: true,
    conversationExpanded: new Set([1]),
    childrenByParent: new Map([[1, [kid]]]),
  }).filter((r): r is ConversationRow => r.kind === "conversation")
  const parents = rows.filter((r) => r.conversation.id === 1)
  const kids = rows.filter((r) => r.conversation.id === 2)

  it("reads the last activity on Recent's own rows, whatever the sort mode", () => {
    expect(parents.map((r) => r.recent ?? false)).toEqual([false, true])
    expect(conversationRowTimestamp(parents[1], "created")).toBe(updated)
    expect(conversationRowTimestamp(parents[1], "updated")).toBe(updated)
  })

  it("follows the sort mode under the folder", () => {
    expect(conversationRowTimestamp(parents[0], "created")).toBe(created)
    expect(conversationRowTimestamp(parents[0], "updated")).toBe(updated)
  })

  it("reads the creation time on sub-sessions, which are sorted by it", () => {
    // Creation-ordered under every parent and in either sort mode, so neither
    // the activity stamp a Recent parent reads nor an activity sort moves
    // their label off it, and the Recent copy matches its twin.
    // Under the folder the parent is one level in (depth 1), so its kid is at
    // depth 2; Recent lists the parent at depth 0, its kid at depth 1.
    expect(kids.map((r) => [r.depth, r.recent ?? false])).toEqual([
      [2, false],
      [1, true],
    ])
    expect(kids.map((r) => conversationRowTimestamp(r, "created"))).toEqual([
      created,
      created,
    ])
    expect(kids.map((r) => conversationRowTimestamp(r, "updated"))).toEqual([
      created,
      created,
    ])
  })

  it("tells a sub-session apart by its parent, not by its indent", () => {
    // Under Show worktrees a repo's own rows and its worktree's rows both sit
    // at depth 2 (one under their depth-1 sub-group header), yet they are
    // top-level conversations sorted by `sortMode`.
    const rootConv = conv(5, 10, { created_at: created, updated_at: updated })
    const wtConv = conv(6, 11, { created_at: created, updated_at: updated })
    const nested = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [rootConv]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 1],
        [11, 1],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    }).filter((r): r is ConversationRow => r.kind === "conversation")
    expect(nested.map((r) => [r.conversation.id, r.depth])).toEqual([
      [5, 2],
      [6, 2],
    ])
    expect(nested.map((r) => conversationRowTimestamp(r, "updated"))).toEqual([
      updated,
      updated,
    ])
  })

  it("reads the last activity on Chat rows, which are sorted by it", () => {
    const chat = conv(3, 99, {
      kind: "chat",
      created_at: created,
      updated_at: updated,
    })
    // Pinned chats leave the Chat bucket for Pinned, which is ordered by pin
    // time, so they keep the sort mode's stamp like every other pinned row.
    const pinnedChat = conv(4, 99, {
      kind: "chat",
      created_at: created,
      updated_at: updated,
      pinned_at: updated,
    })
    const chatRows = buildRows({
      pinned: [pinnedChat],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [chat],
      chatsExpanded: true,
    }).filter((r): r is ConversationRow => r.kind === "conversation")
    expect(chatRows.map((r) => r.conversation.id)).toEqual([4, 3])
    expect(chatRows.map((r) => conversationRowTimestamp(r, "created"))).toEqual(
      [created, updated]
    )
    expect(chatRows.map((r) => conversationRowTimestamp(r, "updated"))).toEqual(
      [updated, updated]
    )
  })
})

describe("groupByFolderWithReuse", () => {
  it("groups by folder and sorts each bucket by created-at descending", () => {
    const list = [conv(1, 10), conv(3, 10), conv(2, 20), conv(4, 10)]
    const grouped = groupByFolderWithReuse(list, "created", new Map())

    expect([...grouped.keys()].sort()).toEqual([10, 20])
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([4, 3, 1])
    expect(grouped.get(20)!.map((c) => c.id)).toEqual([2])
  })

  it("sorts by updated-at descending in updated mode", () => {
    const a = conv(1, 10, { updated_at: new Date(1000).toISOString() })
    const b = conv(2, 10, { updated_at: new Date(5000).toISOString() })
    const grouped = groupByFolderWithReuse([a, b], "updated", new Map())
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 1])
  })

  it("reuses the prior bucket array for folders whose membership is unchanged", () => {
    const a1 = conv(1, 10)
    const a2 = conv(2, 10)
    const b1 = conv(3, 20)
    const first = groupByFolderWithReuse([a1, a2, b1], "created", new Map())

    // Simulate a status event on folder 10: one summary is replaced by a new
    // object (slice + spread), every other summary keeps its identity.
    const a2Patched = { ...a2, status: "completed" }
    const second = groupByFolderWithReuse([a1, a2Patched, b1], "created", first)

    // Folder 20 is untouched → same array reference (memo can bail out).
    expect(second.get(20)).toBe(first.get(20))
    // Folder 10 changed → a fresh array reference.
    expect(second.get(10)).not.toBe(first.get(10))
    // …but the untouched summary inside folder 10 keeps its object identity,
    // so its card memo still bails out.
    expect(second.get(10)).toContain(a1)
    expect(second.get(10)).toContain(a2Patched)
    expect(second.get(10)).not.toContain(a2)
  })

  it("reuses every bucket when nothing changed at all", () => {
    const list = [conv(1, 10), conv(2, 20)]
    const first = groupByFolderWithReuse(list, "created", new Map())
    const second = groupByFolderWithReuse(list, "created", first)
    expect(second.get(10)).toBe(first.get(10))
    expect(second.get(20)).toBe(first.get(20))
  })

  it("merges worktree child folders into their parent bucket", () => {
    // folder 11 + 12 are worktrees of root folder 10.
    const childToParent = new Map<number, number>([
      [11, 10],
      [12, 10],
    ])
    const list = [conv(1, 10), conv(2, 11), conv(3, 12), conv(4, 20)]
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      childToParent
    )

    // No child folder gets its own bucket; everything lands under the root (10).
    expect([...grouped.keys()].sort((a, b) => a - b)).toEqual([10, 20])
    expect(
      grouped
        .get(10)!
        .map((c) => c.id)
        .sort()
    ).toEqual([1, 2, 3])
    // The merge never rewrites folder_id — each conversation keeps its own.
    const merged = grouped.get(10)!
    expect(merged.find((c) => c.id === 2)!.folder_id).toBe(11)
    expect(merged.find((c) => c.id === 3)!.folder_id).toBe(12)
  })

  it("sorts the merged parent+worktree bucket as one list", () => {
    const childToParent = new Map<number, number>([[11, 10]])
    // ids encode created-at order (higher id = newer), interleaved across folders.
    const list = [conv(1, 10), conv(4, 11), conv(2, 11), conv(3, 10)]
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      childToParent
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([4, 3, 2, 1])
  })

  it("leaves grouping unchanged when childToParent is empty/omitted", () => {
    const list = [conv(1, 10), conv(2, 11)]
    const withEmpty = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      new Map()
    )
    expect([...withEmpty.keys()].sort((a, b) => a - b)).toEqual([10, 11])
  })
})

describe("worktreeChildrenByParent", () => {
  const folder = (
    id: number,
    parent_id: number | null,
    sort_order = 0,
    name = `folder-${id}`
  ) => ({ id, parent_id, sort_order, name })

  it("returns an empty map when no repo has worktree children", () => {
    const folders = [folder(10, null), folder(20, null)]
    expect(worktreeChildrenByParent([10, 20], folders).size).toBe(0)
  })

  it("groups each repo's open worktree children under it", () => {
    const folders = [
      folder(10, null),
      folder(12, 10, 2, "beta"),
      folder(11, 10, 1, "alpha"),
      folder(20, null),
      folder(21, 20, 0, "wt"),
    ]
    const map = worktreeChildrenByParent([10, 20], folders)
    // 11 (sort_order 1) before 12 (sort_order 2).
    expect(map.get(10)).toEqual([11, 12])
    expect(map.get(20)).toEqual([21])
    // Only repos WITH children are keys.
    expect([...map.keys()].sort((a, b) => a - b)).toEqual([10, 20])
  })

  it("orders children by sort_order, then name, then id", () => {
    const folders = [
      folder(10, null),
      folder(13, 10, 0, "b"),
      folder(12, 10, 0, "a"),
      folder(11, 10, 0, "a"),
    ]
    // equal sort_order → by name ("a" < "b"): 11/12 before 13; tie on name → id.
    expect(worktreeChildrenByParent([10], folders).get(10)).toEqual([
      11, 12, 13,
    ])
  })

  it("omits an orphan worktree whose parent is not a top-level entry", () => {
    // Parent 10 is closed → absent from the top-level set, so worktree 11 is
    // nobody's child here and no container is produced.
    const folders = [folder(11, 10), folder(20, null)]
    expect(worktreeChildrenByParent([11, 20], folders).size).toBe(0)
  })

  it("does not mutate the inputs", () => {
    const folders = [folder(10, null), folder(11, 10)]
    const top = [10]
    worktreeChildrenByParent(top, folders)
    expect(top).toEqual([10])
    expect(folders.map((f) => f.id)).toEqual([10, 11])
  })
})

describe("worktreeHeaderAlias", () => {
  it("prefers the alias — where the seeded branch name lands", () => {
    expect(worktreeHeaderAlias("task/49", "task/49")).toBe("task/49")
  })

  it("lets a renamed worktree win over its branch", () => {
    expect(worktreeHeaderAlias("Payment rewrite", "task/49")).toBe(
      "Payment rewrite"
    )
  })

  it("falls back to the branch", () => {
    expect(worktreeHeaderAlias(null, "task/49")).toBe("task/49")
  })

  it("gives up rather than inventing one, leaving the bare directory name", () => {
    expect(worktreeHeaderAlias(null, null)).toBeNull()
    // Blank-but-present values (a cleared alias round-tripping as "") must not
    // win the chain and render `[ … ]` against an empty label.
    expect(worktreeHeaderAlias("  ", "  ")).toBeNull()
    expect(worktreeHeaderAlias(undefined, undefined)).toBeNull()
  })
})

describe("reuseSet", () => {
  it("returns the previous set when membership is unchanged", () => {
    const prev = new Set(["a:1", "b:2"])
    const next = new Set(["b:2", "a:1"])
    expect(reuseSet(prev, next)).toBe(prev)
  })

  it("returns the next set when membership differs", () => {
    const prev = new Set(["a:1"])
    expect(reuseSet(prev, new Set(["a:1", "b:2"]))).not.toBe(prev)
    expect(reuseSet(new Set(["a:1", "b:2"]), new Set(["a:1"]))).toEqual(
      new Set(["a:1"])
    )
    expect(reuseSet(new Set(["a:1"]), new Set(["b:2"]))).toEqual(
      new Set(["b:2"])
    )
  })
})

/** The section headers a row list emits, top to bottom. */
function sectionSequence(rows: readonly SidebarRow[]): string[] {
  return rows.flatMap((r) => (r.kind === "section" ? [r.section] : []))
}

describe("buildRows", () => {
  const foldersHeader = (count: number) =>
    ({ kind: "section", section: "folders", expanded: true, count }) as const

  // Folder-only convenience wrapper (no pinned section), matching the original
  // positional tests but through the new options-object signature. The Chat
  // section is always present now (a permanent entry point), but it is exercised
  // by its own tests below — so this wrapper trims it off to keep the focused
  // folder assertions exact.
  function folderRows(
    orderedFolderIds: number[],
    byFolder: Map<number, DbConversationSummary[]>,
    folderExpanded: Record<number, boolean>,
    folderTotalCounts: Map<number, number>,
    foldersExpanded = true
  ): SidebarRow[] {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds,
      byFolder,
      folderExpanded,
      folderTotalCounts,
      foldersExpanded,
      chatConversations: [],
      chatsExpanded: true,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return chatsIdx === -1 ? rows : rows.slice(0, chatsIdx)
  }

  it("emits a Folders section header above the folder rows", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 1]]))
    expect(rows[0]).toEqual(foldersHeader(1))
  })

  it("emits header + a single folder row for a collapsed folder", () => {
    const byFolder = new Map([[10, [conv(1, 10), conv(2, 10)]]])
    const rows = folderRows([10], byFolder, { 10: false }, new Map([[10, 2]]))
    expect(rows).toEqual([foldersHeader(1), { kind: "folder", folderId: 10 }])
  })

  it("defaults to expanded when folderExpanded has no entry", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, {}, new Map([[10, 1]]))
    expect(rows.map((r) => r.kind)).toEqual([
      "section",
      "folder",
      "conversation",
    ])
  })

  it("emits header + empty-hint row for an expanded folder with no visible rows", () => {
    const rows = folderRows([10], new Map(), { 10: true }, new Map([[10, 3]]))
    expect(rows).toEqual([
      foldersHeader(1),
      { kind: "folder", folderId: 10 },
      { kind: "empty", folderId: 10, totalConversationCount: 3 },
    ])
  })

  it("carries the unfiltered total count on the empty-hint row", () => {
    // byFolder is empty (all filtered out) but the folder has 5 conversations
    // total → renderer shows "no unfinished conversations", not "empty folder".
    const rows = folderRows([10], new Map(), { 10: true }, new Map([[10, 5]]))
    const empty = rows.find((r) => r.kind === "empty")
    expect(empty).toMatchObject({ totalConversationCount: 5 })
  })

  it("emits header + each conversation row, passing summary references through", () => {
    const a = conv(1, 10)
    const b = conv(2, 10)
    const byFolder = new Map([[10, [a, b]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 2]]))
    // [folders-header, folder, conv a, conv b]
    expect(rows).toHaveLength(4)
    expect(rows[1]).toEqual({ kind: "folder", folderId: 10 })
    // The exact summary object references survive (identity, not a copy) — this
    // is what keeps the card memo alive through the flat row model.
    expect(
      (rows[2] as { conversation: DbConversationSummary }).conversation
    ).toBe(a)
    expect(
      (rows[3] as { conversation: DbConversationSummary }).conversation
    ).toBe(b)
  })

  it("follows orderedFolderIds order across multiple folders", () => {
    const byFolder = new Map([
      [10, [conv(1, 10)]],
      [20, [conv(2, 20)]],
    ])
    const expanded = { 10: true, 20: false }
    const counts = new Map([
      [10, 1],
      [20, 1],
    ])
    // Folder 20 first (collapsed → header only), then 10 (expanded).
    const rows = folderRows([20, 10], byFolder, expanded, counts)
    expect(rows).toEqual([
      foldersHeader(2),
      { kind: "folder", folderId: 20 },
      { kind: "folder", folderId: 10 },
      // One level under the folder header, like a delegation child.
      { kind: "conversation", conversation: byFolder.get(10)![0], depth: 1 },
    ])
  })

  it("emits the Folders header + empty hint when there are no open folders", () => {
    // folderRows trims the trailing Chat section, so this is just the Folders
    // portion: the header is always present (a permanent entry point) and an
    // expanded empty section shows a single folders-empty hint.
    expect(folderRows([], new Map(), {}, new Map())).toEqual([
      foldersHeader(0),
      { kind: "folders-empty" },
    ])
  })

  it("hides every folder row when the Folders section is collapsed", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows(
      [10],
      byFolder,
      { 10: true },
      new Map([[10, 1]]),
      false
    )
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 1 },
    ])
  })

  it("emits a Pinned section above Folders when conversations are pinned", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const byFolder = new Map([[10, [conv(2, 10)]]])
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder,
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    expect(rows[0]).toEqual({
      kind: "section",
      section: "pinned",
      expanded: true,
      count: 1,
    })
    expect(rows[1]).toEqual({
      kind: "conversation",
      conversation: p1,
      depth: 0,
    })
    expect(rows[2]).toEqual({
      kind: "section",
      section: "folders",
      expanded: true,
      count: 1,
    })
  })

  it("hides pinned conversations when the Pinned section is collapsed", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: false,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    // Pinned section collapsed → header only; the always-present Folders and Chat
    // sections trail (both empty → header + hint).
    expect(rows).toEqual([
      { kind: "section", section: "pinned", expanded: false, count: 1 },
      { kind: "section", section: "folders", expanded: true, count: 0 },
      { kind: "folders-empty" },
      { kind: "section", section: "chats", expanded: true, count: 0 },
      { kind: "chats-empty" },
    ])
  })

  it("omits the Pinned section entirely when nothing is pinned", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 1]]))
    expect(
      rows.some((r) => r.kind === "section" && r.section === "pinned")
    ).toBe(false)
  })

  it("emits a flat Chat section below the folders section", () => {
    const c1 = conv(1, 99)
    const c2 = conv(2, 99)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(3, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [c1, c2],
      chatsExpanded: true,
    })
    const foldersIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "folders"
    )
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    expect(foldersIdx).toBeGreaterThanOrEqual(0)
    expect(chatsIdx).toBeGreaterThan(foldersIdx)
    expect(rows[chatsIdx]).toEqual({
      kind: "section",
      section: "chats",
      expanded: true,
      count: 2,
    })
    expect(rows[chatsIdx + 1]).toEqual({
      kind: "conversation",
      conversation: c1,
      depth: 0,
    })
    expect(rows[chatsIdx + 2]).toEqual({
      kind: "conversation",
      conversation: c2,
      depth: 0,
    })
    // Flat — no folder headers inside the chat section.
    expect(rows.slice(chatsIdx + 1).some((r) => r.kind === "folder")).toBe(
      false
    )
  })

  it("follows sectionOrder for Folders/Chat/Recent, keeping Pinned on top", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(2, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [conv(3, 99)],
      chatsExpanded: true,
      recentConversations: [conv(2, 10)],
      showRecent: true,
      sectionOrder: ["recent", "chats", "folders"],
    })
    // Pinned stays at the very top; the other three follow the given order.
    expect(sectionSequence(rows)).toEqual([
      "pinned",
      "recent",
      "chats",
      "folders",
    ])
  })

  it("places Folders above Chat by default, with no Recent section at all", () => {
    const args = {
      pinned: [] as DbConversationSummary[],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [conv(2, 99)],
      chatsExpanded: true,
    }
    // The explicit default order and the omitted one agree — and neither emits
    // a Recent section, since `showRecent` is off unless a caller opts in.
    expect(sectionSequence(buildRows(args))).toEqual(["folders", "chats"])
    expect(
      sectionSequence(
        buildRows({ ...args, sectionOrder: ["folders", "chats", "recent"] })
      )
    ).toEqual(["folders", "chats"])
  })

  it("normalizes a partial or repeated sectionOrder into a full permutation", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      recentConversations: [conv(1, 10)],
      showRecent: true,
      // Repeated entry + a missing section: "recent" is emitted once, up front,
      // and the omitted sections fall in behind it in default order.
      sectionOrder: ["recent", "recent"],
    })
    expect(sectionSequence(rows)).toEqual(["recent", "folders", "chats"])
  })

  it("always emits the Chat section, with an empty hint when there are no chat conversations", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    // The header is present (count 0) even with no chat conversations — it is a
    // permanent entry point — and an expanded empty section shows a single hint.
    expect(rows[chatsIdx]).toEqual({
      kind: "section",
      section: "chats",
      expanded: true,
      count: 0,
    })
    expect(rows[chatsIdx + 1]).toEqual({ kind: "chats-empty" })
  })

  it("shows only the Chat header (no empty hint) when the empty section is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      // Folders collapsed too, so this test stays focused on the Chat section:
      // both sections show only their header (no empty hint) when collapsed.
      foldersExpanded: false,
      chatConversations: [],
      chatsExpanded: false,
    })
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 0 },
      { kind: "section", section: "chats", expanded: false, count: 0 },
    ])
  })

  it("hides chat conversations when the Chat section is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: false,
      chatConversations: [conv(1, 99)],
      chatsExpanded: false,
    })
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 0 },
      { kind: "section", section: "chats", expanded: false, count: 1 },
    ])
  })

  it("always emits the Folders section, with an empty hint when no folders are open", () => {
    // Mirrors the Chat section: with chats present but no open folders, the
    // Folders header + a single folders-empty hint still render. (The fully-empty
    // initial workspace — no folders AND no conversations — is handled by the
    // list's open-folder call-to-action, not buildRows.)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [conv(1, 99)],
      chatsExpanded: true,
    })
    const foldersIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "folders"
    )
    expect(rows[foldersIdx]).toEqual({
      kind: "section",
      section: "folders",
      expanded: true,
      count: 0,
    })
    expect(rows[foldersIdx + 1]).toEqual({ kind: "folders-empty" })
  })

  // ── Delegation sub-session subtree (recursive expansion) ─────────────────

  it("recurses into an expanded conversation's cached children at depth+1", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const childA = conv(100, 10, { kind: "delegate", parent_id: 1 })
    const childB = conv(101, 10, { kind: "delegate", parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [childA, childB]]]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 1 },
      { kind: "conversation", conversation: childA, depth: 2 },
      { kind: "conversation", conversation: childB, depth: 2 },
    ])
  })

  it("does not recurse when the conversation is collapsed", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const childA = conv(100, 10, { parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set(),
      childrenByParent: new Map([[1, [childA]]]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 1 },
    ])
  })

  it("emits a loading row when expanded but children are not yet fetched", () => {
    const parent = conv(1, 10, { child_count: 3 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map(),
    })
    expect(rows).toContainEqual({
      kind: "subsession-loading",
      parentId: 1,
      depth: 2,
    })
  })

  it("renders nothing extra when expanded children loaded empty (stale count)", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
    })
    expect(rows.some((r) => r.kind === "subsession-loading")).toBe(false)
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 1 },
    ])
  })

  it("recurses grandchildren when nested conversations are expanded", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const child = conv(100, 10, { child_count: 1, parent_id: 1 })
    const grandchild = conv(200, 10, { parent_id: 100 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1, 100]),
      childrenByParent: new Map([
        [1, [child]],
        [100, [grandchild]],
      ]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 1 },
      { kind: "conversation", conversation: child, depth: 2 },
      { kind: "conversation", conversation: grandchild, depth: 3 },
    ])
  })

  it("passes child summary references through untouched (card memo stability)", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const child = conv(100, 10, { parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [child]]]),
    })
    const childRow = rows.find(
      (r) => r.kind === "conversation" && r.conversation.id === 100
    ) as { conversation: DbConversationSummary }
    expect(childRow.conversation).toBe(child)
  })

  it("shows a loading row for an in-flight placeholder (empty array + loading)", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
      childrenLoading: new Set([1]),
    })
    expect(rows).toContainEqual({
      kind: "subsession-loading",
      parentId: 1,
      depth: 2,
    })
  })
})

describe("buildRows — the personal assistants", () => {
  const base = {
    pinned: [],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, [conv(1, 10)]]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, 1]]),
    foldersExpanded: true,
    chatConversations: [],
    chatsExpanded: true,
  }

  it("draws their section first, its one row of them under its header, above the folders", () => {
    const rows = buildRows({
      ...base,
      assistants: { expanded: true, count: 3 },
    })
    expect(rows[0]).toEqual({
      kind: "section",
      section: "assistants",
      expanded: true,
      count: 3,
    })
    expect(rows[1]).toEqual({ kind: "assistants" })
    expect(rows[2]).toMatchObject({ kind: "section", section: "folders" })
  })

  it("keeps only the header of a folded section, and follows the order the owner set", () => {
    const rows = buildRows({
      ...base,
      assistants: { expanded: false, count: 3 },
      sectionOrder: ["folders", "chats", "assistants", "recent"],
    })
    const heads = rows
      .filter((r) => r.kind === "section")
      .map((r) => (r.kind === "section" ? r.section : null))
    expect(heads).toEqual(["folders", "chats", "assistants"])
    expect(rows.some((r) => r.kind === "assistants")).toBe(false)
  })

  it("draws none without them (the row model from before)", () => {
    const rows = buildRows(base)
    expect(
      rows.some(
        (r) =>
          r.kind === "assistants" ||
          (r.kind === "section" && r.section === "assistants")
      )
    ).toBe(false)
  })
})

describe("buildRows — Recent section", () => {
  const baseArgs = {
    pinned: [] as DbConversationSummary[],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, [conv(1, 10)]]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, 1]]),
    foldersExpanded: true,
    chatConversations: [] as DbConversationSummary[],
    chatsExpanded: true,
  }

  it("emits no rows at all — not even a header — when showRecent is off", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [conv(1, 10)],
      showRecent: false,
    })
    expect(sectionSequence(rows)).toEqual(["folders", "chats"])
    expect(rows.some((r) => r.kind === "recent-empty")).toBe(false)
  })

  it("tags its conversation rows `recent` so they don't collide with their twins", () => {
    const c1 = conv(1, 10)
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [c1],
      showRecent: true,
    })
    const matches = rows.filter(
      (r) => r.kind === "conversation" && r.conversation.id === 1
    )
    // The same conversation appears twice: once under its folder (untagged),
    // once in Recent (tagged).
    expect(matches).toEqual([
      { kind: "conversation", conversation: c1, depth: 1 },
      { kind: "conversation", conversation: c1, depth: 0, recent: true },
    ])
  })

  it("tags a Recent parent's lazy-load placeholder and subtree too", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const kid = conv(2, 10)
    const rows = buildRows({
      ...baseArgs,
      byFolder: new Map([[10, [parent]]]),
      recentConversations: [parent],
      showRecent: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [kid]]]),
    })
    // Child rows inherit the flag, otherwise the folder copy and the Recent
    // copy of the same child would share a React key.
    expect(
      rows.filter((r) => r.kind === "conversation" && r.conversation.id === 2)
    ).toEqual([
      { kind: "conversation", conversation: kid, depth: 2 },
      { kind: "conversation", conversation: kid, depth: 1, recent: true },
    ])

    const loadingRows = buildRows({
      ...baseArgs,
      byFolder: new Map([[10, [parent]]]),
      recentConversations: [parent],
      showRecent: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
      childrenLoading: new Set([1]),
    }).filter((r) => r.kind === "subsession-loading")
    expect(loadingRows).toEqual([
      { kind: "subsession-loading", parentId: 1, depth: 2 },
      { kind: "subsession-loading", parentId: 1, depth: 1, recent: true },
    ])
  })

  it("emits an empty hint when shown with nothing in it", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [],
      showRecent: true,
    })
    expect(rows).toContainEqual({ kind: "recent-empty" })
  })

  it("emits only its header while collapsed", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [conv(1, 10)],
      recentExpanded: false,
      showRecent: true,
    })
    expect(rows).toContainEqual({
      kind: "section",
      section: "recent",
      expanded: false,
      count: 1,
    })
    expect(rows.filter((r) => r.kind === "conversation" && r.recent)).toEqual(
      []
    )
  })

  describe("paging", () => {
    const many = Array.from({ length: 5 }, (_, i) => conv(i + 1, 10))

    it("stops at recentLimit and appends a show-more row with the remainder", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
        recentLimit: 2,
      })
      expect(
        rows.filter((r) => r.kind === "conversation" && r.recent).length
      ).toBe(2)
      expect(rows).toContainEqual({ kind: "recent-more", remaining: 3 })
      // The header keeps reporting the TOTAL, not the visible slice.
      expect(rows).toContainEqual({
        kind: "section",
        section: "recent",
        expanded: true,
        count: 5,
      })
    })

    it("omits the show-more row once the limit covers everything", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
        recentLimit: 5,
      })
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    it("emits every conversation when no limit is given", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
      })
      expect(
        rows.filter((r) => r.kind === "conversation" && r.recent).length
      ).toBe(5)
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    it("does not page a collapsed section", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        recentExpanded: false,
        showRecent: true,
        recentLimit: 2,
      })
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    describe("resetting", () => {
      // Enough to page twice over: one full first page, plus a second one.
      const lots = Array.from({ length: RECENT_PAGE_SIZE + 4 }, (_, i) =>
        conv(i + 1, 10)
      )
      const pagedArgs = {
        ...baseArgs,
        byFolder: new Map([[10, lots]]),
        folderTotalCounts: new Map([[10, lots.length]]),
        recentConversations: lots,
        showRecent: true,
      }

      it("leaves the first page un-resettable", () => {
        const rows = buildRows({ ...pagedArgs, recentLimit: RECENT_PAGE_SIZE })
        // Exact equality: nothing to fold back yet, so no `canReset` at all.
        expect(rows).toContainEqual({ kind: "recent-more", remaining: 4 })
      })

      it("marks the footer resettable once past the first page", () => {
        const rows = buildRows({
          ...pagedArgs,
          recentLimit: RECENT_PAGE_SIZE + 2,
        })
        expect(rows).toContainEqual({
          kind: "recent-more",
          remaining: 2,
          canReset: true,
        })
      })

      it("keeps the footer alive after the last page, as a reset-only row", () => {
        // The regression this guards: retiring the row at `remaining === 0`
        // took the only way back to a short list away exactly when the list was
        // longest.
        const rows = buildRows({
          ...pagedArgs,
          recentLimit: RECENT_PAGE_SIZE * 2,
        })
        expect(
          rows.filter((r) => r.kind === "conversation" && r.recent).length
        ).toBe(lots.length)
        expect(rows).toContainEqual({
          kind: "recent-more",
          remaining: 0,
          canReset: true,
        })
      })

      it("drops the reset once a raised limit outlives the rows it revealed", () => {
        // Same raised limit, but the conversations are gone: collapsing back
        // would hide nothing, so the row must not offer it.
        const rows = buildRows({
          ...pagedArgs,
          byFolder: new Map([[10, many]]),
          folderTotalCounts: new Map([[10, many.length]]),
          recentConversations: many,
          recentLimit: RECENT_PAGE_SIZE * 2,
        })
        expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
      })
    })
  })
})

describe("buildRows — Show worktrees container tree", () => {
  // Trim the trailing (always-present) Chat section for exact folder assertions.
  const trimChats = (rows: SidebarRow[]): SidebarRow[] => {
    const i = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return i === -1 ? rows : rows.slice(0, i)
  }

  it("nests a container repo's root sub-group + worktrees, sub-groups at depth 1, sessions at 2", () => {
    const rootConv = conv(1, 10)
    const wtConv = conv(2, 11)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [rootConv]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 1],
        [11, 1],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 }, // container
      { kind: "root-group", folderId: 10 }, // repo's own sessions
      { kind: "conversation", conversation: rootConv, depth: 2 },
      { kind: "folder", folderId: 11 }, // worktree
      { kind: "conversation", conversation: wtConv, depth: 2 },
    ])
  })

  it("hides the whole subtree when the container is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [conv(1, 10)]],
        [11, [conv(2, 11)]],
      ]),
      folderExpanded: { 10: false },
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    // Container header only — no root-group, no worktree rows.
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
    ])
  })

  it("collapses only the root sub-group, leaving worktrees visible", () => {
    const wtConv = conv(2, 11)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [conv(1, 10)]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
      rootGroupCollapsed: new Set([10]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "root-group", folderId: 10 }, // header shown, sessions hidden
      { kind: "folder", folderId: 11 },
      { kind: "conversation", conversation: wtConv, depth: 2 },
    ])
  })

  it("emits an empty hint for an empty root sub-group / worktree", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 4],
        [11, 0],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "root-group", folderId: 10 },
      { kind: "empty", folderId: 10, totalConversationCount: 4 },
      { kind: "folder", folderId: 11 },
      { kind: "empty", folderId: 11, totalConversationCount: 0 },
    ])
  })

  it("renders a repo with no worktree children flat (no root-group), sessions at depth 1", () => {
    const c = conv(1, 20)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10, 20],
      byFolder: new Map([
        [11, [conv(9, 11)]],
        [20, [c]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      // Only repo 10 is a container; repo 20 stays a plain flat folder.
      containerChildren: new Map([[10, [11]]]),
    })
    const trimmed = trimChats(rows)
    // Repo 20 (plain): header + its own session one level in (depth 1) — no root-group.
    expect(trimmed).toContainEqual({ kind: "folder", folderId: 20 })
    expect(trimmed).toContainEqual({
      kind: "conversation",
      conversation: c,
      depth: 1,
    })
    expect(
      trimmed.some((r) => r.kind === "root-group" && r.folderId === 20)
    ).toBe(false)
  })
})

describe("mergeChildrenById", () => {
  it("keeps live events over the snapshot by id and adds new children", () => {
    const snapA = conv(100, 1, { status: "pending" })
    const snapB = conv(102, 1)
    const eventA = conv(100, 1, { status: "completed" }) // newer status, same id
    const eventC = conv(101, 1) // new child absent from the snapshot
    const merged = mergeChildrenById([snapA, snapB], [eventA, eventC])
    // created_at descending / newest-first (the factory derives created_at from
    // id, so higher id == newer)
    expect(merged.map((c) => c.id)).toEqual([102, 101, 100])
    // the live event wins over the snapshot for the shared id
    expect(merged.find((c) => c.id === 100)!.status).toBe("completed")
  })

  it("sorts the snapshot newest-first when nothing is buffered", () => {
    const snap = [conv(100, 1), conv(101, 1)]
    expect(mergeChildrenById(snap, []).map((c) => c.id)).toEqual([101, 100])
  })
})

describe("selectChatConversationsWithReuse", () => {
  it("selects only chat-kind conversations, newest-updated first, excluding pinned", () => {
    const a = conv(1, 99, { kind: "chat" })
    const b = conv(2, 99, { kind: "chat" }) // higher id → later updated_at
    const pinnedChat = conv(3, 99, {
      kind: "chat",
      pinned_at: new Date(5000).toISOString(),
    })
    const folderConv = conv(4, 10)
    const out = selectChatConversationsWithReuse(
      [a, b, pinnedChat, folderConv],
      true,
      []
    )
    expect(out.map((c) => c.id)).toEqual([2, 1])
  })

  it("excludes completed conversations unless showCompleted", () => {
    const done = conv(1, 99, { kind: "chat", status: "completed" })
    const active = conv(2, 99, { kind: "chat" })
    expect(
      selectChatConversationsWithReuse([done, active], false, []).map(
        (c) => c.id
      )
    ).toEqual([2])
    expect(
      selectChatConversationsWithReuse([done, active], true, [])
        .map((c) => c.id)
        .sort()
    ).toEqual([1, 2])
  })

  it("returns the prev array when membership is referentially unchanged", () => {
    const a = conv(1, 99, { kind: "chat" })
    const first = selectChatConversationsWithReuse([a], true, [])
    const second = selectChatConversationsWithReuse([a], true, first)
    expect(second).toBe(first)
  })
})

describe("selectRecentConversationsWithReuse", () => {
  const open = new Set([10])

  it("narrows to chats or to folder sessions when a filter is set", () => {
    const folderConv = conv(1, 10)
    const chatConv = conv(2, 99, { kind: "chat" })
    const pick = (filter: "all" | "chats" | "folders") =>
      selectRecentConversationsWithReuse(
        [folderConv, chatConv],
        true,
        open,
        [],
        filter
      ).map((c) => c.id)
    expect(pick("all")).toEqual([2, 1])
    expect(pick("chats")).toEqual([2])
    expect(pick("folders")).toEqual([1])
  })

  it("narrows to what codeg-cli started under the cli filter", () => {
    const fromCli = conv(1, 10, { source: "cli" })
    const fromWindow = conv(2, 10)
    const chat = conv(3, 99, { kind: "chat" })
    const closedCli = conv(4, 20, { source: "cli" })
    expect(
      selectRecentConversationsWithReuse(
        [fromCli, fromWindow, chat, closedCli],
        true,
        open,
        [],
        "cli"
      ).map((c) => c.id)
    ).toEqual([1])
  })

  it("still drops closed-folder sessions under the folders filter", () => {
    const out = selectRecentConversationsWithReuse(
      [conv(2, 77)],
      true,
      open,
      [],
      "folders"
    )
    expect(out).toEqual([])
  })

  it("mixes folder and chat conversations, newest first, excluding pinned", () => {
    const folderConv = conv(1, 10)
    const chatConv = conv(2, 99, { kind: "chat" }) // higher id → later created_at
    const pinned = conv(3, 10, { pinned_at: new Date(5000).toISOString() })
    const out = selectRecentConversationsWithReuse(
      [folderConv, chatConv, pinned],
      true,
      open,
      []
    )
    // Pinned lives in its own section; the other two interleave by recency.
    expect(out.map((c) => c.id)).toEqual([2, 1])
  })

  it("drops folder conversations whose folder is closed, but never chats", () => {
    const inOpen = conv(1, 10)
    const inClosed = conv(2, 77)
    const chatConv = conv(3, 99, { kind: "chat" })
    const out = selectRecentConversationsWithReuse(
      [inOpen, inClosed, chatConv],
      true,
      open,
      []
    )
    // `list_all_conversations` returns rows for closed folders too; Recent must
    // apply the same reachability rule the Folders section does. Chat
    // conversations live in a hidden folder that is never in the open set.
    expect(out.map((c) => c.id)).toEqual([3, 1])
  })

  it("excludes completed conversations unless showCompleted", () => {
    const done = conv(1, 10, { status: "completed" })
    const active = conv(2, 10)
    expect(
      selectRecentConversationsWithReuse([done, active], false, open, []).map(
        (c) => c.id
      )
    ).toEqual([2])
    expect(
      selectRecentConversationsWithReuse([done, active], true, open, []).map(
        (c) => c.id
      )
    ).toEqual([2, 1])
  })

  it("orders by last activity, not by creation time", () => {
    // A session created long ago but touched this morning must outrank one
    // created moments ago and left alone: that is what "Recent" means.
    const longRunning = conv(1, 10, {
      created_at: new Date(1_000).toISOString(),
      updated_at: new Date(9_000_000).toISOString(),
    })
    const brandNew = conv(2, 10, {
      created_at: new Date(5_000_000).toISOString(),
      updated_at: new Date(5_000_000).toISOString(),
    })
    expect(
      selectRecentConversationsWithReuse(
        [longRunning, brandNew],
        true,
        open,
        []
      ).map((c) => c.id)
    ).toEqual([1, 2])
  })

  it("returns the prev array when membership is referentially unchanged", () => {
    const a = conv(1, 10)
    const first = selectRecentConversationsWithReuse([a], true, open, [])
    const second = selectRecentConversationsWithReuse([a], true, open, first)
    expect(second).toBe(first)
  })
})

describe("selectPinnedWithReuse", () => {
  it("selects only pinned conversations, most-recently-pinned first", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const b = conv(2, 10, { pinned_at: new Date(3000).toISOString() })
    const c = conv(3, 20) // not pinned
    const pinned = selectPinnedWithReuse([a, b, c], [])
    expect(pinned.map((p) => p.id)).toEqual([2, 1])
  })

  it("reuses the previous array when pinned membership is unchanged", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const first = selectPinnedWithReuse([a], [])
    const second = selectPinnedWithReuse([a], first)
    expect(second).toBe(first)
  })

  it("returns a fresh array when a conversation is pinned or unpinned", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const b = conv(2, 10) // unpinned
    const first = selectPinnedWithReuse([a, b], [])
    const bPinned = { ...b, pinned_at: new Date(2000).toISOString() }
    const second = selectPinnedWithReuse([a, bPinned], first)
    expect(second).not.toBe(first)
    // newest pin (b @ 2000) first, then a (@ 1000)
    expect(second.map((p) => p.id)).toEqual([2, 1])
  })
})

describe("flatIndexOfConversation", () => {
  const rows: SidebarRow[] = [
    { kind: "folder", folderId: 10 },
    { kind: "conversation", conversation: conv(1, 10), depth: 0 },
    {
      kind: "conversation",
      conversation: conv(2, 10, { agent_type: "codex" }),
      depth: 0,
    },
    { kind: "folder", folderId: 20 },
    { kind: "empty", folderId: 20, totalConversationCount: 0 },
  ]

  it("returns the flat index of the matching conversation row", () => {
    expect(flatIndexOfConversation(rows, 1)).toBe(1)
    expect(flatIndexOfConversation(rows, 2)).toBe(2)
  })

  it("is -1 for a conversation no row shows", () => {
    expect(flatIndexOfConversation(rows, 99)).toBe(-1)
  })

  it("prefers the canonical row over a Recent duplicate above it", () => {
    // Recent listed first, so the duplicate is the EARLIER match — "locate the
    // active conversation" must still land on the folder row.
    const withRecentFirst: SidebarRow[] = [
      { kind: "section", section: "recent", expanded: true, count: 1 },
      {
        kind: "conversation",
        conversation: conv(1, 10),
        depth: 0,
        recent: true,
      },
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "conversation", conversation: conv(1, 10), depth: 0 },
    ]
    expect(flatIndexOfConversation(withRecentFirst, 1)).toBe(4)
  })

  it("falls back to the Recent row when it is the only occurrence", () => {
    // The folder section is collapsed, so Recent is the one place the row
    // exists — better to scroll there than to give up.
    const recentOnly: SidebarRow[] = [
      { kind: "section", section: "folders", expanded: false, count: 1 },
      { kind: "section", section: "recent", expanded: true, count: 1 },
      {
        kind: "conversation",
        conversation: conv(1, 10),
        depth: 0,
        recent: true,
      },
    ]
    expect(flatIndexOfConversation(recentOnly, 1)).toBe(2)
  })
})

describe("pointerYToTargetIndex", () => {
  it("maps a pointer offset to the row under it", () => {
    // surfaceTop=100, scrollTop=0, rowHeight=32 → y=148 lands in row 1 (132..164)
    expect(pointerYToTargetIndex(148, 100, 0, 32, 5)).toBe(1)
    expect(pointerYToTargetIndex(100, 100, 0, 32, 5)).toBe(0)
  })

  it("accounts for scroll offset", () => {
    // Scrolled down 64px → the same screen Y points two rows lower.
    expect(pointerYToTargetIndex(100, 100, 64, 32, 5)).toBe(2)
  })

  it("clamps above and below the surface", () => {
    expect(pointerYToTargetIndex(0, 100, 0, 32, 5)).toBe(0)
    expect(pointerYToTargetIndex(9999, 100, 0, 32, 5)).toBe(4)
  })

  it("is safe for degenerate inputs", () => {
    expect(pointerYToTargetIndex(150, 100, 0, 32, 0)).toBe(0)
    expect(pointerYToTargetIndex(150, 100, 0, 0, 5)).toBe(0)
  })
})

describe("sticky overlay helpers", () => {
  // F10 expanded (2 convs), F20 collapsed, F30 expanded (empty hint).
  const rows: SidebarRow[] = [
    { kind: "folder", folderId: 10 }, // 0
    { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 1
    { kind: "conversation", conversation: conv(2, 10), depth: 0 }, // 2
    { kind: "folder", folderId: 20 }, // 3
    { kind: "folder", folderId: 30 }, // 4
    { kind: "empty", folderId: 30, totalConversationCount: 0 }, // 5
  ]

  describe("buildOwnerHeaderIndex", () => {
    it("maps every row to the flat index of its owning folder header", () => {
      expect(Array.from(buildOwnerHeaderIndex(rows))).toEqual([
        0, 0, 0, 3, 4, 4,
      ])
    })

    it("returns an empty array for no rows", () => {
      expect(Array.from(buildOwnerHeaderIndex([]))).toEqual([])
    })

    it("treats section headers and pre-folder pinned rows as ownerless (-1)", () => {
      // Pinned section + its conversation precede any folder header, so they
      // must never resolve a folder sticky overlay.
      const withSections: SidebarRow[] = [
        { kind: "section", section: "pinned", expanded: true, count: 1 }, // 0
        { kind: "conversation", conversation: conv(5, 10), depth: 0 }, // 1 (pinned)
        { kind: "section", section: "folders", expanded: true, count: 1 }, // 2
        { kind: "folder", folderId: 10 }, // 3
        { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 4
      ]
      expect(Array.from(buildOwnerHeaderIndex(withSections))).toEqual([
        -1, -1, -1, 3, 3,
      ])
    })

    it("ends a folder's span at the next section header", () => {
      // The Chat / Recent rows below the Folders section belong to no folder:
      // without the reset they would inherit folder 10 and keep its sticky
      // header pinned over a list it has nothing to do with.
      const acrossSections: SidebarRow[] = [
        { kind: "section", section: "folders", expanded: true, count: 1 }, // 0
        { kind: "folder", folderId: 10 }, // 1
        { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 2
        { kind: "section", section: "recent", expanded: true, count: 1 }, // 3
        {
          kind: "conversation",
          conversation: conv(1, 10),
          depth: 0,
          recent: true,
        }, // 4
      ]
      expect(Array.from(buildOwnerHeaderIndex(acrossSections))).toEqual([
        -1, 1, 1, -1, -1,
      ])
    })
  })

  describe("folderHeaderFlatIndices", () => {
    it("lists folder header indices in ascending order", () => {
      expect(folderHeaderFlatIndices(rows)).toEqual([0, 3, 4])
    })

    it("ignores section headers, listing only folder header indices", () => {
      const withSections: SidebarRow[] = [
        { kind: "section", section: "pinned", expanded: true, count: 1 },
        { kind: "conversation", conversation: conv(5, 10), depth: 0 },
        { kind: "section", section: "folders", expanded: true, count: 2 },
        { kind: "folder", folderId: 10 },
        { kind: "folder", folderId: 20 },
      ]
      expect(folderHeaderFlatIndices(withSections)).toEqual([3, 4])
    })
  })

  describe("stickyBoundaryFlatIndices", () => {
    it("collects folder, folder-group, and section indices in ascending order", () => {
      const withBoundaries: SidebarRow[] = [
        { kind: "section", section: "folders", expanded: true, count: 2 }, // 0
        { kind: "folder", folderId: 10 }, // 1
        { kind: "root-group", folderId: 10 }, // 2
        { kind: "conversation", conversation: conv(1, 10), depth: 1 }, // 3
        { kind: "empty", folderId: 10, totalConversationCount: 0 }, // 4
        { kind: "folder-group", groupId: 7, expanded: true }, // 5
        { kind: "folder", folderId: 20 }, // 6
        { kind: "section", section: "recent", expanded: true, count: 0 }, // 7
      ]
      expect(stickyBoundaryFlatIndices(withBoundaries)).toEqual([0, 1, 5, 6, 7])
    })
  })

  describe("nextHeaderAfter", () => {
    it("returns the next header index strictly after the active one", () => {
      const headers = [0, 3, 4]
      expect(nextHeaderAfter(headers, 0)).toBe(3)
      expect(nextHeaderAfter(headers, 3)).toBe(4)
    })

    it("returns null for the last folder", () => {
      expect(nextHeaderAfter([0, 3, 4], 4)).toBeNull()
      expect(nextHeaderAfter([], 0)).toBeNull()
    })
  })

  describe("headerIndexForFolder", () => {
    it("finds the header row index for a folder id", () => {
      expect(headerIndexForFolder(rows, 10)).toBe(0)
      expect(headerIndexForFolder(rows, 30)).toBe(4)
    })

    it("returns -1 when the folder has no header row", () => {
      expect(headerIndexForFolder(rows, 999)).toBe(-1)
    })
  })

  describe("computeStickyState", () => {
    const base = {
      activeHeaderOffset: 0,
      nextHeaderOffset: 96,
      headerHeight: 32,
    }

    it("hides the overlay when the real header is at the top", () => {
      expect(computeStickyState({ ...base, scrollOffset: 0 })).toEqual({
        visible: false,
        translateY: 0,
      })
    })

    it("shows the overlay with no offset mid-folder", () => {
      expect(computeStickyState({ ...base, scrollOffset: 40 })).toEqual({
        visible: true,
        translateY: 0,
      })
    })

    it("pushes the overlay up as the next header enters the handoff window", () => {
      // next header at 96, scrolled to 80 → d=16 (<32) → translateY 16-32 = -16
      expect(computeStickyState({ ...base, scrollOffset: 80 })).toEqual({
        visible: true,
        translateY: -16,
      })
    })

    it("does not push while the next header is a full header height away", () => {
      // d === headerHeight is the exclusive boundary → no push yet.
      expect(computeStickyState({ ...base, scrollOffset: 64 })).toEqual({
        visible: true,
        translateY: 0,
      })
    })

    it("hides the overlay for a collapsed or zero-child folder", () => {
      // Next boundary starts immediately after the 32px header itself.
      expect(
        computeStickyState({
          scrollOffset: 48,
          activeHeaderOffset: 32,
          nextHeaderOffset: 64,
          headerHeight: 32,
        })
      ).toEqual({ visible: false, translateY: 0 })
    })

    it("hides the overlay when scrollOffset reaches or overshoots the next boundary", () => {
      expect(computeStickyState({ ...base, scrollOffset: 96 })).toEqual({
        visible: false,
        translateY: 0,
      })
      expect(computeStickyState({ ...base, scrollOffset: 100 })).toEqual({
        visible: false,
        translateY: 0,
      })
    })

    it("never pushes for the last folder (no next header)", () => {
      expect(
        computeStickyState({
          scrollOffset: 1000,
          activeHeaderOffset: 320,
          nextHeaderOffset: null,
          headerHeight: 32,
        })
      ).toEqual({ visible: true, translateY: 0 })
    })

    it("rounds the handoff offset to whole pixels", () => {
      // d = 95.4 - 80 = 15.4 → round(15.4 - 32) = round(-16.6) = -17
      expect(
        computeStickyState({
          scrollOffset: 80,
          activeHeaderOffset: 0,
          nextHeaderOffset: 95.4,
          headerHeight: 32,
        }).translateY
      ).toBe(-17)
    })
  })
})

describe("applyReorder", () => {
  it("moves an item forward", () => {
    expect(applyReorder([1, 2, 3, 4], 0, 2)).toEqual([2, 3, 1, 4])
  })

  it("moves an item backward", () => {
    expect(applyReorder([1, 2, 3, 4], 3, 1)).toEqual([1, 4, 2, 3])
  })

  it("returns a fresh copy on a no-op move", () => {
    const order = [1, 2, 3]
    const result = applyReorder(order, 1, 1)
    expect(result).toEqual([1, 2, 3])
    expect(result).not.toBe(order)
  })

  it("clamps the destination and ignores an out-of-range source", () => {
    expect(applyReorder([1, 2, 3], 0, 99)).toEqual([2, 3, 1])
    expect(applyReorder([1, 2, 3], 5, 0)).toEqual([1, 2, 3])
  })
})

describe("buildRows under a tag filter (hideEmptyFolders)", () => {
  // The caller narrows the buckets; buildRows only decides what an EMPTY one
  // means. Unfiltered it is "this folder is empty" (a hint row); filtered it is
  // "nothing here matches", and the folder is dropped.
  function rowsFor(args: {
    orderedFolderIds: number[]
    byFolder: Map<number, DbConversationSummary[]>
    hideEmptyFolders: boolean
    containerChildren?: Map<number, number[]>
    layout?: Parameters<typeof buildRows>[0]["layout"]
  }): SidebarRow[] {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: args.orderedFolderIds,
      byFolder: args.byFolder,
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: args.containerChildren,
      layout: args.layout,
      hideEmptyFolders: args.hideEmptyFolders,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return chatsIdx === -1 ? rows : rows.slice(0, chatsIdx)
  }

  const shape = (rows: SidebarRow[]) =>
    rows.map((r) =>
      r.kind === "section"
        ? `section:${r.section}:${r.count}`
        : r.kind === "folder" || r.kind === "root-group" || r.kind === "empty"
          ? `${r.kind}:${r.folderId}`
          : r.kind === "folder-group" || r.kind === "group-empty"
            ? `${r.kind}:${r.groupId}`
            : r.kind === "conversation"
              ? `conv:${r.conversation.id}`
              : r.kind
    )

  it("drops folders with no match and counts only the folders shown", () => {
    const byFolder = new Map([
      [10, [conv(1, 10)]],
      [20, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 30],
          byFolder,
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "conv:1"])
    // Unfiltered, the same buckets keep every folder and hint the empty ones.
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 30],
          byFolder,
          hideEmptyFolders: false,
        })
      )
    ).toEqual([
      "section:folders:3",
      "folder:10",
      "conv:1",
      "folder:20",
      "empty:20",
      "folder:30",
      "empty:30",
    ])
  })

  it("says so when no folder has a match", () => {
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20],
          byFolder: new Map(),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:0", "folders-empty"])
  })

  it("keeps a container for a match in one worktree, and only that worktree", () => {
    const byFolder = new Map([
      [10, []],
      [11, [conv(5, 11)]],
      [12, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10],
          byFolder,
          containerChildren: new Map([[10, [11, 12]]]),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "folder:11", "conv:5"])
  })

  it("keeps a container's own sessions sub-group only when they match", () => {
    const byFolder = new Map([
      [10, [conv(2, 10)]],
      [11, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10],
          byFolder,
          containerChildren: new Map([[10, [11]]]),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "root-group:10", "conv:2"])
  })

  it("drops a group none of whose folders match, and the unmatched members", () => {
    const layout = {
      top: [
        { kind: "group" as const, id: 1 },
        { kind: "group" as const, id: 2 },
        { kind: "folder" as const, id: 30 },
      ],
      membersByGroup: new Map([
        [1, [10, 20]],
        [2, [40]],
      ]),
    }
    const byFolder = new Map([[20, [conv(7, 20)]]])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 40, 30],
          byFolder,
          layout,
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder-group:1", "folder:20", "conv:7"])
  })
})

describe("classifyRecentConversation", () => {
  // Built from LOCAL calendar fields, like the boundaries under test, so the
  // cases hold in every time zone the suite runs in.
  const local = (day: number, hour = 12) =>
    new Date(2026, 10, day, hour).getTime()
  const at = (id: number, ms: number, status = "completed") =>
    conv(id, 10, { status, updated_at: new Date(ms).toISOString() })
  const now = local(21)

  it("puts a running conversation or any tree with a running/awaiting sub-session in priorities whatever its stamp", () => {
    expect(
      classifyRecentConversation(at(1, local(1), "in_progress"), now)
    ).toBe("priorities")
    // Finished its turn: dated like any other.
    expect(
      classifyRecentConversation(at(2, local(21, 9), "pending_review"), now)
    ).toBe("today")

    // Settled root whose DB aggregate reports a running descendant (collapsed / not yet fetched).
    const idleRootWithRunningSummary = conv(3, 10, {
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
      updated_at: new Date(local(1)).toISOString(),
    })
    expect(classifyRecentConversation(idleRootWithRunningSummary, now)).toBe(
      "priorities"
    )
    // Stays in priorities without flickering while lazy child fetch is in flight.
    expect(
      classifyRecentConversation(idleRootWithRunningSummary, now, {
        childrenByParent: new Map([[3, []]]),
        childrenLoading: new Set([3]),
      })
    ).toBe("priorities")

    // Settled root whose loaded nested grandchild is running.
    const idleRoot = conv(4, 10, {
      status: "completed",
      child_count: 1,
      updated_at: new Date(local(1)).toISOString(),
    })
    const settledChild = conv(40, 10, {
      parent_id: 4,
      status: "pending_review",
      child_count: 1,
    })
    const runningGrandchild = conv(400, 10, {
      parent_id: 40,
      status: "in_progress",
    })
    const loadedTree = new Map<number, readonly DbConversationSummary[]>([
      [4, [settledChild]],
      [40, [runningGrandchild]],
    ])
    expect(
      classifyRecentConversation(idleRoot, now, {
        childrenByParent: loadedTree,
      })
    ).toBe("priorities")
    expect(
      collectActiveSubtreeParentIds({
        conversations: [idleRoot],
        childrenByParent: loadedTree,
      })
    ).toEqual(new Set([4, 40]))

    // Once the grandchild settles, live loaded state immediately drops out of priorities.
    const settledTree = new Map<number, readonly DbConversationSummary[]>([
      [4, [settledChild]],
      [40, [{ ...runningGrandchild, status: "pending_review" }]],
    ])
    expect(
      classifyRecentConversation({ ...idleRoot, running_child_count: 1 }, now, {
        childrenByParent: settledTree,
      })
    ).toBe("previous30Days")
    expect(hasConversationActiveDescendant(idleRoot, null, settledTree)).toBe(
      false
    )

    // Awaiting sub-session also pulls the entire tree into priorities.
    expect(
      classifyRecentConversation(idleRoot, now, {
        childrenByParent: settledTree,
        attention: new Map([[400, "question"]]),
      })
    ).toBe("priorities")
  })

  it("keeps one whose sub-agents still work there, not one with a server", () => {
    const left = (kind: "agent" | "shell") => ({
      ...at(1, local(21, 9), "pending_review"),
      background_work: [{ kind, name: "n" }],
    })
    expect(classifyRecentConversation(left("agent"), now)).toBe("priorities")
    expect(classifyRecentConversation(left("shell"), now)).toBe("today")
  })

  it("dates by local calendar day", () => {
    expect(classifyRecentConversation(at(1, local(21, 0)), now)).toBe("today")
    expect(classifyRecentConversation(at(2, local(20, 23)), now)).toBe(
      "yesterday"
    )
    expect(classifyRecentConversation(at(3, local(20, 0)), now)).toBe(
      "yesterday"
    )
    expect(classifyRecentConversation(at(4, local(19, 23)), now)).toBe(
      "previous7Days"
    )
    expect(classifyRecentConversation(at(5, local(15, 0)), now)).toBe(
      "previous7Days"
    )
    expect(classifyRecentConversation(at(6, local(14, 23)), now)).toBe(
      "previous30Days"
    )
    expect(
      classifyRecentConversation(at(7, new Date(2026, 9, 23).getTime()), now)
    ).toBe("previous30Days")
    expect(
      classifyRecentConversation(
        at(8, new Date(2026, 9, 22, 23).getTime()),
        now
      )
    ).toBe("older")
  })

  it("treats an unparseable stamp as older", () => {
    const broken = conv(1, 10, { updated_at: "", created_at: "garbage" })
    expect(classifyRecentConversation(broken, now)).toBe("older")
  })
})

describe("buildRows Recent time grouping", () => {
  const local = (day: number, hour = 12) =>
    new Date(2026, 10, day, hour).toISOString()
  const now = new Date(2026, 10, 21, 12).getTime()
  const base = {
    pinned: [],
    pinnedExpanded: false,
    orderedFolderIds: [],
    byFolder: new Map(),
    folderExpanded: {},
    folderTotalCounts: new Map(),
    foldersExpanded: false,
    chatConversations: [],
    chatsExpanded: false,
    recentExpanded: true,
    showRecent: true,
    currentTime: now,
  }
  // Just the Recent section's rows, from its own header on.
  const recentKeys = (rows: readonly SidebarRow[]) =>
    rows
      .slice(
        rows.findIndex((r) => r.kind === "section" && r.section === "recent")
      )
      .map(key)
  const key = (r: SidebarRow): string =>
    r.kind === "recent-time-group"
      ? `group:${r.groupId}:${r.count}`
      : r.kind === "conversation"
        ? `conv:${r.conversation.id}`
        : r.kind
  // Ordered by updated_at desc, as selectRecentConversationsWithReuse hands
  // them over.
  const recentConversations = [
    conv(1, 10, { status: "completed", updated_at: local(21, 11) }),
    conv(2, 10, { status: "in_progress", updated_at: local(21, 10) }),
    conv(3, 10, { status: "completed", updated_at: local(21, 9) }),
    conv(4, 10, { status: "completed", updated_at: local(17) }),
    conv(5, 10, { status: "completed", updated_at: local(1) }),
  ]

  it("heads each non-empty group, running ones first, empty ones omitted", () => {
    const rows = buildRows({
      ...base,
      recentConversations,
      recentGroupingMode: "time",
    })
    expect(recentKeys(rows)).toEqual([
      "section",
      "group:priorities:1",
      "conv:2",
      "group:today:2",
      "conv:1",
      "conv:3",
      "group:previous7Days:1",
      "conv:4",
      "group:previous30Days:1",
      "conv:5",
    ])
  })

  it("groups only the shown page and counts only its rows", () => {
    const rows = buildRows({
      ...base,
      recentConversations,
      recentLimit: 3,
      recentGroupingMode: "time",
    })
    expect(recentKeys(rows)).toEqual([
      "section",
      "group:priorities:1",
      "conv:2",
      "group:today:2",
      "conv:1",
      "conv:3",
      "recent-more",
    ])
  })

  it("flat mode keeps the plain updated_at run with no headings", () => {
    const rows = buildRows({
      ...base,
      recentConversations,
      recentGroupingMode: "flat",
    })
    expect(recentKeys(rows)).toEqual([
      "section",
      "conv:1",
      "conv:2",
      "conv:3",
      "conv:4",
      "conv:5",
    ])
  })

  it("pulls an older root and its entire running sub-session tree into priorities even past recentLimit and showCompleted=false", () => {
    const completedOldRoot = conv(99, 10, {
      status: "completed",
      child_count: 2,
      running_child_count: 1,
      updated_at: local(1),
    })
    const settledSibling = conv(991, 10, {
      parent_id: 99,
      status: "completed",
    })
    const runningAskChild = conv(992, 10, {
      parent_id: 99,
      kind: "ask",
      status: "in_progress",
    })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [99, [runningAskChild, settledSibling]],
    ])
    const openFolders = new Set([10])
    const idleNewer = [
      conv(1, 10, { status: "pending_review", updated_at: local(21, 11) }),
      conv(3, 10, { status: "pending_review", updated_at: local(21, 9) }),
      conv(4, 10, { status: "pending_review", updated_at: local(17) }),
    ]
    const selected = selectRecentConversationsWithReuse(
      [...idleNewer, completedOldRoot],
      false,
      openFolders,
      [],
      "all",
      null,
      childrenByParent
    )
    // Admitted despite root status === "completed" and showCompleted === false.
    expect(selected.map((c) => c.id)).toEqual([1, 3, 4, 99])

    // Even with recentLimit=2 (root #99 is 4th by updated_at!), the running
    // tree is pulled onto page 1 under "priorities" ("进行中") with all children.
    const rows = buildRows({
      ...base,
      recentConversations: selected,
      recentLimit: 2,
      recentGroupingMode: "time",
      conversationExpanded: new Set([99]),
      childrenByParent,
    })
    expect(recentKeys(rows)).toEqual([
      "section",
      "group:priorities:1",
      "conv:99",
      "conv:992",
      "conv:991",
      "group:today:1",
      "conv:1",
      "recent-more",
    ])
  })
})

describe("buildRows — per-folder preview limit", () => {
  const folderConvs = Array.from({ length: 8 }, (_, i) => conv(i + 1, 10))
  const previewBase = {
    pinned: [],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, folderConvs]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, folderConvs.length]]),
    foldersExpanded: true,
    chatConversations: [],
    chatsExpanded: true,
  }

  it("caps a folder to folderPreviewLimit and appends a folder-more row", () => {
    const rows = buildRows({
      ...previewBase,
      folderPreviewLimit: 5,
    })
    const convIds = rows
      .filter((r) => r.kind === "conversation")
      .map((r) => r.conversation.id)
    expect(convIds).toEqual([1, 2, 3, 4, 5])
    expect(rows).toContainEqual({
      kind: "folder-more",
      folderId: 10,
      depth: 1,
      remaining: 3,
    })
  })

  it("keeps the active tail conversation visible and reduces remaining count", () => {
    const rows = buildRows({
      ...previewBase,
      folderPreviewLimit: 5,
      activeConversation: { id: 7 },
    })
    const convIds = rows
      .filter((r) => r.kind === "conversation")
      .map((r) => r.conversation.id)
    expect(convIds).toEqual([1, 2, 3, 4, 5, 7])
    expect(rows).toContainEqual({
      kind: "folder-more",
      folderId: 10,
      depth: 1,
      remaining: 2,
    })
  })

  it("shows all sessions plus Show less row when folderShowAll contains the folder", () => {
    const rows = buildRows({
      ...previewBase,
      folderPreviewLimit: 5,
      folderShowAll: new Set([10]),
    })
    const convIds = rows
      .filter((r) => r.kind === "conversation")
      .map((r) => r.conversation.id)
    expect(convIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(rows).toContainEqual({
      kind: "folder-more",
      folderId: 10,
      depth: 1,
      remaining: 0,
    })
  })

  it("indents folder-more at depth 2 inside a custom folder group", () => {
    const rows = buildRows({
      ...previewBase,
      folderPreviewLimit: 5,
      layout: {
        top: [{ kind: "group", id: 100 }],
        membersByGroup: new Map([[100, [10]]]),
      },
    })
    expect(rows).toContainEqual({
      kind: "folder-more",
      folderId: 10,
      depth: 2,
      remaining: 3,
    })
  })

  it("indents folder-more at depth 2 under a worktree", () => {
    const worktreeConvs = Array.from({ length: 7 }, (_, i) => conv(i + 20, 11))
    const rows = buildRows({
      ...previewBase,
      orderedFolderIds: [10, 11],
      byFolder: new Map([
        [10, []],
        [11, worktreeConvs],
      ]),
      folderTotalCounts: new Map([
        [10, 0],
        [11, worktreeConvs.length],
      ]),
      containerChildren: new Map([[10, [11]]]),
      folderPreviewLimit: 5,
    })
    expect(rows).toContainEqual({
      kind: "folder-more",
      folderId: 11,
      depth: 2,
      remaining: 2,
    })
  })

  it("keeps a tail conversation with a running sub-session visible in capped folders and admits active chat trees when showCompleted is false", () => {
    const tailRunningSubtree = conv(8, 10, {
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
    })
    const convsWithRunningTail = [
      ...folderConvs.slice(0, 7),
      tailRunningSubtree,
    ]
    const rows = buildRows({
      ...previewBase,
      byFolder: new Map([[10, convsWithRunningTail]]),
      folderPreviewLimit: 5,
    })
    const convIds = rows
      .filter((r) => r.kind === "conversation")
      .map((r) => r.conversation.id)
    expect(convIds).toEqual([1, 2, 3, 4, 5, 8])

    const completedChatWithRunningChild = conv(50, 500, {
      kind: "chat",
      status: "completed",
      child_count: 1,
      running_child_count: 1,
    })
    const completedIdleChat = conv(51, 500, {
      kind: "chat",
      status: "completed",
    })
    expect(
      selectChatConversationsWithReuse(
        [completedChatWithRunningChild, completedIdleChat],
        false,
        []
      ).map((c) => c.id)
    ).toEqual([50])
    expect(isConversationActive(completedChatWithRunningChild)).toBe(true)
  })

  it("refreshes group update time from sub-sessions across Folder, Recent, Chat, Activity, and row timestamps", () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const fiveDaysAgo = new Date(2026, 11, 14, 9, 0, 0).toISOString()
    const twoHoursAgo = new Date(2026, 11, 19, 13, 0, 0).toISOString()
    const tenMinutesAgo = new Date(2026, 11, 19, 14, 50, 0).toISOString()
    const oneMinuteAgo = new Date(2026, 11, 19, 14, 59, 0).toISOString()

    // Collapsed root carrying backend-aggregated `tree_updated_at` outranks a
    // sibling whose own `updated_at` is newer than root's own `updated_at`.
    const rootWithCollapsedSubsession = conv(101, 10, {
      status: "pending_review",
      created_at: fiveDaysAgo,
      updated_at: fiveDaysAgo,
      tree_updated_at: tenMinutesAgo,
      child_count: 1,
    })
    const middaySibling = conv(102, 10, {
      status: "pending_review",
      created_at: twoHoursAgo,
      updated_at: twoHoursAgo,
    })

    expect(conversationTreeUpdatedAt(rootWithCollapsedSubsession)).toBe(
      tenMinutesAgo
    )
    expect(
      groupByFolderWithReuse(
        [middaySibling, rootWithCollapsedSubsession],
        "updated",
        new Map()
      )
        .get(10)
        ?.map((c) => c.id)
    ).toEqual([101, 102])
    expect(
      selectRecentConversationsWithReuse(
        [middaySibling, rootWithCollapsedSubsession],
        true,
        new Set([10]),
        []
      ).map((c) => c.id)
    ).toEqual([101, 102])
    expect(classifyRecentConversation(rootWithCollapsedSubsession, now)).toBe(
      "today"
    )
    expect(
      classifyActivityConversation(rootWithCollapsedSubsession, null, now)
        .groupId
    ).toBe("today")

    // Loaded descendant in `childrenByParent` advances the group's update time
    // even further (e.g. optimistic child status tick before ancestor upsert).
    const olderRoot = conv(103, 10, {
      status: "pending_review",
      created_at: fiveDaysAgo,
      updated_at: fiveDaysAgo,
      child_count: 1,
    })
    const newerLoadedChild = conv(203, 10, {
      status: "pending_review",
      parent_id: 103,
      created_at: oneMinuteAgo,
      updated_at: oneMinuteAgo,
    })
    const childrenByParent = new Map([[103, [newerLoadedChild]]])

    expect(conversationTreeUpdatedAt(olderRoot, childrenByParent)).toBe(
      oneMinuteAgo
    )
    expect(
      groupByFolderWithReuse(
        [rootWithCollapsedSubsession, middaySibling, olderRoot],
        "updated",
        new Map(),
        undefined,
        childrenByParent
      )
        .get(10)
        ?.map((c) => c.id)
    ).toEqual([103, 101, 102])
    expect(
      selectActivityConversationsWithReuse(
        [middaySibling, rootWithCollapsedSubsession, olderRoot],
        true,
        new Set([10]),
        null,
        [],
        childrenByParent
      ).map((c) => c.id)
    ).toEqual([103, 101, 102])

    // Root row timestamp always reflects the parent's own timestamp (never a
    // child's `tree_updated_at`), while sorting and grouping above still use
    // `conversationTreeUpdatedAt`, and child rows keep reading `created_at`.
    const rootFolderRow: ConversationRow = {
      kind: "conversation",
      conversation: olderRoot,
      depth: 1,
    }
    const childRow: ConversationRow = {
      kind: "conversation",
      conversation: newerLoadedChild,
      depth: 2,
    }
    expect(conversationRowTimestamp(rootFolderRow, "updated")).toBe(fiveDaysAgo)
    expect(conversationRowTimestamp(rootFolderRow, "created")).toBe(
      olderRoot.created_at
    )
    expect(
      conversationRowTimestamp({ ...rootFolderRow, recent: true }, "created")
    ).toBe(fiveDaysAgo)
    expect(
      conversationRowTimestamp({ ...rootFolderRow, activity: true }, "created")
    ).toBe(fiveDaysAgo)
    expect(conversationRowTimestamp(childRow, "updated")).toBe(oneMinuteAgo)

    // Upward `parentByConversationId` detects awaiting nested descendants before
    // `childrenByParent` is expanded.
    const parentByConversationId = new Map<number, number>([
      [203, 103],
      [303, 203],
    ])
    expect(
      isConversationTreeAwaiting(
        olderRoot,
        new Map([[303, "question"]]),
        undefined,
        parentByConversationId
      )
    ).toBe(true)
  })

  it("reveals additional dated Recent conversations on the first Show more increment even when priority rows exceed two pages", () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const yesterdayIso = new Date(2026, 11, 18, 12, 0, 0).toISOString()
    const activeRoots = Array.from({ length: 22 }, (_, i) =>
      conv(800 + i, 10, {
        status: "pending_review",
        child_count: 1,
        running_child_count: 1,
        updated_at: new Date(now - (i + 1) * MINUTE).toISOString(),
      })
    )
    const settledRoots = Array.from({ length: 15 }, (_, i) =>
      conv(900 + i, 10, {
        status: "pending_review",
        updated_at: yesterdayIso,
      })
    )
    const recentList = [...activeRoots, ...settledRoots]

    const page1 = buildRows({
      ...previewBase,
      showRecent: true,
      recentExpanded: true,
      recentConversations: recentList,
      recentLimit: RECENT_PAGE_SIZE,
      currentTime: now,
    })
    const page1RecentConvs = page1.filter(
      (r): r is ConversationRow =>
        r.kind === "conversation" && Boolean(r.recent)
    )
    expect(page1RecentConvs).toHaveLength(22)
    expect(page1).toContainEqual({ kind: "recent-more", remaining: 15 })

    // First "Show more" click (`recentLimit = 20`) immediately reveals 10 dated rows.
    const page2 = buildRows({
      ...previewBase,
      showRecent: true,
      recentExpanded: true,
      recentConversations: recentList,
      recentLimit: RECENT_PAGE_SIZE * 2,
      currentTime: now,
    })
    const page2RecentConvs = page2.filter(
      (r): r is ConversationRow =>
        r.kind === "conversation" && Boolean(r.recent)
    )
    expect(page2RecentConvs).toHaveLength(32)
    expect(page2).toContainEqual({
      kind: "recent-more",
      remaining: 5,
      canReset: true,
    })
  })
})

describe("per-session subtree counts", () => {
  it("counts running sessions accurately across loaded, unloaded, loading, and settled subtrees", () => {
    // Root running + unloaded running child = 2.
    expect(
      countConversationTreeRunning(
        conv(1, 10, { status: "in_progress", running_child_count: 1 })
      )
    ).toBe(2)

    // Idle root + 2 unloaded running children = 2.
    expect(
      countConversationTreeRunning(
        conv(2, 10, { status: "pending_review", running_child_count: 2 })
      )
    ).toBe(2)

    // Running root + loaded running child + unloaded running grandchild = 3.
    const root = conv(3, 10, {
      status: "in_progress",
      child_count: 1,
      running_child_count: 2,
    })
    const loadedChild = conv(31, 10, {
      parent_id: 3,
      status: "in_progress",
      child_count: 1,
      running_child_count: 1,
    })
    expect(
      countConversationTreeRunning(root, new Map([[3, [loadedChild]]]))
    ).toBe(3)

    // In-flight fetch with partial buffer preserves the DB aggregate floor.
    const loadingRoot = conv(4, 10, {
      status: "pending_review",
      child_count: 2,
      running_child_count: 2,
    })
    const partialChild = conv(41, 10, {
      parent_id: 4,
      status: "in_progress",
    })
    expect(
      countConversationTreeRunning(
        loadingRoot,
        new Map([[4, [partialChild]]]),
        new Set([4])
      )
    ).toBe(2)

    // Loaded & settled children override a stale DB running_child_count.
    const settledRoot = conv(5, 10, {
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
    })
    const settledChild = conv(51, 10, {
      parent_id: 5,
      status: "pending_review",
    })
    expect(
      countConversationTreeRunning(settledRoot, new Map([[5, [settledChild]]]))
    ).toBe(0)
  })

  it("counts awaiting and unchecked sessions across a tree without double-counting", () => {
    const root = conv(10, 10, { child_count: 2 })
    const childA = conv(11, 10, { parent_id: 10 })
    const childB = conv(12, 10, { parent_id: 10 })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [10, [childA, childB]],
    ])
    const parentByConversationId = new Map<number, number>([
      [11, 10],
      [12, 10],
      [13, 12],
    ])

    // Root + loaded childA + unloaded grandchild 13 = 3 awaiting (childA deduped).
    expect(
      countConversationTreeAwaiting(
        root,
        new Map([
          [10, "permission"],
          [11, "question"],
          [13, "plan"],
        ]),
        childrenByParent,
        parentByConversationId
      )
    ).toBe(3)

    // Loaded childA + loaded childB + unloaded grandchild 13 = 3 unchecked (deduped).
    expect(
      countConversationTreeUnchecked(
        root,
        new Set([11, 12, 13]),
        childrenByParent,
        parentByConversationId
      )
    ).toBe(3)
  })

  it("counts a background child once, even while a source choice and an unread marker overlap", () => {
    const root = conv(10, 1, {
      status: "completed",
      child_count: 1,
      running_child_count: 1,
    })
    const child = conv(11, 1, {
      parent_id: 10,
      status: "pending_review",
      background_work: [{ kind: "agent", name: "worker" }],
    })
    const childrenByParent = new Map([[10, [child]]])
    const attention = new Map([[11, "source" as const]])
    const now = Date.now()
    expect(countConversationTreeRunning(root, childrenByParent)).toBe(1)
    expect(
      countConversationTreePriority(
        root,
        attention,
        childrenByParent,
        new Set([10]),
        new Map([[11, 10]]),
        new Set([11])
      )
    ).toBe(1)
    expect(classifyRecentConversation(root, now, { childrenByParent })).toBe(
      "priorities"
    )
    expect(
      classifyActivityConversation(root, null, now, childrenByParent).groupId
    ).toBe("priorities")
    const interrupted = new Map([
      [10, [{ ...child, cut_off_at: "2026-12-29T12:34:00Z" }]],
    ])
    expect(countConversationTreeRunning(root, interrupted)).toBe(0)
    expect(countConversationTreePriority(root, attention, interrupted)).toBe(1)
  })

  it("counts priority sessions without double-counting blocked running nodes and counts disjoint unchecked children", () => {
    // Loaded root both in_progress AND awaiting counts once.
    const loadedBoth = conv(20, 10, { status: "in_progress" })
    expect(
      countConversationTreePriority(
        loadedBoth,
        new Map([[20, "permission"]]),
        new Map(),
        new Set(),
        new Map(),
        new Set([20])
      )
    ).toBe(1)

    // Unloaded running child that is also awaiting counts once via max().
    const rootUnloadedBoth = conv(21, 10, {
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
    })
    expect(
      countConversationTreePriority(
        rootUnloadedBoth,
        new Map([[211, "permission"]]),
        new Map(),
        new Set(),
        new Map([[211, 21]]),
        new Set()
      )
    ).toBe(1)

    // Unloaded running child + disjoint unloaded unchecked child = 2.
    const rootDisjoint = conv(22, 10, {
      status: "pending_review",
      child_count: 2,
      running_child_count: 1,
    })
    expect(
      countConversationTreePriority(
        rootDisjoint,
        null,
        new Map(),
        new Set(),
        new Map([[222, 22]]),
        new Set([222])
      )
    ).toBe(2)

    // Partially loaded fetch keeps total accurate via missingRunning floor.
    const loadingRoot = conv(23, 10, {
      status: "pending_review",
      child_count: 2,
      running_child_count: 2,
    })
    const bufferedChild = conv(231, 10, {
      parent_id: 23,
      status: "in_progress",
    })
    expect(
      countConversationTreePriority(
        loadingRoot,
        null,
        new Map([[23, [bufferedChild]]]),
        new Set([23]),
        new Map(),
        new Set()
      )
    ).toBe(2)
  })

  it("reports per-session count on Recent priorities header while keeping root-based pagination", () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const tree1Root = conv(30, 10, {
      status: "in_progress",
      child_count: 1,
      running_child_count: 1,
      updated_at: new Date(now - 5 * MINUTE).toISOString(),
    })
    const tree1Child = conv(31, 10, {
      parent_id: 30,
      status: "in_progress",
    })
    const tree2Root = conv(32, 10, {
      status: "in_progress",
      updated_at: new Date(now - 4 * MINUTE).toISOString(),
    })
    const idleSettled = Array.from({ length: 10 }, (_, i) =>
      conv(40 + i, 10, {
        status: "pending_review",
        updated_at: new Date(now - (10 + i) * MINUTE).toISOString(),
      })
    )

    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map(),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      recentConversations: [tree2Root, tree1Root, ...idleSettled],
      recentExpanded: true,
      showRecent: true,
      recentLimit: RECENT_PAGE_SIZE,
      recentGroupingMode: "time",
      conversationExpanded: new Set([30]),
      childrenByParent: new Map([[30, [tree1Child]]]),
      currentTime: now,
    })

    const prioritiesHeader = rows.find(
      (r) => r.kind === "recent-time-group" && r.groupId === "priorities"
    )
    expect(prioritiesHeader).toEqual({
      kind: "recent-time-group",
      groupId: "priorities",
      count: 3,
    })
    // Pagination quota still counts 2 root priority rows (leaving 8 dated rows on page 1, 2 remaining).
    const recentMore = rows.find((r) => r.kind === "recent-more")
    expect(recentMore).toEqual({ kind: "recent-more", remaining: 2 })
  })
})

describe("active sub-session peeking", () => {
  const makeCtx = (
    overrides: Partial<SubsessionVisibilityContext> = {}
  ): SubsessionVisibilityContext => ({
    conversationExpanded: new Set(),
    childrenByParent: new Map(),
    childrenLoading: new Set(),
    attention: null,
    parentByConversationId: new Map(),
    uncheckedIds: new Set(),
    sessionRetainedChildIds: new Set(),
    ...overrides,
  })

  const buildFolderRows = (
    roots: readonly DbConversationSummary[],
    overrides: Partial<Parameters<typeof buildRows>[0]> = {}
  ) =>
    buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [...roots]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, roots.length]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      ...overrides,
    }).filter((r): r is ConversationRow => r.kind === "conversation")

  it("peeks only running, awaiting, or unchecked children when collapsed and reveals all siblings when expanded", () => {
    const parent = conv(1, 10, { child_count: 3, running_child_count: 1 })
    const runningChild = conv(11, 10, { parent_id: 1, status: "in_progress" })
    const settledChildA = conv(12, 10, {
      parent_id: 1,
      status: "pending_review",
    })
    const settledChildB = conv(13, 10, { parent_id: 1, status: "completed" })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [runningChild, settledChildA, settledChildB]],
    ])

    // Collapsed: only the running child peeks out.
    expect(
      buildFolderRows([parent], { childrenByParent }).map(
        (r) => r.conversation.id
      )
    ).toEqual([1, 11])

    // Expanded: all three siblings are visible.
    expect(
      buildFolderRows([parent], {
        childrenByParent,
        conversationExpanded: new Set([1]),
      }).map((r) => r.conversation.id)
    ).toEqual([1, 11, 12, 13])

    // Collapsing again hides settled siblings while keeping the running child visible.
    expect(
      buildFolderRows([parent], {
        childrenByParent,
        conversationExpanded: new Set(),
      }).map((r) => r.conversation.id)
    ).toEqual([1, 11])

    // Awaiting and unchecked children also peek when collapsed.
    const awaitingParent = conv(2, 10, { child_count: 2 })
    const awaitingChild = conv(21, 10, {
      parent_id: 2,
      status: "pending_review",
    })
    const uncheckedChild = conv(22, 10, {
      parent_id: 2,
      kind: "ask",
      status: "pending_review",
    })
    const settledOther = conv(23, 10, {
      parent_id: 2,
      status: "completed",
    })
    expect(
      buildFolderRows([awaitingParent], {
        childrenByParent: new Map([
          [2, [awaitingChild, uncheckedChild, settledOther]],
        ]),
        attention: new Map([[21, "permission"]]),
        uncheckedIds: new Set([22]),
      }).map((r) => r.conversation.id)
    ).toEqual([2, 21, 22])
  })

  it("peeks only the active branch in a multi-level tree without revealing settled siblings", () => {
    const root = conv(1, 10, { child_count: 2, running_child_count: 1 })
    const branch = conv(10, 10, {
      parent_id: 1,
      child_count: 2,
      running_child_count: 1,
    })
    const settledSibling = conv(11, 10, { parent_id: 1, status: "completed" })
    const runningGrandchild = conv(100, 10, {
      parent_id: 10,
      status: "in_progress",
    })
    const settledGrandchild = conv(101, 10, {
      parent_id: 10,
      status: "completed",
    })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [branch, settledSibling]],
      [10, [runningGrandchild, settledGrandchild]],
    ])

    expect(
      buildFolderRows([root], { childrenByParent }).map(
        (r) => `${r.conversation.id}@${r.depth}`
      )
    ).toEqual(["1@1", "10@2", "100@3"])
  })

  it("keeps session-retained descendants visible under collapsed parents without counting them as priorities", () => {
    const root = conv(1, 10, { status: "pending_review", child_count: 2 })
    const branch = conv(10, 10, {
      parent_id: 1,
      status: "pending_review",
      child_count: 1,
    })
    const settledSibling = conv(11, 10, { parent_id: 1, status: "completed" })
    const finishedGrandchild = conv(100, 10, {
      parent_id: 10,
      kind: "delegate",
      status: "pending_review",
    })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [branch, settledSibling]],
      [10, [finishedGrandchild]],
    ])
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()

    const rows = buildFolderRows([root], {
      childrenByParent,
      sessionRetainedChildIds: new Set([100]),
    })
    expect(rows.map((r) => `${r.conversation.id}@${r.depth}`)).toEqual([
      "1@1",
      "10@2",
      "100@3",
    ])

    // Retention is strictly display-only: the settled tree does not enter Priorities.
    expect(
      classifyRecentConversation(root, now, { childrenByParent })
    ).not.toBe("priorities")
    expect(countConversationTreeRunning(root, childrenByParent)).toBe(0)
  })

  it("computes toggle visibility and state across unloaded, active, retained, and empty subtrees", () => {
    // Unloaded 1/1 running child hides toggle to avoid flicker while loading.
    const soleRunningUnloaded = conv(1, 10, {
      child_count: 1,
      running_child_count: 1,
    })
    expect(getSubsessionToggleState(soleRunningUnloaded, makeCtx())).toEqual({
      canToggle: false,
      expanded: false,
    })

    // Unloaded 2-child parent with 1 running descendant stays expandable.
    const multiUnloaded = conv(2, 10, {
      child_count: 2,
      running_child_count: 1,
    })
    expect(getSubsessionToggleState(multiUnloaded, makeCtx())).toEqual({
      canToggle: true,
      expanded: false,
    })

    // Loaded 1/1 running child hides toggle (nothing collapsible).
    const runningChild = conv(11, 10, { parent_id: 1, status: "in_progress" })
    expect(
      getSubsessionToggleState(
        soleRunningUnloaded,
        makeCtx({ childrenByParent: new Map([[1, [runningChild]]]) })
      )
    ).toEqual({ canToggle: false, expanded: false })

    // Loaded 1 running + 1 settled: collapsed -> Expand, expanded -> Collapse.
    const settledChild = conv(22, 10, { parent_id: 2, status: "completed" })
    const mixedChildren = new Map<number, readonly DbConversationSummary[]>([
      [
        2,
        [conv(21, 10, { parent_id: 2, status: "in_progress" }), settledChild],
      ],
    ])
    expect(
      getSubsessionToggleState(
        multiUnloaded,
        makeCtx({ childrenByParent: mixedChildren })
      )
    ).toEqual({ canToggle: true, expanded: false })
    expect(
      getSubsessionToggleState(
        multiUnloaded,
        makeCtx({
          childrenByParent: mixedChildren,
          conversationExpanded: new Set([2]),
        })
      )
    ).toEqual({ canToggle: true, expanded: true })

    // 1/1 just-finished retained child shows Collapse so one click hides it.
    const finishedChild = conv(11, 10, {
      parent_id: 1,
      kind: "delegate",
      status: "pending_review",
    })
    expect(
      getSubsessionToggleState(
        soleRunningUnloaded,
        makeCtx({
          childrenByParent: new Map([[1, [finishedChild]]]),
          sessionRetainedChildIds: new Set([11]),
        })
      )
    ).toEqual({ canToggle: true, expanded: true })

    // 1 just-finished retained + 1 hidden settled child, collapsed -> Expand.
    const retainedPlusHidden = new Map<
      number,
      readonly DbConversationSummary[]
    >([
      [
        2,
        [
          conv(21, 10, {
            parent_id: 2,
            kind: "delegate",
            status: "pending_review",
          }),
          settledChild,
        ],
      ],
    ])
    expect(
      getSubsessionToggleState(
        multiUnloaded,
        makeCtx({
          childrenByParent: retainedPlusHidden,
          sessionRetainedChildIds: new Set([21]),
        })
      )
    ).toEqual({ canToggle: true, expanded: false })

    // Settled empty list (stale child_count) hides toggle.
    expect(
      getSubsessionToggleState(
        soleRunningUnloaded,
        makeCtx({ childrenByParent: new Map([[1, []]]) })
      )
    ).toEqual({ canToggle: false, expanded: false })

    // Partially buffered fetch while loading reflects manual expansion immediately.
    const partialBuffer = new Map<number, readonly DbConversationSummary[]>([
      [2, [conv(21, 10, { parent_id: 2, status: "in_progress" })]],
    ])
    expect(
      getSubsessionToggleState(
        multiUnloaded,
        makeCtx({
          childrenByParent: partialBuffer,
          childrenLoading: new Set([2]),
          conversationExpanded: new Set([2]),
        })
      )
    ).toEqual({ canToggle: true, expanded: true })
    expect(
      getSubsessionToggleState(
        multiUnloaded,
        makeCtx({
          childrenByParent: partialBuffer,
          childrenLoading: new Set([2]),
        })
      )
    ).toEqual({ canToggle: true, expanded: false })
  })

  it("collects only settled retained descendants while preserving running or awaiting ones", () => {
    const runningChild = conv(11, 10, { parent_id: 1, status: "in_progress" })
    const awaitingChild = conv(12, 10, {
      parent_id: 1,
      status: "pending_review",
      child_count: 1,
    })
    const settledRetainedChild = conv(13, 10, {
      parent_id: 1,
      kind: "delegate",
      status: "pending_review",
    })
    const settledRetainedGrandchild = conv(121, 10, {
      parent_id: 12,
      kind: "delegate",
      status: "pending_review",
    })
    const ctx = makeCtx({
      childrenByParent: new Map<number, readonly DbConversationSummary[]>([
        [1, [runningChild, awaitingChild, settledRetainedChild]],
        [12, [settledRetainedGrandchild]],
      ]),
      attention: new Map([[12, "question"]]),
      sessionRetainedChildIds: new Set([11, 12, 13, 121]),
    })

    expect(
      collectSettledRetainedDescendantIds(1, ctx).sort((a, b) => a - b)
    ).toEqual([13, 121])
  })

  it("does not mutate cached descendant match sets across roots and matches large trees accurately", () => {
    const rootA = conv(1, 10, { child_count: 1 })
    const childA = conv(2, 10, { parent_id: 1 })
    const rootB = conv(3, 10, { child_count: 1 })
    const childB = conv(4, 10, { parent_id: 3 })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [childA]],
      [3, [childB]],
    ])
    const parentByConversationId = new Map<number, number>([
      [2, 1],
      [4, 3],
    ])
    const uncheckedIds = new Set<number>([1, 2, 3])
    const attention = new Map<number, "permission" | "question">([
      [1, "permission"],
      [4, "question"],
    ])

    // Call repeatedly: root 1 being in target sets must not corrupt cached sets.
    expect(
      countConversationTreeUnchecked(
        rootA,
        uncheckedIds,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(2)
    expect(
      countConversationTreeUnchecked(
        rootA,
        uncheckedIds,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(2)
    expect(
      countConversationTreeUnchecked(
        rootB,
        uncheckedIds,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(1)
    expect(
      countConversationTreeAwaiting(
        rootA,
        attention,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(1)
    expect(
      countConversationTreeAwaiting(
        rootA,
        attention,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(1)
    expect(
      countConversationTreeAwaiting(
        rootB,
        attention,
        childrenByParent,
        parentByConversationId
      )
    ).toBe(1)

    // Large scale sanity check: 1,000 conversations × 400 unchecked ids.
    const bigRoots: DbConversationSummary[] = []
    const bigParents = new Map<number, number>()
    const bigUnchecked = new Set<number>()
    for (let i = 1; i <= 1000; i += 1) {
      bigRoots.push(conv(i, 10, { child_count: i <= 400 ? 1 : 0 }))
      if (i <= 400) {
        const childId = 10_000 + i
        bigParents.set(childId, i)
        bigUnchecked.add(childId)
      }
    }
    const selected = selectActivityConversationsWithReuse(
      bigRoots,
      false,
      new Set([10]),
      null,
      [],
      new Map(),
      new Set(),
      bigParents,
      bigUnchecked
    )
    expect(selected).toHaveLength(1000)
    expect(
      countConversationTreeUnchecked(
        bigRoots[0],
        bigUnchecked,
        new Map(),
        bigParents
      )
    ).toBe(1)
    expect(
      countConversationTreeUnchecked(
        bigRoots[500],
        bigUnchecked,
        new Map(),
        bigParents
      )
    ).toBe(0)
  })

  it("peeks the selected sub-session chain when collapsed without entering Priorities and folds back on deselect", () => {
    const root = conv(1, 10, { status: "pending_review", child_count: 2 })
    const branch = conv(10, 10, {
      parent_id: 1,
      status: "pending_review",
      child_count: 2,
    })
    const settledSibling = conv(11, 10, { parent_id: 1, status: "completed" })
    const selectedGrandchild = conv(100, 10, {
      parent_id: 10,
      kind: "ask",
      status: "pending_review",
    })
    const otherGrandchild = conv(101, 10, {
      parent_id: 10,
      status: "completed",
    })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [branch, settledSibling]],
      [10, [selectedGrandchild, otherGrandchild]],
    ])
    const selected = { id: 100 }
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()

    expect(
      buildFolderRows([root], {
        childrenByParent,
        activeConversation: selected,
      }).map((r) => `${r.conversation.id}@${r.depth}`)
    ).toEqual(["1@1", "10@2", "100@3"])

    expect(
      classifyRecentConversation(root, now, { childrenByParent })
    ).not.toBe("priorities")

    expect(
      buildFolderRows([root], {
        childrenByParent,
        activeConversation: { id: 999 },
      }).map((r) => `${r.conversation.id}@${r.depth}`)
    ).toEqual(["1@1"])
  })

  it("preserves completed parents with a selected descendant when showCompleted is false while still hiding childless completed roots", () => {
    const completedParent = conv(1, 10, {
      status: "completed",
      child_count: 1,
    })
    const completedChatParent = conv(2, 99, {
      kind: "chat",
      status: "completed",
      child_count: 1,
    })
    const completedLeaf = conv(3, 10, { status: "completed", child_count: 0 })
    const child = conv(11, 10, {
      parent_id: 1,
      kind: "ask",
      status: "pending_review",
    })
    const chatChild = conv(21, 99, {
      parent_id: 2,
      kind: "ask",
      status: "pending_review",
    })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [child]],
      [2, [chatChild]],
    ])
    const selectedFolderChild = { id: 11 }
    const selectedChatChild = { id: 21 }
    const selectedLeaf = { id: 3 }

    expect(
      hasSelectedDescendant(
        completedParent,
        selectedFolderChild,
        childrenByParent
      )
    ).toBe(true)
    expect(
      hasSelectedDescendant(
        completedParent,
        selectedFolderChild,
        new Map(),
        new Map([[11, 1]])
      )
    ).toBe(true)

    expect(
      selectActivityConversationsWithReuse(
        [completedParent, completedLeaf],
        false,
        new Set([10]),
        null,
        [],
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        selectedFolderChild
      ).map((c) => c.id)
    ).toEqual([1])
    expect(
      selectActivityConversationsWithReuse(
        [completedParent, completedLeaf],
        false,
        new Set([10]),
        null,
        [],
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        selectedLeaf
      )
    ).toEqual([])

    expect(
      selectRecentConversationsWithReuse(
        [completedParent, completedLeaf],
        false,
        new Set([10]),
        [],
        "all",
        null,
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        selectedFolderChild
      ).map((c) => c.id)
    ).toEqual([1])
    expect(
      selectRecentConversationsWithReuse(
        [completedParent, completedLeaf],
        false,
        new Set([10]),
        [],
        "all",
        null,
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        null
      )
    ).toEqual([])

    expect(
      selectChatConversationsWithReuse(
        [completedChatParent],
        false,
        [],
        null,
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        selectedChatChild
      ).map((c) => c.id)
    ).toEqual([2])
    expect(
      selectChatConversationsWithReuse(
        [completedChatParent],
        false,
        [],
        null,
        childrenByParent,
        new Set(),
        new Map(),
        new Set(),
        null
      )
    ).toEqual([])
  })

  it("resolves root conversations and ancestor chains for selected sub-sessions", () => {
    const root = conv(1, 10, { child_count: 1 })
    const mid = conv(10, 10, { parent_id: 1, child_count: 1 })
    const leaf = conv(100, 10, { parent_id: 10, kind: "ask" })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [mid]],
      [10, [leaf]],
    ])
    const parentByConversationId = new Map<number, number>([
      [10, 1],
      [100, 10],
    ])

    expect(resolveRootConversationForId(1, [root])).toEqual({
      root,
      ancestorIds: [],
    })
    expect(
      resolveRootConversationForId(100, [root], childrenByParent, new Map())
    ).toEqual({ root, ancestorIds: [1, 10] })
    expect(
      resolveRootConversationForId(
        100,
        [root],
        new Map(),
        parentByConversationId
      )
    ).toEqual({ root, ancestorIds: [1, 10] })
    expect(
      resolveRootConversationForId(999, [root], new Map(), new Map())
    ).toBeNull()

    expect(
      collectSelectedSubtreeParentIds({
        selectedConversation: { id: 100 },
        childrenByParent,
      })
    ).toEqual(new Set([1, 10]))
    expect(
      collectSelectedSubtreeParentIds({
        selectedConversation: { id: 100 },
        parentByConversationId,
      })
    ).toEqual(new Set([1, 10]))
    expect(
      collectSelectedSubtreeParentIds({
        selectedConversation: null,
        parentByConversationId,
      })
    ).toEqual(new Set())
  })

  it("rescues a selected root or sub-session tree past the time-grouped Recent page quota without flipping canReset", () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const recentRoots = Array.from({ length: RECENT_PAGE_SIZE }, (_, idx) =>
      conv(10 + idx, 10, {
        status: "pending_review",
        updated_at: new Date(now - (idx + 1) * MINUTE).toISOString(),
      })
    )
    const oldRoot = conv(50, 10, {
      status: "pending_review",
      child_count: 1,
      updated_at: new Date(now - 10 * 86_400_000).toISOString(),
    })
    const oldAsk = conv(51, 10, {
      kind: "ask",
      parent_id: 50,
      status: "pending_review",
      updated_at: new Date(now - 10 * 86_400_000).toISOString(),
    })
    const extraOld = conv(52, 10, {
      status: "pending_review",
      updated_at: new Date(now - 12 * 86_400_000).toISOString(),
    })
    const allRecent = [...recentRoots, oldRoot, extraOld]
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [50, [oldAsk]],
    ])

    const rowsForRoot = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: false,
      chatConversations: [],
      chatsExpanded: false,
      recentConversations: allRecent,
      showRecent: true,
      recentLimit: RECENT_PAGE_SIZE,
      recentGroupingMode: "time",
      activeConversation: { id: 50 },
      currentTime: now,
    })
    expect(
      rowsForRoot.some(
        (r) => r.kind === "conversation" && r.recent && r.conversation.id === 50
      )
    ).toBe(true)
    expect(rowsForRoot.find((r) => r.kind === "recent-more")).toEqual({
      kind: "recent-more",
      remaining: 1,
    })

    const rowsForSubsession = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: false,
      chatConversations: [],
      chatsExpanded: false,
      recentConversations: allRecent,
      showRecent: true,
      recentLimit: RECENT_PAGE_SIZE,
      recentGroupingMode: "time",
      childrenByParent,
      activeConversation: { id: 51 },
      currentTime: now,
    })
    expect(
      rowsForSubsession
        .filter(
          (r): r is ConversationRow =>
            r.kind === "conversation" && Boolean(r.recent)
        )
        .filter((r) => r.conversation.id === 50 || r.conversation.id === 51)
        .map((r) => r.conversation.id)
    ).toEqual([50, 51])
    expect(rowsForSubsession.find((r) => r.kind === "recent-more")).toEqual({
      kind: "recent-more",
      remaining: 1,
    })
  })
})
