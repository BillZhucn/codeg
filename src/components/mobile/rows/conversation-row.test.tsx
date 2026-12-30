import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DbConversationSummary } from "@/lib/types"
import { markInboxStale, useInboxStore } from "@/stores/inbox-store"

import {
  MobileConversationRow,
  childConversationRowOf,
  type ConversationRowData,
} from "./conversation-row"

const row: ConversationRowData = {
  id: 5,
  folderId: 1,
  agentType: "codex",
  title: "Fix the build",
  isChat: true,
  branch: null,
  state: { kind: "idle" },
  unread: false,
  at: null,
  turnEndedAt: null,
  pinned: false,
  completed: false,
  parentId: null,
  kind: "regular",
  childCount: 0,
  activeChildCount: 0,
  waitingChildId: null,
  waitingBlock: null,
  assistantId: null,
  assistantName: null,
  botUid: null,
}

function makeConv(
  id: number,
  patch: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `Child ${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "pending_review",
    kind: "delegate",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 1,
    child_count: 0,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T12:00:00Z",
    pinned_at: null,
    parent_id: 5,
    ...patch,
  }
}

function renderRow(
  selected?: boolean,
  data = row,
  extra?: {
    onOpen?: (r: ConversationRowData) => void
    onToggleExpand?: (id: number) => void
    depth?: number
    expanded?: boolean
    waitsUntil?: string
  }
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ul>
        <MobileConversationRow
          row={data}
          onOpen={extra?.onOpen ?? vi.fn()}
          selected={selected}
          depth={extra?.depth}
          expanded={extra?.expanded}
          onToggleExpand={extra?.onToggleExpand}
          waitsUntil={extra?.waitsUntil}
        />
      </ul>
    </NextIntlClientProvider>
  )
}

describe("MobileConversationRow", () => {
  beforeEach(() => {
    useInboxStore.setState({ live: true })
  })

  it("is marked current while its conversation is open beside the list", () => {
    renderRow(true)
    expect(
      screen.getByRole("button", { name: /Fix the build/, current: "page" })
    ).toBeTruthy()
  })

  it("neither spins nor counts what ran before the connection dropped", () => {
    const now = Date.now()
    const running: ConversationRowData = {
      ...row,
      state: { kind: "running", since: now - 65_000 },
      at: now - 3 * 3_600_000,
    }
    const view = renderRow(false, running)
    expect(view.container.querySelector(".animate-spin")).not.toBeNull()
    const ticking = view.container.textContent
    act(() => markInboxStale())
    expect(view.container.querySelector(".animate-spin")).toBeNull()
    expect(view.container.textContent).not.toBe(ticking)
    act(() => useInboxStore.setState({ live: true }))
    expect(view.container.textContent).toBe(ticking)
  })

  it("says that a stopped one goes on by itself, and when", () => {
    act(() => useInboxStore.setState({ live: true }))
    const now = Date.now()
    const running: ConversationRowData = {
      ...row,
      state: { kind: "running", since: now - 65_000 },
      unread: true,
      at: now,
    }
    const until = new Date(now + 2 * 3_600_000).toISOString()
    const view = renderRow(false, running, { waitsUntil: until })
    expect(view.container.querySelector(".animate-spin")).toBeNull()
    expect(screen.getByText("Goes on by itself")).toBeInTheDocument()
    expect(view.container.textContent).toMatch(/\d:\d\d/)
  })

  it("says that sub-agents still work behind an ended turn", () => {
    act(() => useInboxStore.setState({ live: true }))
    const view = renderRow(false, {
      ...row,
      state: { kind: "background" },
      unread: true,
      at: Date.now(),
    })
    expect(view.container.querySelector(".animate-spin")).toBeNull()
    expect(screen.getByText("Background tasks")).toBeInTheDocument()
    // Unknown while the connection is down.
    act(() => markInboxStale())
    expect(screen.queryByText("Background tasks")).toBeNull()
  })

  it("says that one waits for what to go on with", () => {
    renderRow(false, {
      ...row,
      state: { kind: "needs", block: "source", since: null },
    })
    expect(screen.getByText("Choose")).toBeInTheDocument()
  })

  it("is not marked otherwise", () => {
    renderRow()
    expect(
      screen
        .getByRole("button", { name: /Fix the build/ })
        .getAttribute("aria-current")
    ).toBeNull()
  })

  it("renders a sibling expand/collapse pill without triggering row open", () => {
    const onOpen = vi.fn()
    const onToggleExpand = vi.fn()
    const withKids: ConversationRowData = {
      ...row,
      childCount: 2,
      activeChildCount: 0,
    }
    const view = renderRow(false, withKids, {
      onOpen,
      onToggleExpand,
      expanded: false,
    })
    const toggle = view.container.querySelector<HTMLButtonElement>(
      `[data-subsession-toggle="${withKids.id}"]`
    )
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute("aria-expanded")).toBe("false")
    expect(toggle?.getAttribute("aria-label")).toBe(
      "Expand 2 sub-conversations"
    )

    fireEvent.click(toggle!)
    expect(onToggleExpand).toHaveBeenCalledWith(5)
    expect(onOpen).not.toHaveBeenCalled()

    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ul>
          <MobileConversationRow
            row={withKids}
            onOpen={onOpen}
            onToggleExpand={onToggleExpand}
            expanded
          />
        </ul>
      </NextIntlClientProvider>
    )
    expect(toggle?.getAttribute("aria-expanded")).toBe("true")
    expect(toggle?.getAttribute("aria-label")).toBe(
      "Collapse sub-conversations"
    )
  })

  it("keeps the primary row button on the right gutter when sub-sessions exist", () => {
    const plain = renderRow(false, { ...row, at: Date.now() - 60_000 })
    const plainButton = plain.container.querySelector("button")
    expect(plainButton?.className).toContain("pe-4")
    plain.unmount()

    const withKids = renderRow(
      false,
      { ...row, at: Date.now() - 60_000, childCount: 3 },
      { onToggleExpand: vi.fn() }
    )
    const rowButton = withKids.container.querySelector("button")
    const toggle = withKids.container.querySelector<HTMLButtonElement>(
      `[data-subsession-toggle="${row.id}"]`
    )
    expect(rowButton?.className).toContain("pe-4")
    expect(rowButton?.className).not.toContain("pe-1.5")
    expect(toggle?.className).toContain("end-0")
    expect(toggle?.className).toContain("bottom-0")
    expect(toggle?.className).toContain("pe-4")
  })

  it("tints the sub-session toggle amber for waiting and emerald for running", () => {
    const waiting: ConversationRowData = {
      ...row,
      childCount: 2,
      waitingChildId: 9,
      waitingBlock: { kind: "permission", since: Date.now() },
      activeChildCount: 1,
    }
    const view = renderRow(false, waiting, { onToggleExpand: vi.fn() })
    const pill = () =>
      view.container.querySelector(
        `[data-subsession-toggle="${waiting.id}"] > span`
      )
    expect(pill()?.className).toContain("amber")

    const active: ConversationRowData = {
      ...row,
      childCount: 2,
      activeChildCount: 1,
    }
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ul>
          <MobileConversationRow
            row={active}
            onOpen={vi.fn()}
            onToggleExpand={vi.fn()}
          />
        </ul>
      </NextIntlClientProvider>
    )
    expect(pill()?.className).toContain("emerald")

    act(() => markInboxStale())
    expect(pill()?.className).not.toContain("emerald")
  })

  it("renders guide rails and kind labels for nested sub-sessions", () => {
    const kinds: Array<{
      kind: ConversationRowData["kind"]
      expected: string
    }> = [
      {
        kind: "delegate",
        expected: enMessages.Folder.delegatedConversations.title,
      },
      { kind: "ask", expected: enMessages.Folder.askConversations.title },
      { kind: "check", expected: enMessages.Folder.checkConversations.title },
    ]
    for (const { kind, expected } of kinds) {
      const childRow = childConversationRowOf(makeConv(11, { kind }))
      const view = renderRow(false, childRow, { depth: 2 })
      expect(
        view.container.querySelectorAll("[data-mobile-subsession-rail]")
      ).toHaveLength(2)
      expect(view.getByText(expected)).toBeTruthy()
      view.unmount()
    }
  })

  it("shows relative time for running child rows when running_since is unknown", () => {
    const runningChild = childConversationRowOf(
      makeConv(12, {
        status: "in_progress",
        updated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      })
    )
    expect(runningChild.state).toEqual({ kind: "running", since: null })
    const view = renderRow(false, runningChild, { depth: 1 })
    expect(view.container.querySelector(".animate-spin")).not.toBeNull()
    expect(view.container.textContent).toMatch(/minutes? ago/)
  })

  it("derives child state precedence properly in childConversationRowOf", () => {
    const base = makeConv(20, { status: "in_progress" })
    const fromInbox = childConversationRowOf(base, {
      waitingChildId: 20,
      waitingBlock: { kind: "permission", since: 5000 },
      awaitingKind: "question",
    })
    expect(fromInbox.state).toEqual({
      kind: "needs",
      block: "permission",
      since: 5000,
    })

    const fromAttention = childConversationRowOf(base, {
      awaitingKind: "plan",
    })
    expect(fromAttention.state.kind).toBe("needs")
    if (fromAttention.state.kind === "needs") {
      expect(fromAttention.state.block).toBe("plan")
    }

    expect(
      childConversationRowOf(base, { awaitingKind: "source" }).state
    ).toMatchObject({ kind: "needs", block: "source" })

    const cancelled = childConversationRowOf(
      makeConv(21, { status: "cancelled" })
    )
    expect(cancelled.state).toEqual({ kind: "stopped" })
    expect(
      childConversationRowOf(
        makeConv(21, { status: "cancelled", turn_failed: true })
      ).state
    ).toEqual({ kind: "failed" })
    expect(
      childConversationRowOf(
        makeConv(21, {
          status: "cancelled",
          cut_off_at: "2026-12-10T12:00:00Z",
        })
      ).state
    ).toEqual({ kind: "interrupted" })

    const idle = childConversationRowOf(makeConv(22, { status: "completed" }))
    expect(idle.state).toEqual({ kind: "idle" })
    expect(idle.completed).toBe(true)
  })
})
