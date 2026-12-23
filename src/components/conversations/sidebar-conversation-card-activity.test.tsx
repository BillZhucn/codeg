import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  StaticWorkspaceActionsProvider,
  type WorkspaceActionsValue,
} from "@/contexts/workspace-context"
import enMessages from "@/i18n/messages/en.json"
import type { DbConversationSummary } from "@/lib/types"
import { SidebarConversationCard } from "./sidebar-conversation-card"

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => <span data-testid="agent-icon" />,
}))

function makeConv(
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id: 7,
    folder_id: 3,
    title: "Short title",
    title_locked: false,
    agent_type: "codex",
    status: "pending_review",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-12-18T10:00:00.000Z",
    updated_at: "2026-12-18T10:00:00.000Z",
    pinned_at: null,
    ...overrides,
  }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("SidebarConversationCard Activity presentation & Ask docking", () => {
  it("right-aligns the project chip and fixes the time column width while removing root rail in Activity mode", () => {
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv()}
          isSelected={false}
          timeLabel="4m"
          onSelect={vi.fn()}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
          activityMode
          projectLabel="Codeg"
        />
      </NextIntlClientProvider>
    )

    const projectChip = container.querySelector(
      "[data-project-chip]"
    ) as HTMLElement
    expect(projectChip).not.toBeNull()
    expect(projectChip.parentElement?.className).toContain("ml-auto")

    const timeEl = screen.getByText("4m")
    expect(timeEl.parentElement?.className).toContain("min-w-[2.25rem]")
    expect(timeEl.parentElement?.className).toContain("justify-end")

    // Root Activity rows omit the vertical rail line.
    expect(container.querySelector(".bg-activity-rail")).toBeNull()
  })

  it("keeps ancestor and self rails for expanded child sub-sessions in Activity mode and keeps root rail in Grouped mode", () => {
    const child = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 9, parent_id: 7 })}
          isSelected={false}
          depth={1}
          timeLabel="20h"
          onSelect={vi.fn()}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
          activityMode
        />
      </NextIntlClientProvider>
    )
    expect(
      child.container.querySelectorAll(".bg-activity-rail").length
    ).toBeGreaterThanOrEqual(2)

    const grouped = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 10 })}
          isSelected={false}
          depth={0}
          timeLabel="4m"
          onSelect={vi.fn()}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
        />
      </NextIntlClientProvider>
    )
    expect(grouped.container.querySelectorAll(".bg-activity-rail").length).toBe(
      1
    )
  })

  it("offers 'Open beside files (files pane)' in the context menu for ask/check conversations", () => {
    const openAskTab = vi.fn(() => "ask:42")
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StaticWorkspaceActionsProvider
          value={{ openAskTab } as unknown as WorkspaceActionsValue}
        >
          <SidebarConversationCard
            conversation={makeConv({
              id: 42,
              folder_id: 3,
              parent_id: 7,
              kind: "ask",
              title: "Side question",
            })}
            isSelected={false}
            depth={1}
            timeLabel="1m"
            onSelect={vi.fn()}
            onRename={vi.fn(async () => {})}
            onDelete={vi.fn(async () => {})}
            onStatusChange={vi.fn(async () => {})}
          />
        </StaticWorkspaceActionsProvider>
      </NextIntlClientProvider>
    )

    fireEvent.contextMenu(screen.getByText("Side question"))
    const item = screen.getByText(
      enMessages.Folder.askConversations.openBesideFiles
    )
    fireEvent.click(item)
    expect(openAskTab).toHaveBeenCalledWith({
      kind: "ask",
      conversationId: 42,
      parentConversationId: 7,
      agentType: "codex",
      folderId: 3,
      workingDir: null,
      title: "Side question",
    })
  })

  it("highlights unchecked finished runs with a Ready badge, medium title weight, and Mark as checked menu action", () => {
    const onMarkChecked = vi.fn()
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 55, title: "Finished background run" })}
          isSelected={false}
          timeLabel="2m"
          onSelect={vi.fn()}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
          unchecked
          onMarkChecked={onMarkChecked}
        />
      </NextIntlClientProvider>
    )

    const row = container.querySelector('[data-unchecked="ready"]')
    expect(row).not.toBeNull()
    const badge = container.querySelector('[data-unchecked-badge="ready"]')
    expect(badge?.textContent).toContain(
      enMessages.Folder.sidebar.statusUncheckedShort
    )
    expect(screen.getByText("Finished background run").className).toContain(
      "font-medium"
    )

    fireEvent.contextMenu(screen.getByText("Finished background run"))
    fireEvent.click(
      screen.getByText(enMessages.Folder.conversationCard.markChecked)
    )
    expect(onMarkChecked).toHaveBeenCalledWith(55)
  })

  it("renders a clickable persistent sub-session count pill only when collapsed with children", () => {
    const onSelect = vi.fn()
    const onToggleExpand = vi.fn()
    const { container, rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 70, child_count: 3 })}
          isSelected={false}
          hasChildren
          expanded={false}
          onToggleExpand={onToggleExpand}
          timeLabel="2h"
          onSelect={onSelect}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
        />
      </NextIntlClientProvider>
    )

    const pill = container.querySelector(
      "[data-subsession-count-badge]"
    ) as HTMLElement
    expect(pill).not.toBeNull()
    expect(pill.textContent).toBe("3")
    fireEvent.click(pill)
    expect(onToggleExpand).toHaveBeenCalledWith(70)
    expect(onSelect).not.toHaveBeenCalled()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 70, child_count: 3 })}
          isSelected={false}
          hasChildren
          expanded
          onToggleExpand={onToggleExpand}
          timeLabel="2h"
          onSelect={onSelect}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-subsession-count-badge]")).toBeNull()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={makeConv({ id: 70, child_count: 3 })}
          isSelected={false}
          hasChildren={false}
          expanded={false}
          onToggleExpand={onToggleExpand}
          timeLabel="2h"
          onSelect={onSelect}
          onRename={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onStatusChange={vi.fn(async () => {})}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-subsession-count-badge]")).toBeNull()
  })
})
