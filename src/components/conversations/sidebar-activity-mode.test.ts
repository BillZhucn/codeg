import { describe, expect, it } from "vitest"

import type { AttentionIndex } from "@/lib/conversation-attention"
import {
  loadSidebarListMode,
  saveSidebarListMode,
} from "@/lib/sidebar-view-mode-storage"
import type { DbConversationSummary } from "@/lib/types"
import {
  buildActivityRows,
  conversationRowTimestamp,
  isConversationActive,
  selectActivityConversationsWithReuse,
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

    // Tier 0 (awaiting): 5 (07:00), 9 (06:00)
    // Tier 1 (running): 4 (11:00), 3 (08:00)
    // Tier 2 (rest, sorted by updated_at desc, including pinned + chat): 7 (13:00), 2 (12:00), 1 (10:00)
    // Excluded: 6 (closed folder), 8 (completed and not active)
    expect(selected.map((c) => c.id)).toEqual([5, 9, 4, 3, 7, 2, 1])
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
})

describe("buildActivityRows", () => {
  it("emits activity-empty when no conversations pass filters", () => {
    expect(buildActivityRows({ conversations: [] })).toEqual([
      { kind: "activity-empty" },
    ])
  })

  it("emits Active and Threads group headers when active sessions exist", () => {
    const active = conv(1, 10, { status: "in_progress" })
    const child = conv(11, 10, { parent_id: 1 })
    const activeParent = conv(1, 10, { status: "in_progress", child_count: 1 })
    const idle = conv(2, 10, { status: "pending_review" })
    const rows = buildActivityRows({
      conversations: [activeParent, idle],
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [child]]]),
    })

    expect(rows.map((r) => r.kind)).toEqual([
      "activity-group",
      "conversation",
      "conversation",
      "activity-group",
      "conversation",
    ])
    expect(rows[0]).toEqual({
      kind: "activity-group",
      groupId: "active",
      count: 1,
    })
    expect(rows[3]).toEqual({
      kind: "activity-group",
      groupId: "threads",
      count: 1,
    })
    expect((rows[1] as ConversationRow).activity).toBe(true)
    expect((rows[2] as ConversationRow).depth).toBe(1)
    expect((rows[2] as ConversationRow).activity).toBe(true)
    expect(active.id).toBe(1)
  })

  it("renders flat rows without group headers when nothing is active", () => {
    const a = conv(1, 10, { status: "pending_review" })
    const b = conv(2, 10, { status: "pending_review" })
    const rows = buildActivityRows({ conversations: [b, a] })

    expect(rows.map((r) => r.kind)).toEqual(["conversation", "conversation"])
    expect((rows[0] as ConversationRow).activity).toBe(true)
  })

  it("reads updated_at for root activity rows regardless of sortMode, and created_at for children", () => {
    const rootRow: ConversationRow = {
      kind: "conversation",
      depth: 0,
      activity: true,
      conversation: conv(1, 10, {
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-05T12:00:00.000Z",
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
})
