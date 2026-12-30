import { MobileUiProvider } from "@/contexts/mobile-ui-context"
import { decorPartOf } from "@/lib/theme-decor/test-parts"
import { Profiler } from "react"
import { act, render, screen, cleanup, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ConversationFolderBranchPicker,
  ConversationHeaderFolderPicker,
  useConversationFolderBranchPickerVisible,
} from "./conversation-context-bar"
import {
  TabHibernationHoldProvider,
  hasTabHibernationHold,
} from "@/contexts/tab-hibernation-hold-context"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

// ---------------------------------------------------------------------------
// Mocks. The header folder picker reads the tab store + tab actions and renders
// the shared FolderPicker (cmdk); the folder-display helpers run for real.
// ---------------------------------------------------------------------------

const openNewConversationTab = vi.fn()
const openChatModeTab = vi.fn()
const moveConversationsMock = vi.fn()

vi.mock("@/lib/api", () => ({
  moveConversations: (...args: unknown[]) => moveConversationsMock(...args),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock("@/components/layout/branch-dropdown", () => ({
  BranchDropdown: () => <div data-testid="branch-dropdown" />,
}))

type MockTab = {
  id: string
  folderId: number
  conversationId: number | null
  isChat?: boolean
}

type MockTabState = {
  tabs: MockTab[]
  activeTabId: string | null
}

const tabStoreRef = vi.hoisted(() => ({
  setState: null as
    | ((
        partial:
          | Partial<MockTabState>
          | ((s: MockTabState) => Partial<MockTabState>)
      ) => void)
    | null,
}))

vi.mock("@/contexts/tab-context", async () => {
  const { create } = await import("zustand")
  const store = create<MockTabState>(() => ({
    tabs: [],
    activeTabId: null,
  }))
  tabStoreRef.setState = store.setState
  return {
    useTabStore: store,
    useTabActions: () => ({
      openNewConversationTab,
      openChatModeTab,
    }),
  }
})

function mkFolder(p: Partial<FolderDetail> & { id: number }): FolderDetail {
  return {
    name: `folder-${p.id}`,
    path: `/repo/folder-${p.id}`,
    git_branch: null,
    default_agent_type: null,
    last_opened_at: "2026-01-01T00:00:00Z",
    sort_order: p.id,
    color: "blue",
    parent_id: null,
    kind: "regular",
    alias: null,
    group_id: null,
    ...p,
  }
}

function mkConv(
  p: Partial<DbConversationSummary> & { id: number; folder_id: number }
): DbConversationSummary {
  return {
    title: `conv-${p.id}`,
    title_locked: false,
    agent_type: "claude",
    status: "idle",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 1,
    child_count: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    pinned_at: null,
    parent_id: null,
    ...p,
  }
}

const repo = mkFolder({
  id: 1,
  name: "repo",
  path: "/repo",
  git_branch: "main",
})

beforeEach(() => {
  openNewConversationTab.mockClear()
  moveConversationsMock.mockReset()
  moveConversationsMock.mockResolvedValue({ moved: [], skipped: [] })
  tabStoreRef.setState?.({ tabs: [], activeTabId: null })
  openChatModeTab.mockClear()
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    folders: [repo],
    allFolders: [repo],
    branches: new Map([[1, "main"]]),
  })
})

afterEach(() => cleanup())

// The conversation header renders the owning folder as a STATIC breadcrumb —
// folder (and chat-mode) switching moved to the below-composer picker row, so
// the header never opens a popover, even for a draft. `next-intl` is mocked to
// echo keys, so a translated label like the chat-mode item reads back as its key.
describe("ConversationHeaderFolderPicker", () => {
  it("renders a draft's folder name as a static (non-switchable) breadcrumb", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-draft", folderId: 1, conversationId: null }],
      activeTabId: "tab-draft",
    })

    const user = userEvent.setup()
    render(<ConversationHeaderFolderPicker tabId="tab-draft" />)
    // Even a draft is static now: no button (so presses drag the window in
    // focus top bars), and clicking the label opens no folder list.
    expect(screen.queryByRole("button", { name: /repo/ })).toBeNull()
    await user.click(screen.getByText("repo"))
    expect(screen.queryByText("other-repo")).toBeNull()
    expect(openNewConversationTab).not.toHaveBeenCalled()
  })

  it("renders a static (non-switchable) chip for an existing conversation", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-1", folderId: 1, conversationId: 42 }],
      activeTabId: "tab-1",
    })

    const user = userEvent.setup()
    render(<ConversationHeaderFolderPicker tabId="tab-1" />)
    expect(screen.queryByRole("button", { name: /repo/ })).toBeNull()
    await user.click(screen.getByText("repo"))
    // Non-editable: clicking opens no folder list, so the other repo is
    // unreachable and no switch fires.
    expect(screen.queryByText("other-repo")).toBeNull()
    expect(openNewConversationTab).not.toHaveBeenCalled()
  })

  it("shows the chat-mode label for a folderless chat tab", () => {
    tabStoreRef.setState?.({
      tabs: [
        { id: "tab-chat", folderId: 999, conversationId: null, isChat: true },
      ],
      activeTabId: "tab-chat",
    })

    render(<ConversationHeaderFolderPicker tabId="tab-chat" />)
    expect(screen.queryByRole("button", { name: /chatModeLabel/ })).toBeNull()
    expect(screen.getByText("chatModeLabel")).toBeTruthy()
  })
})

