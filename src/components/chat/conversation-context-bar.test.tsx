import { Profiler } from "react"
import { act, render, screen, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ConversationFolderBranchPicker,
  ConversationHeaderFolderPicker,
  useConversationFolderBranchPickerVisible,
} from "./conversation-context-bar"
import type { FolderDetail } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

// ---------------------------------------------------------------------------
// Mocks. The header folder picker reads the tab store + tab actions and renders
// the shared FolderPicker (cmdk); the folder-display helpers run for real.
// ---------------------------------------------------------------------------

const openNewConversationTab = vi.fn()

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
      openChatModeTab: vi.fn(),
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

const repo = mkFolder({
  id: 1,
  name: "repo",
  path: "/repo",
  git_branch: "main",
})

beforeEach(() => {
  openNewConversationTab.mockClear()
  tabStoreRef.setState?.({ tabs: [], activeTabId: null })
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
    // Even a draft is static now: clicking the label opens no folder list, so
    // the other repo is unreachable and no switch fires.
    await user.click(screen.getByRole("button", { name: /repo/ }))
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
    await user.click(screen.getByRole("button", { name: /repo/ }))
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
    expect(screen.getByRole("button", { name: /chatModeLabel/ })).toBeTruthy()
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
