/** Restoring a group of child tabs must never require its transcripts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DbConversationSummary } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { resetTabStore, useTabStore } from "./tab-store"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(),
  getFolderConversation: vi.fn(),
  listConversationSummaries: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

const { getFolderConversation, listConversationSummaries } =
  await import("@/lib/api")
const mockGet = vi.mocked(getFolderConversation)

const CHILD_ID = 7

const childSummary = {
  id: CHILD_ID,
  folder_id: 1,
  title: "child session",
  status: "completed",
} as unknown as DbConversationSummary

const mockList = vi.mocked(listConversationSummaries)

beforeEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
  mockGet.mockReset()
  mockList.mockReset()
})

afterEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
})

describe("child-tab summary seeding", () => {
  it("restores 21 mixed-agent children in one summary call and one store update", async () => {
    const agents = ["codex", "claude_code", "antigravity"] as const
    const rows = Array.from({ length: 21 }, (_, i) => ({
      ...childSummary,
      id: CHILD_ID + i,
      agent_type: agents[i % agents.length],
    }))
    useTabStore.setState({
      rawTabs: rows.map((row) => ({
        id: String(row.id),
        kind: "conversation" as const,
        folderId: 1,
        conversationId: row.id,
        agentType: row.agent_type,
        title: "loading",
        isPinned: false,
      })),
    })
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoading: false,
    })
    mockList.mockResolvedValue([...rows].reverse())
    let updates = 0
    const stop = useTabStore.subscribe((state, prev) => {
      if (state.childSummaries !== prev.childSummaries) updates++
    })
    try {
      useTabStore.getState().reconcileChildSummaries()
      useTabStore.getState().reconcileChildSummaries()
      await vi.waitFor(() =>
        expect(useTabStore.getState().childSummaries.size).toBe(rows.length)
      )
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockList).toHaveBeenCalledExactlyOnceWith(
        rows.map((row) => row.id)
      )
      expect(updates).toBe(1)
      for (const row of rows) {
        expect(useTabStore.getState().childSummaries.get(row.id)).toBe(row)
      }
    } finally {
      stop()
    }
  })

  it("discards an old backend's response even if a new tab reuses its id", async () => {
    const rawTabs = [
      {
        id: "child-1",
        kind: "conversation" as const,
        folderId: 1,
        conversationId: CHILD_ID,
        agentType: "codex" as const,
        title: "loading",
        isPinned: false,
      },
    ]
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoading: false,
    })
    useTabStore.setState({ rawTabs })
    let finish!: (rows: DbConversationSummary[]) => void
    mockList.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    useTabStore.getState().reconcileChildSummaries()
    resetTabStore()
    useTabStore.setState({ rawTabs })
    mockList.mockResolvedValueOnce([childSummary])
    useTabStore.getState().reconcileChildSummaries()
    await vi.waitFor(() =>
      expect(useTabStore.getState().childSummaries.size).toBe(1)
    )
    finish([{ ...childSummary, title: "stale" }])
    await Promise.resolve()
    await Promise.resolve()
    expect(useTabStore.getState().childSummaries.get(CHILD_ID)).toBe(
      childSummary
    )
  })

  it("applies only live requested summaries and retries after a failed request", async () => {
    // A child tab is one that carries a conversationId but is absent from the
    // workspace's conversation list — that absence is what marks it a child.
    useTabStore.setState({
      rawTabs: [
        {
          id: "child-1",
          kind: "conversation",
          folderId: 1,
          conversationId: CHILD_ID,
          agentType: "claude_code",
          title: "loading",
          isPinned: false,
        },
      ],
      activeTabId: "child-1",
    })
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoading: false,
    })
    mockList.mockRejectedValueOnce(new Error("offline"))
    mockList.mockResolvedValueOnce([childSummary, { ...childSummary, id: 123 }])
    useTabStore.getState().reconcileChildSummaries()
    await Promise.resolve()
    await Promise.resolve()
    expect(mockList).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().childSummaries.size).toBe(0)
    useTabStore.getState().reconcileChildSummaries()
    expect(mockList).toHaveBeenLastCalledWith([CHILD_ID])
    await vi.waitFor(() =>
      expect(useTabStore.getState().childSummaries.get(CHILD_ID)).toBe(
        childSummary
      )
    )
    expect(useTabStore.getState().childSummaries.size).toBe(1)
    expect(
      useTabStore.getState().tabs.find((tab) => tab.id === "child-1")?.title
    ).toBe("child session")
  })
})