function VisibilityProbe({ tabId }: { tabId: string }) {
  const visible = useConversationFolderBranchPickerVisible(tabId)
  return <div data-testid="picker-visible">{String(visible)}</div>
}

describe("selector narrowing for tabId-bound pickers", () => {
  it("does not re-render bound pickers or visibility hook when activeTabId switches or unrelated tabs/folders change", () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    const tab1: MockTab = { id: "tab-1", folderId: 1, conversationId: 10 }
    const tab2: MockTab = { id: "tab-2", folderId: 2, conversationId: 20 }
    useAppWorkspaceStore.setState({
      folders: [repo],
      allFolders: [repo, other],
    })
    tabStoreRef.setState?.({
      tabs: [tab1, tab2],
      activeTabId: "tab-1",
    })

    const headerRenders = vi.fn()
    const pickerRenders = vi.fn()
    const visibleRenders = vi.fn()

    render(
      <>
        <Profiler id="header-picker" onRender={headerRenders}>
          <ConversationHeaderFolderPicker tabId="tab-1" />
        </Profiler>
        <Profiler id="branch-picker" onRender={pickerRenders}>
          <ConversationFolderBranchPicker tabId="tab-1" />
        </Profiler>
        <Profiler id="visible-hook" onRender={visibleRenders}>
          <VisibilityProbe tabId="tab-1" />
        </Profiler>
      </>
    )

    expect(headerRenders).toHaveBeenCalledTimes(1)
    expect(pickerRenders).toHaveBeenCalledTimes(1)
    expect(visibleRenders).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("picker-visible").textContent).toBe("true")

    // Switching activeTabId to tab-2 must not re-render any tab-1-bound consumer.
    act(() => {
      tabStoreRef.setState?.({ activeTabId: "tab-2" })
    })
    expect(headerRenders).toHaveBeenCalledTimes(1)
    expect(pickerRenders).toHaveBeenCalledTimes(1)
    expect(visibleRenders).toHaveBeenCalledTimes(1)

    // Mutating an unrelated tab (tab-2) must not re-render any tab-1 consumer.
    act(() => {
      tabStoreRef.setState?.((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === "tab-2" ? { ...t, conversationId: 99 } : t
        ),
      }))
    })
    expect(headerRenders).toHaveBeenCalledTimes(1)
    expect(pickerRenders).toHaveBeenCalledTimes(1)
    expect(visibleRenders).toHaveBeenCalledTimes(1)

    // Updating s.folders / unrelated allFolders must not re-render header picker
    // (editable=false skips s.folders) or bound bound picker/visibility hook.
    const third = mkFolder({ id: 3, name: "third-repo", path: "/repo/third" })
    act(() => {
      useAppWorkspaceStore.setState({
        folders: [repo, other, third],
        allFolders: [repo, other, third],
      })
    })
    expect(headerRenders).toHaveBeenCalledTimes(1)
    expect(pickerRenders).toHaveBeenCalledTimes(1)
    expect(visibleRenders).toHaveBeenCalledTimes(1)

    // Mutating tab-1's conversationId re-renders the pickers (which read
    // ownTab.conversationId) but keeps visibility boolean's selector unchanged.
    act(() => {
      tabStoreRef.setState?.((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === "tab-1" ? { ...t, conversationId: 11 } : t
        ),
      }))
    })
    expect(headerRenders).toHaveBeenCalledTimes(2)
    expect(pickerRenders).toHaveBeenCalledTimes(2)
    expect(visibleRenders).toHaveBeenCalledTimes(1)

    // Positive control: changing tab-1's folderId re-renders all three.
    act(() => {
      tabStoreRef.setState?.((s) => ({
        tabs: s.tabs.map((t) => (t.id === "tab-1" ? { ...t, folderId: 2 } : t)),
      }))
    })
    expect(headerRenders).toHaveBeenCalledTimes(3)
    expect(pickerRenders).toHaveBeenCalledTimes(3)
    expect(visibleRenders).toHaveBeenCalledTimes(2)
  })
})

