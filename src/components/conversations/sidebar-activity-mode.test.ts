import { describe, expect, it } from "vitest"

import type { AttentionIndex } from "@/lib/conversation-attention"
import {
  loadSidebarListMode,
  saveSidebarListMode,
} from "@/lib/sidebar-view-mode-storage"
import type { DbConversationSummary } from "@/lib/types"
import {
  buildActivityRows,
  classifyActivityConversation,
  collectActiveSubtreeParentIds,
  conversationRowTimestamp,
  isConversationActive,
  selectActivityConversationsWithReuse,
  type ActivityGroupRow,
  type ConversationRow,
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
    agent_type: "codex",
    status: "pending_review",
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

describe("sidebar list mode storage", () => {
  it("defaults to grouped mode and persists activity mode", () => {
    localStorage.clear()
    expect(loadSidebarListMode()).toBe("default")

    localStorage.setItem("workspace:sidebar-list-mode", "bogus")
    expect(loadSidebarListMode()).toBe("default")

    saveSidebarListMode("activity")
    expect(loadSidebarListMode()).toBe("activity")
  })
})

describe("selectActivityConversationsWithReuse", () => {
  it("ranks awaiting (tier 0) > running (tier 1) > rest (tier 2), newest updated first", () => {
    const idleOld = conv(1, 10, {
      updated_at: "2026-01-01T10:00:00.000Z",
      status: "pending_review",
    })
    const idleNew = conv(2, 10, {
      updated_at: "2026-01-01T12:00:00.000Z",
      status: "pending_review",
      pinned_at: "2026-01-01T12:00:00.000Z",
    })
    const runningOld = conv(3, 10, {
      updated_at: "2026-01-01T08:00:00.000Z",
      status: "in_progress",
    })
    const runningNew = conv(4, 10, {
      updated_at: "2026-01-01T11:00:00.000Z",
      status: "in_progress",
    })
    const awaitingOld = conv(5, 10, {
      updated_at: "2026-01-01T07:00:00.000Z",
      status: "in_progress",
    })
    const closedFolderConv = conv(6, 99, {
      updated_at: "2026-01-01T15:00:00.000Z",
      status: "in_progress",
    })
    const chatConv = conv(7, 500, {
      kind: "chat",
      updated_at: "2026-01-01T13:00:00.000Z",
      status: "pending_review",
    })
    const completedConv = conv(8, 10, {
      updated_at: "2026-01-01T14:00:00.000Z",
      status: "completed",
    })
    const awaitingCompleted = conv(9, 10, {
      updated_at: "2026-01-01T06:00:00.000Z",
      status: "completed",
    })

    const attention: AttentionIndex = new Map([
      [5, "permission"],
      [9, "question"],
    ])
    const openFolders = new Set([10])

    const selected = selectActivityConversationsWithReuse(
      [
        idleOld,
        idleNew,
        runningOld,
        runningNew,
        awaitingOld,
        closedFolderConv,
        chatConv,
        completedConv,
        awaitingCompleted,
      ],
      false,
      openFolders,
      attention,
      []
    )

    // Tier -1 (pinned): 2 (pinned_at 12:00)
    // Tier 0 (awaiting): 5 (07:00), 9 (06:00)
    // Tier 1 (running): 4 (11:00), 3 (08:00)
    // Tier 2 (rest, sorted by updated_at desc, including chat): 7 (13:00), 1 (10:00)
    // Excluded: 6 (closed folder), 8 (completed and not active)
    expect(selected.map((c) => c.id)).toEqual([2, 5, 9, 4, 3, 7, 1])
    expect(isConversationActive(awaitingCompleted, attention)).toBe(true)
    expect(isConversationActive(idleOld, attention)).toBe(false)

    // Reference reuse when sorted membership is unchanged.
    const reused = selectActivityConversationsWithReuse(
      [
        idleOld,
        idleNew,
        runningOld,
        runningNew,
        awaitingOld,
        chatConv,
        awaitingCompleted,
      ],
      false,
      openFolders,
      attention,
      selected
    )
    expect(reused).toBe(selected)

    // Completed sessions appear when showCompleted is enabled.
    const withCompleted = selectActivityConversationsWithReuse(
      [idleOld, completedConv],
      true,
      openFolders,
      null,
      []
    )
    expect(withCompleted.map((c) => c.id)).toEqual([8, 1])
  })

  it("sorts pinned conversations by pinned_at desc (id desc tie-break), keeps completed pinned items visible, and excludes closed folders", () => {
    const pinnedOldUpdatedNew = conv(1, 10, {
      status: "in_progress",
      updated_at: "2026-01-10T12:00:00.000Z",
      pinned_at: "2026-01-01T10:00:00.000Z",
    })
    const pinnedCompletedNewest = conv(2, 10, {
      status: "completed",
      updated_at: "2026-01-01T01:00:00.000Z",
      pinned_at: "2026-01-05T10:00:00.000Z",
    })
    const pinnedTieLow = conv(3, 10, {
      status: "pending_review",
      updated_at: "2026-01-09T01:00:00.000Z",
      pinned_at: "2026-01-03T10:00:00.000Z",
    })
    const pinnedTieHighChat = conv(4, 500, {
      kind: "chat",
      status: "completed",
      updated_at: "2026-01-01T02:00:00.000Z",
      pinned_at: "2026-01-03T10:00:00.000Z",
    })
    const pinnedClosedFolder = conv(5, 99, {
      status: "in_progress",
      updated_at: "2026-01-10T15:00:00.000Z",
      pinned_at: "2026-01-09T10:00:00.000Z",
    })
    const unpinnedCompleted = conv(6, 10, {
      status: "completed",
      updated_at: "2026-01-10T14:00:00.000Z",
    })
    const unpinnedAwaiting = conv(7, 10, {
      status: "in_progress",
      updated_at: "2026-01-01T05:00:00.000Z",
    })

    const attention: AttentionIndex = new Map([
      [1, "permission"],
      [7, "question"],
    ])
    const selected = selectActivityConversationsWithReuse(
      [
        pinnedOldUpdatedNew,
        pinnedCompletedNewest,
        pinnedTieLow,
        pinnedTieHighChat,
        pinnedClosedFolder,
        unpinnedCompleted,
        unpinnedAwaiting,
      ],
      false,
      new Set([10]),
      attention,
      []
    )

    // Pinned tier (-1) sorted by pinned_at desc, id desc tie-break: 2, 4, 3, 1
    // Then awaiting unpinned: 7
    // Excluded: 5 (closed folder), 6 (unpinned completed)
    expect(selected.map((c) => c.id)).toEqual([2, 4, 3, 1, 7])
  })
})

describe("buildActivityRows", () => {
  const NOW = new Date(2026, 11, 18, 15, 0, 0, 0).getTime()
  const dayIso = (daysAgo: number, hour = 12) =>
    new Date(2026, 11, 18 - daysAgo, hour, 0, 0, 0).toISOString()

  it("emits activity-empty when no conversations pass filters", () => {
    expect(buildActivityRows({ conversations: [], currentTime: NOW })).toEqual([
      { kind: "activity-empty" },
    ])
  })

  it("groups active under Priorities and remaining rows under Today / Yesterday / Weekday / Previous 30 Days / Older", () => {
    const child = conv(11, 10, { parent_id: 1 })
    const activeParent = conv(1, 10, {
      status: "in_progress",
      child_count: 1,
      updated_at: dayIso(0, 14),
    })
    const todayIdle = conv(2, 10, {
      status: "pending_review",
      updated_at: dayIso(0, 11),
    })
    const yesterdayIdle = conv(3, 10, {
      status: "pending_review",
      updated_at: dayIso(1, 18),
    })
    const twoDaysAgoIdle = conv(4, 10, {
      status: "pending_review",
      updated_at: dayIso(2, 18),
    })
    const prev30Idle = conv(5, 10, {
      status: "pending_review",
      updated_at: dayIso(10, 18),
    })
    const olderIdle = conv(6, 10, {
      status: "pending_review",
      updated_at: dayIso(45, 18),
    })

    const rows = buildActivityRows({
      conversations: [
        activeParent,
        todayIdle,
        yesterdayIdle,
        twoDaysAgoIdle,
        prev30Idle,
        olderIdle,
      ],
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [child]]]),
      currentTime: NOW,
    })

    expect(rows.map((r) => r.kind)).toEqual([
      "activity-group",
      "conversation",
      "conversation",
      "activity-group",
      "conversation",
      "activity-group",
      "conversation",
      "activity-group",
      "conversation",
      "activity-group",
      "conversation",
      "activity-group",
      "conversation",
    ])

    const groups = rows.filter(
      (r): r is ActivityGroupRow => r.kind === "activity-group"
    )
    const twoDaysBoundary = new Date(2026, 11, 16, 0, 0, 0, 0).getTime()
    expect(groups).toEqual([
      {
        kind: "activity-group",
        groupId: "priorities",
        count: 1,
        isFirst: true,
      },
      { kind: "activity-group", groupId: "today", count: 1 },
      { kind: "activity-group", groupId: "yesterday", count: 1 },
      {
        kind: "activity-group",
        groupId: `weekday:${twoDaysBoundary}`,
        dayStartMs: twoDaysBoundary,
        count: 1,
      },
      { kind: "activity-group", groupId: "previous30Days", count: 1 },
      { kind: "activity-group", groupId: "older", count: 1 },
    ])
    expect((rows[1] as ConversationRow).activity).toBe(true)
    expect((rows[2] as ConversationRow).depth).toBe(1)
    expect((rows[2] as ConversationRow).activity).toBe(true)
  })

  it("omits empty time buckets and promotes the first non-empty group with isFirst", () => {
    const yesterdayIdle = conv(2, 10, {
      status: "pending_review",
      updated_at: dayIso(1, 10),
    })
    const rows = buildActivityRows({
      conversations: [yesterdayIdle],
      currentTime: NOW,
    })

    expect(rows).toEqual([
      {
        kind: "activity-group",
        groupId: "yesterday",
        count: 1,
        isFirst: true,
      },
      {
        kind: "conversation",
        conversation: yesterdayIdle,
        depth: 0,
        activity: true,
      },
    ])
    expect(classifyActivityConversation(yesterdayIdle, null, NOW)).toEqual({
      groupId: "yesterday",
    })
  })

  it("reads updated_at for root activity rows regardless of sortMode, and created_at for children", () => {
    const rootRow: ConversationRow = {
      kind: "conversation",
      depth: 0,
      activity: true,
      conversation: conv(1, 10, {
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-05T12:00:00.000Z",
        tree_updated_at: "2026-01-06T12:00:00.000Z",
      }),
    }
    expect(conversationRowTimestamp(rootRow, "created")).toBe(
      "2026-01-05T12:00:00.000Z"
    )

    const childRow: ConversationRow = {
      kind: "conversation",
      depth: 1,
      activity: true,
      conversation: conv(2, 10, {
        parent_id: 1,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-05T12:00:00.000Z",
      }),
    }
    expect(conversationRowTimestamp(childRow, "updated")).toBe(
      "2026-01-02T00:00:00.000Z"
    )
  })

  it("pulls an entire conversation tree into Priorities when only a child or grandchild sub-session is running or awaiting", () => {
    const completedParentWithRunningGrandchild = conv(20, 10, {
      status: "completed",
      child_count: 1,
      running_child_count: 1,
      updated_at: dayIso(15, 10),
    })
    const settledChild = conv(21, 10, {
      parent_id: 20,
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
    })
    const runningGrandchild = conv(22, 10, {
      parent_id: 21,
      status: "in_progress",
    })
    const idleParentWithAwaitingAsk = conv(30, 10, {
      status: "pending_review",
      child_count: 1,
      running_child_count: 1,
      updated_at: dayIso(20, 9),
    })
    const awaitingAsk = conv(31, 10, {
      parent_id: 30,
      kind: "ask",
      status: "in_progress",
    })
    const todayIdle = conv(40, 10, {
      status: "pending_review",
      updated_at: dayIso(0, 14),
    })

    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [20, [settledChild]],
      [21, [runningGrandchild]],
      [30, [awaitingAsk]],
    ])
    const attention: AttentionIndex = new Map([[31, "permission"]])

    const selected = selectActivityConversationsWithReuse(
      [
        todayIdle,
        completedParentWithRunningGrandchild,
        idleParentWithAwaitingAsk,
      ],
      false,
      new Set([10]),
      attention,
      [],
      childrenByParent
    )
    // Tier 0 (awaiting descendant: 30) > Tier 1 (running grandchild: 20) > Tier 2 (today idle: 40)
    expect(selected.map((c) => c.id)).toEqual([30, 20, 40])

    const rows = buildActivityRows({
      conversations: selected,
      attention,
      conversationExpanded: new Set([20, 21, 30]),
      childrenByParent,
      currentTime: NOW,
    })

    expect(
      rows.map((r) =>
        r.kind === "activity-group"
          ? `group:${r.groupId}:${r.count}`
          : r.kind === "conversation"
            ? `conv:${r.conversation.id}@${r.depth}`
            : r.kind
      )
    ).toEqual([
      "group:priorities:2",
      "conv:30@0",
      "conv:31@1",
      "conv:20@0",
      "conv:21@1",
      "conv:22@2",
      "group:today:1",
      "conv:40@0",
    ])
  })

  it("ranks unchecked finished runs in tier 2 inside Priorities and auto-expands unchecked subtrees", () => {
    const awaitingRoot = conv(1, 10, {
      status: "in_progress",
      updated_at: dayIso(0, 8),
    })
    const runningRoot = conv(2, 10, {
      status: "in_progress",
      updated_at: dayIso(0, 9),
    })
    const uncheckedRoot = conv(3, 10, {
      status: "pending_review",
      updated_at: dayIso(5, 10),
    })
    const parentWithUncheckedAsk = conv(4, 10, {
      status: "completed",
      child_count: 1,
      updated_at: dayIso(12, 10),
    })
    const uncheckedAsk = conv(41, 10, {
      parent_id: 4,
      kind: "ask",
      status: "pending_review",
    })
    const checkedToday = conv(5, 10, {
      status: "pending_review",
      updated_at: dayIso(0, 14),
    })

    const attention: AttentionIndex = new Map([[1, "permission"]])
    const uncheckedIds = new Set([3, 41])
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [4, [uncheckedAsk]],
    ])

    const selected = selectActivityConversationsWithReuse(
      [
        checkedToday,
        uncheckedRoot,
        parentWithUncheckedAsk,
        runningRoot,
        awaitingRoot,
      ],
      false,
      new Set([10]),
      attention,
      [],
      childrenByParent,
      new Set(),
      new Map(),
      uncheckedIds
    )

    // Tier 0 (awaiting): 1
    // Tier 1 (running): 2
    // Tier 2 (unchecked): 3 (day-5) before 4 (day-12)
    // Tier 3 (settled): 5
    expect(selected.map((c) => c.id)).toEqual([1, 2, 3, 4, 5])

    expect(
      collectActiveSubtreeParentIds({
        conversations: selected,
        attention,
        childrenByParent,
        uncheckedIds,
      })
    ).toEqual(new Set([4]))

    const rows = buildActivityRows({
      conversations: selected,
      attention,
      uncheckedIds,
      conversationExpanded: new Set([4]),
      childrenByParent,
      currentTime: NOW,
    })

    expect(
      rows.map((r) =>
        r.kind === "activity-group"
          ? `group:${r.groupId}:${r.count}`
          : r.kind === "conversation"
            ? `conv:${r.conversation.id}@${r.depth}`
            : r.kind
      )
    ).toEqual([
      "group:priorities:4",
      "conv:1@0",
      "conv:2@0",
      "conv:3@0",
      "conv:4@0",
      "conv:41@1",
      "group:today:1",
      "conv:5@0",
    ])

    // Once cleared, unchecked runs fall back to their dated buckets.
    const clearedRows = buildActivityRows({
      conversations: [uncheckedRoot, checkedToday],
      uncheckedIds: new Set(),
      currentTime: NOW,
    })
    const groups = clearedRows.filter(
      (r): r is ActivityGroupRow => r.kind === "activity-group"
    )
    expect(groups.map((g) => g.groupId)).toEqual([
      "today",
      `weekday:${new Date(2026, 11, 13, 0, 0, 0, 0).getTime()}`,
    ])
  })

  it("places pinned conversations exclusively in the first pinned group and expands their sub-sessions", () => {
    const pinnedAwaiting = conv(1, 10, {
      status: "in_progress",
      updated_at: dayIso(10, 10),
      pinned_at: dayIso(0, 14),
      child_count: 1,
    })
    const pinnedChild = conv(11, 10, {
      parent_id: 1,
      status: "pending_review",
    })
    const pinnedRunning = conv(2, 10, {
      status: "in_progress",
      updated_at: dayIso(0, 12),
      pinned_at: dayIso(1, 10),
    })
    const pinnedUnchecked = conv(3, 10, {
      status: "pending_review",
      updated_at: dayIso(2, 10),
      pinned_at: dayIso(2, 10),
    })
    const unpinnedRunning = conv(4, 10, {
      status: "in_progress",
      updated_at: dayIso(0, 9),
    })
    const unpinnedToday = conv(5, 10, {
      status: "pending_review",
      updated_at: dayIso(0, 11),
    })

    const attention: AttentionIndex = new Map([[1, "permission"]])
    const uncheckedIds = new Set([3])
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [pinnedChild]],
    ])

    expect(
      classifyActivityConversation(pinnedAwaiting, attention, NOW)
    ).toEqual({ groupId: "pinned" })
    expect(classifyActivityConversation(pinnedRunning, null, NOW)).toEqual({
      groupId: "pinned",
    })
    expect(
      classifyActivityConversation(
        pinnedUnchecked,
        null,
        NOW,
        childrenByParent,
        new Set(),
        new Map(),
        uncheckedIds
      )
    ).toEqual({ groupId: "pinned" })

    const selected = selectActivityConversationsWithReuse(
      [
        unpinnedToday,
        unpinnedRunning,
        pinnedUnchecked,
        pinnedRunning,
        pinnedAwaiting,
      ],
      false,
      new Set([10]),
      attention,
      [],
      childrenByParent,
      new Set(),
      new Map(),
      uncheckedIds
    )

    const rows = buildActivityRows({
      conversations: selected,
      attention,
      uncheckedIds,
      conversationExpanded: new Set([1]),
      childrenByParent,
      currentTime: NOW,
    })

    const groups = rows.filter(
      (r): r is ActivityGroupRow => r.kind === "activity-group"
    )
    expect(groups).toEqual([
      { kind: "activity-group", groupId: "pinned", count: 3, isFirst: true },
      { kind: "activity-group", groupId: "priorities", count: 1 },
      { kind: "activity-group", groupId: "today", count: 1 },
    ])

    expect(
      rows.map((r) =>
        r.kind === "activity-group"
          ? `group:${r.groupId}:${r.count}`
          : r.kind === "conversation"
            ? `conv:${r.conversation.id}@${r.depth}:${Boolean(r.activity)}`
            : r.kind
      )
    ).toEqual([
      "group:pinned:3",
      "conv:1@0:true",
      "conv:11@1:true",
      "conv:2@0:true",
      "conv:3@0:true",
      "group:priorities:1",
      "conv:4@0:true",
      "group:today:1",
      "conv:5@0:true",
    ])

    // When nothing is pinned, pinned group is omitted and priorities becomes isFirst.
    const unpinnedRows = buildActivityRows({
      conversations: [unpinnedRunning, unpinnedToday],
      currentTime: NOW,
    })
    const unpinnedGroups = unpinnedRows.filter(
      (r): r is ActivityGroupRow => r.kind === "activity-group"
    )
    expect(unpinnedGroups).toEqual([
      {
        kind: "activity-group",
        groupId: "priorities",
        count: 1,
        isFirst: true,
      },
      { kind: "activity-group", groupId: "today", count: 1 },
    ])
  })

  it("counts all running sessions across subtrees in the Priorities header", () => {
    // Scenario 1: running root + running child (tree A) and running root (tree B) = 3.
    const runningRootA = conv(1, 10, {
      status: "in_progress",
      child_count: 1,
      running_child_count: 1,
      updated_at: dayIso(0, 11),
    })
    const runningChildA = conv(11, 10, {
      parent_id: 1,
      status: "in_progress",
      updated_at: dayIso(0, 12),
    })
    const runningRootB = conv(2, 10, {
      status: "in_progress",
      updated_at: dayIso(0, 10),
    })
    const rowsA = buildActivityRows({
      conversations: [runningRootA, runningRootB],
      childrenByParent: new Map([[1, [runningChildA]]]),
      conversationExpanded: new Set([1]),
      currentTime: NOW,
    })
    expect(
      rowsA.find(
        (r) => r.kind === "activity-group" && r.groupId === "priorities"
      )
    ).toEqual({
      kind: "activity-group",
      groupId: "priorities",
      count: 3,
      isFirst: true,
    })

    // Scenario 2: idle root with 2 unloaded running children + running root = 3.
    const idleRootWithTwoRunning = conv(3, 10, {
      status: "pending_review",
      child_count: 2,
      running_child_count: 2,
      updated_at: dayIso(0, 13),
    })
    const rowsB = buildActivityRows({
      conversations: [idleRootWithTwoRunning, runningRootB],
      currentTime: NOW,
    })
    expect(
      rowsB.find(
        (r) => r.kind === "activity-group" && r.groupId === "priorities"
      )
    ).toEqual({
      kind: "activity-group",
      groupId: "priorities",
      count: 3,
      isFirst: true,
    })
  })

  it("peeks only running, awaiting, or unchecked children under collapsed parents in Activity mode", () => {
    const parent = conv(1, 10, {
      status: "pending_review",
      child_count: 4,
      running_child_count: 1,
      updated_at: dayIso(0, 11),
    })
    const runningChild = conv(11, 10, { parent_id: 1, status: "in_progress" })
    const awaitingChild = conv(12, 10, {
      parent_id: 1,
      status: "pending_review",
    })
    const uncheckedChild = conv(13, 10, {
      parent_id: 1,
      kind: "ask",
      status: "pending_review",
    })
    const settledChild = conv(14, 10, { parent_id: 1, status: "completed" })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [runningChild, awaitingChild, uncheckedChild, settledChild]],
    ])
    const attention: AttentionIndex = new Map([[12, "permission"]])
    const uncheckedIds = new Set([13])

    const collapsedRows = buildActivityRows({
      conversations: [parent],
      attention,
      uncheckedIds,
      childrenByParent,
      currentTime: NOW,
    })
    expect(
      collapsedRows
        .filter((r): r is ConversationRow => r.kind === "conversation")
        .map((r) => `${r.conversation.id}@${r.depth}`)
    ).toEqual(["1@0", "11@1", "12@1", "13@1"])

    const expandedRows = buildActivityRows({
      conversations: [parent],
      attention,
      uncheckedIds,
      conversationExpanded: new Set([1]),
      childrenByParent,
      currentTime: NOW,
    })
    expect(
      expandedRows
        .filter((r): r is ConversationRow => r.kind === "conversation")
        .map((r) => `${r.conversation.id}@${r.depth}`)
    ).toEqual(["1@0", "11@1", "12@1", "13@1", "14@1"])
  })

  it("keeps a selected settled sub-session visible under a collapsed Activity parent without moving the tree into Priorities", () => {
    const parent = conv(1, 10, {
      status: "pending_review",
      child_count: 2,
      updated_at: dayIso(0, 11),
    })
    const selectedAsk = conv(11, 10, {
      parent_id: 1,
      kind: "ask",
      status: "pending_review",
    })
    const otherChild = conv(12, 10, { parent_id: 1, status: "completed" })
    const childrenByParent = new Map<number, readonly DbConversationSummary[]>([
      [1, [selectedAsk, otherChild]],
    ])

    const rows = buildActivityRows({
      conversations: [parent],
      childrenByParent,
      activeConversation: { id: 11, agentType: "codex" },
      currentTime: NOW,
    })
    expect(
      rows
        .filter((r): r is ConversationRow => r.kind === "conversation")
        .map((r) => `${r.conversation.id}@${r.depth}`)
    ).toEqual(["1@0", "11@1"])
    expect(
      rows.find(
        (r) => r.kind === "activity-group" && r.groupId === "priorities"
      )
    ).toBeUndefined()
    expect(
      rows.find((r) => r.kind === "activity-group" && r.groupId === "today")
    ).toBeDefined()
  })
})