describe("ConversationFolderBranchPicker", () => {
  it("opens draft folder picker with top-level folders and chat mode, and switches via openNewConversationTab", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    const worktree = mkFolder({
      id: 5,
      name: "repo-wt",
      path: "/repo-wt",
      parent_id: 1,
    })
    useAppWorkspaceStore.setState({
      folders: [repo, other, worktree],
      allFolders: [repo, other, worktree],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-draft", folderId: 1, conversationId: null }],
      activeTabId: "tab-draft",
    })

    const user = userEvent.setup()
    render(<ConversationFolderBranchPicker tabId="tab-draft" />)

    const trigger = screen.getByRole("button", { name: /repo/ })
    expect(trigger.querySelector("svg.lucide-chevron-down")).not.toBeNull()

    await user.click(trigger)
    expect(screen.getByText("other-repo")).toBeTruthy()
    expect(screen.queryByText("repo-wt")).toBeNull()
    expect(screen.getByText("chatModeLabel")).toBeTruthy()

    await user.click(screen.getByText("other-repo"))
    expect(openNewConversationTab).toHaveBeenCalledWith(2, "/repo/other", {
      inheritFromActive: true,
      retargetTabId: "tab-draft",
    })
    expect(moveConversationsMock).not.toHaveBeenCalled()
  })

  it("opens move popover for a movable bound conversation and confirms relocation via MoveConversationDialog", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    const worktree = mkFolder({
      id: 5,
      name: "repo-wt",
      path: "/repo-wt",
      parent_id: 1,
    })
    const personal = mkFolder({
      id: 8,
      name: "Personal",
      path: "/data/personal",
      kind: "personal",
    })
    moveConversationsMock.mockResolvedValue({ moved: [42], skipped: [] })
    useAppWorkspaceStore.setState({
      folders: [repo, other, worktree, personal],
      allFolders: [repo, other, worktree, personal],
      conversations: [mkConv({ id: 42, folder_id: 1, title: "[Fork] task" })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-42", folderId: 1, conversationId: 42 }],
      activeTabId: "tab-42",
    })

    const user = userEvent.setup()
    render(<ConversationFolderBranchPicker tabId="tab-42" />)

    const trigger = screen.getByRole("button", { name: /repo/ })
    expect(trigger.querySelector("svg.lucide-chevron-down")).not.toBeNull()

    await user.click(trigger)
    expect(screen.getByText("menuLabel")).toBeTruthy()
    expect(screen.getByText("other-repo")).toBeTruthy()
    expect(screen.getByText("repo-wt")).toBeTruthy()
    expect(screen.queryByText("Personal")).toBeNull()
    expect(screen.queryByText("/repo")).toBeNull()
    expect(screen.queryByText("chatModeLabel")).toBeNull()

    await user.click(screen.getByText("other-repo"))
    expect(screen.getByRole("dialog")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "move" }))

    expect(moveConversationsMock).toHaveBeenCalledWith([42], 2)
    expect(openNewConversationTab).not.toHaveBeenCalled()
  })

  it("holds tab hibernation while MoveConversationDialog is open and releases on cancel", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
      conversations: [mkConv({ id: 42, folder_id: 1 })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-42", folderId: 1, conversationId: 42 }],
      activeTabId: "tab-42",
    })

    const user = userEvent.setup()
    render(
      <TabHibernationHoldProvider tabId="tab-42">
        <ConversationFolderBranchPicker tabId="tab-42" />
      </TabHibernationHoldProvider>
    )

    expect(hasTabHibernationHold("tab-42")).toBe(false)

    await user.click(screen.getByRole("button", { name: /repo/ }))
    await user.click(screen.getByText("other-repo"))
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(hasTabHibernationHold("tab-42")).toBe(true)

    await user.click(screen.getByRole("button", { name: "cancel" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(hasTabHibernationHold("tab-42")).toBe(false)
  })

  it("lets a bound worktree conversation move to its parent repo while excluding its own worktree", async () => {
    const worktree = mkFolder({
      id: 5,
      name: "repo-wt",
      path: "/repo-wt",
      parent_id: 1,
    })
    useAppWorkspaceStore.setState({
      folders: [repo, worktree],
      allFolders: [repo, worktree],
      conversations: [mkConv({ id: 55, folder_id: 5 })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-55", folderId: 5, conversationId: 55 }],
      activeTabId: "tab-55",
    })

    const user = userEvent.setup()
    render(<ConversationFolderBranchPicker tabId="tab-55" />)

    await user.click(screen.getByRole("button", { name: /repo/ }))
    expect(screen.getByText("/repo")).toBeTruthy()
    expect(screen.queryByText("/repo-wt")).toBeNull()
  })

  it("lets a bound chat conversation move to a regular open folder", async () => {
    const chatFolder = mkFolder({
      id: 9,
      name: "Chat",
      path: "/data/chat/1",
      kind: "chat",
    })
    useAppWorkspaceStore.setState({
      folders: [repo],
      allFolders: [repo, chatFolder],
      conversations: [mkConv({ id: 77, folder_id: 9, kind: "chat" })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-77", folderId: 9, conversationId: 77 }],
      activeTabId: "tab-77",
    })

    const user = userEvent.setup()
    render(<ConversationFolderBranchPicker tabId="tab-77" />)

    await user.click(screen.getByRole("button", { name: /chatModeLabel/ }))
    expect(screen.getByText("menuLabel")).toBeTruthy()
    await user.click(screen.getByText("repo"))
    expect(screen.getByRole("dialog")).toBeTruthy()
  })

  it("shows noTargets when no other open folders exist in move mode", async () => {
    useAppWorkspaceStore.setState({
      folders: [repo],
      allFolders: [repo],
      conversations: [mkConv({ id: 42, folder_id: 1 })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-42", folderId: 1, conversationId: 42 }],
      activeTabId: "tab-42",
    })

    const user = userEvent.setup()
    render(<ConversationFolderBranchPicker tabId="tab-42" />)

    await user.click(screen.getByRole("button", { name: /repo/ }))
    expect(screen.getByText("noTargets")).toBeTruthy()
  })

  it.each([
    {
      label: "loop conversation",
      conversation: mkConv({ id: 60, folder_id: 1, kind: "loop" }),
      parentMap: new Map<number, number>(),
    },
    {
      label: "subsession with parent_id",
      conversation: mkConv({ id: 61, folder_id: 1, parent_id: 10 }),
      parentMap: new Map<number, number>(),
    },
    {
      label: "conversation recorded in parentByConversationId",
      conversation: mkConv({ id: 62, folder_id: 1 }),
      parentMap: new Map<number, number>([[62, 10]]),
    },
  ])(
    "renders a static chip without chevron for non-movable $label",
    async ({ conversation, parentMap }) => {
      const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
      useAppWorkspaceStore.setState({
        folders: [repo, other],
        allFolders: [repo, other],
        conversations: [conversation],
        parentByConversationId: parentMap,
      })
      tabStoreRef.setState?.({
        tabs: [{ id: "tab-nm", folderId: 1, conversationId: conversation.id }],
        activeTabId: "tab-nm",
      })

      const user = userEvent.setup()
      render(<ConversationFolderBranchPicker tabId="tab-nm" />)

      const trigger = screen.getByRole("button", { name: /repo/ })
      expect(trigger.querySelector("svg.lucide-chevron-down")).toBeNull()
      await user.click(trigger)
      expect(screen.queryByText("other-repo")).toBeNull()
      expect(screen.queryByText("menuLabel")).toBeNull()
    }
  )

  it("renders a static chip without chevron when override.editable is false", async () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
      conversations: [mkConv({ id: 42, folder_id: 1 })],
    })

    const user = userEvent.setup()
    render(
      <ConversationFolderBranchPicker
        override={{
          folderId: 1,
          editable: false,
          onSelectFolder: vi.fn(),
          onSelectChatMode: vi.fn(),
        }}
      />
    )

    const trigger = screen.getByRole("button", { name: /repo/ })
    expect(trigger.querySelector("svg.lucide-chevron-down")).toBeNull()
    await user.click(trigger)
    expect(screen.queryByText("other-repo")).toBeNull()
  })

  it("does not re-render a movable bound picker when folders or unrelated conversations change while closed", () => {
    const other = mkFolder({ id: 2, name: "other-repo", path: "/repo/other" })
    const conv42 = mkConv({ id: 42, folder_id: 1 })
    const conv99 = mkConv({ id: 99, folder_id: 2 })
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
      conversations: [conv42, conv99],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-42", folderId: 1, conversationId: 42 }],
      activeTabId: "tab-42",
    })

    const pickerRenders = vi.fn()
    render(
      <Profiler id="movable-picker" onRender={pickerRenders}>
        <ConversationFolderBranchPicker tabId="tab-42" />
      </Profiler>
    )

    const baseline = pickerRenders.mock.calls.length
    expect(baseline).toBeGreaterThanOrEqual(1)

    const third = mkFolder({ id: 3, name: "third-repo", path: "/repo/third" })
    act(() => {
      useAppWorkspaceStore.setState({
        folders: [repo, other, third],
        allFolders: [repo, other, third],
      })
    })
    expect(pickerRenders).toHaveBeenCalledTimes(baseline)

    act(() => {
      useAppWorkspaceStore.setState({
        conversations: [conv42, { ...conv99, title: "updated-99" }],
      })
    })
    expect(pickerRenders).toHaveBeenCalledTimes(baseline)

    // Positive control: toggling tab-42's conversation movability re-renders.
    act(() => {
      useAppWorkspaceStore.setState({
        conversations: [{ ...conv42, kind: "loop" }, conv99],
      })
    })
    expect(pickerRenders.mock.calls.length).toBeGreaterThan(baseline)
  })

  it("reveals header and below-composer pickers once a closed folder is seeded into allFolders", () => {
    const closedFolder = mkFolder({
      id: 77,
      name: "sync-upstream-v0.58",
      path: "/wt/sync-upstream-v0.58",
    })
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      conversations: [mkConv({ id: 375, folder_id: 77 })],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-375", folderId: 77, conversationId: 375 }],
      activeTabId: "tab-375",
    })

    function VisibilityProbe() {
      const visible = useConversationFolderBranchPickerVisible("tab-375")
      return <div data-testid="picker-visible">{String(visible)}</div>
    }

    render(
      <>
        <VisibilityProbe />
        <ConversationHeaderFolderPicker tabId="tab-375" />
        <ConversationFolderBranchPicker tabId="tab-375" />
      </>
    )

    expect(screen.getByTestId("picker-visible")).toHaveTextContent("false")
    expect(screen.queryByTestId("branch-dropdown")).toBeNull()

    act(() => {
      useAppWorkspaceStore.getState().upsertKnownFolder(closedFolder)
    })

    expect(useAppWorkspaceStore.getState().folders).toEqual([])
    expect(screen.getByTestId("picker-visible")).toHaveTextContent("true")
    expect(
      screen.getAllByText("sync-upstream-v0.58").length
    ).toBeGreaterThanOrEqual(2)
    expect(screen.getByTestId("branch-dropdown")).toBeTruthy()
  })
})

describe("ConversationFolderBranchPicker on the phone", () => {
  const other = mkFolder({
    id: 2,
    name: "other-repo",
    path: "/work/clients/acme/other-repo",
    alias: "Acme",
  })

  async function openSheet() {
    useAppWorkspaceStore.setState({
      folders: [repo, other],
      allFolders: [repo, other],
    })
    tabStoreRef.setState?.({
      tabs: [{ id: "tab-draft", folderId: 1, conversationId: null }],
      activeTabId: "tab-draft",
    })
    const user = userEvent.setup()
    render(
      <MobileUiProvider>
        <ConversationFolderBranchPicker tabId="tab-draft" />
      </MobileUiProvider>
    )
    await user.click(screen.getByRole("button", { name: "repo" }))
    const sheet = await screen.findByRole("dialog", { name: "folderTitle" })
    return { user, sheet }
  }

  it("opens a sheet to search the folders in, the keyboard down", async () => {
    const { user, sheet } = await openSheet()
    expect(sheet).toHaveAttribute("data-slot", "drawer-popup")
    const search = within(sheet).getByRole("textbox")
    expect(search).not.toHaveFocus()
    const chosen = within(sheet).getByRole("button", { current: true })
    expect(chosen).toHaveTextContent("/repo")
    expect(decorPartOf(search, "field")).not.toBeNull()
    expect(decorPartOf(chosen, "menuItem", "active")).toBe(chosen)

    await user.type(search, "acme other")
    expect(within(sheet).queryByRole("button", { current: true })).toBeNull()
    await user.click(within(sheet).getByRole("button", { name: /other-repo/ }))
    expect(openNewConversationTab).toHaveBeenCalledWith(
      2,
      "/work/clients/acme/other-repo",
      { inheritFromActive: true, retargetTabId: "tab-draft" }
    )
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("keeps the chat mode in reach whatever is searched", async () => {
    const { user, sheet } = await openSheet()
    await user.type(within(sheet).getByRole("textbox"), "nothing like it")
    expect(sheet).toHaveTextContent("noFolders")
    const chat = within(sheet).getByRole("button", { name: "chatModeLabel" })
    expect(decorPartOf(chat, "menuItem")).toBe(chat)
    await user.click(chat)
    expect(openChatModeTab).toHaveBeenCalledWith({ retargetTabId: "tab-draft" })
  })
})
