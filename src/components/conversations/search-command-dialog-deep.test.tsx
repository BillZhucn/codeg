import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { useConversationJumpStore } from "@/stores/conversation-jump-store"
import { SearchCommandDialog } from "./search-command-dialog"
import enMessages from "@/i18n/messages/en.json"

// The active folder and its conversations, per test: the agent filter chips
// only render once the folder holds more than one agent type.
const workspace = vi.hoisted(() => ({
  activeFolderId: null as number | null,
  conversations: [] as {
    id?: number
    folder_id: number
    agent_type: string
    title?: string | null
  }[],
}))

const apiMocks = vi.hoisted(() => ({
  listAllConversations: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(
    async () => []
  ),
  searchConversationPage: vi.fn(),
  openTab: vi.fn(),
  indexed: vi.fn(),
}))

vi.mock("./search/use-conversation-search", () => ({
  useConversationSearch: (input: { enabled: boolean; query: string }) => {
    apiMocks.indexed(input)
    return {
      hits: [],
      more: false,
      status: null,
      searching: false,
      failed: false,
    }
  },
}))

vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

vi.mock("@/lib/api", () => ({
  listAllConversations: apiMocks.listAllConversations,
  searchConversationPage: apiMocks.searchConversationPage,
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({ openTab: apiMocks.openTab }),
}))

vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({ openFilePreview: vi.fn() }),
}))

vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({ revealInFileTree: vi.fn() }),
  useOptionalAuxPanelContext: () => null,
  useOptionalAuxPanelTabs: () => null,
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolder:
      workspace.activeFolderId == null
        ? null
        : {
            id: workspace.activeFolderId,
            kind: "regular",
            name: "Current",
            path: "/repo",
          },
    activeFolderId: workspace.activeFolderId,
  }),
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (selector: (s: unknown) => unknown) =>
    selector({ conversations: workspace.conversations, allFolders: [] }),
}))

const fileTree = vi.hoisted(() => ({ reset: vi.fn() }))

vi.mock("@/hooks/use-file-tree", () => ({
  useFileTree: () => ({ allFiles: [], loading: false, reset: fileTree.reset }),
}))

function dialog(open: boolean) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SearchCommandDialog open={open} onOpenChange={() => {}} />
    </NextIntlClientProvider>
  )
}

function renderDialog() {
  return render(dialog(true))
}

const labels = enMessages.Folder.search
const emptyPage = { hits: [], unavailable: 0, pending: [] }
const result = (id: number, text = "needle", index = 5) => ({
  conversation_id: id,
  match_count: 1,
  matches: [
    {
      turn_index: index,
      at: "2026-12-12T10:00:00Z",
      turn_id: "turn-" + index,
      role: "assistant",
      quality: 2,
      excerpt: "found \u0002" + text + "\u0003 here",
    },
  ],
})
function row(id: number, title: string, folder_id = 1) {
  return {
    id,
    title,
    folder_id,
    status: "completed",
    agent_type: "codex",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

describe("SearchCommandDialog", () => {
  beforeEach(() => {
    workspace.activeFolderId = null
    workspace.conversations = []
    fileTree.reset.mockReset()
    apiMocks.listAllConversations.mockReset().mockResolvedValue([])
    apiMocks.searchConversationPage.mockReset().mockResolvedValue(emptyPage)
    apiMocks.openTab.mockReset()
    apiMocks.indexed.mockReset()
    useConversationJumpStore.setState({ jump: null })
  })

  it("keeps title hits searchable, merges previews and opens an individual child turn", async () => {
    workspace.activeFolderId = 1
    apiMocks.listAllConversations.mockResolvedValue([
      row(10, "Parent Chat"),
      { ...row(11, "Needle sub-session"), parent_id: 10 },
      row(22, "Different heading"),
    ])
    apiMocks.searchConversationPage
      .mockResolvedValueOnce({
        ...emptyPage,
        hits: [{ ...result(11), match_count: 2 }, result(22)],
      })
      .mockResolvedValueOnce({
        ...emptyPage,
        hits: [
          {
            ...result(11),
            match_count: 2,
            matches: [...result(11).matches, ...result(11, "older", 1).matches],
          },
        ],
      })
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.keyboard("needle")
    expect(await screen.findByText("Different heading")).toBeInTheDocument()
    expect(screen.getAllByText("Needle sub-session")).toHaveLength(1)
    expect(screen.getByText("↳ Parent Chat")).toBeInTheDocument()
    expect(apiMocks.listAllConversations).toHaveBeenCalledWith({
      include_children: true,
    })
    expect(apiMocks.searchConversationPage).toHaveBeenCalledWith({
      query: "needle",
      conversation_ids: [11, 10, 22],
      cache_only: true,
      scope: "all",
    })
    expect(screen.getByText(labels.titleMatchesHeading)).toBeInTheDocument()
    expect(screen.getByText(labels.contentMatchesHeading)).toBeInTheDocument()
    expect(document.querySelector("mark")?.textContent).toBe("needle")
    await user.click(screen.getByRole("button", { name: /2 matches/ }))
    expect(apiMocks.openTab).not.toHaveBeenCalled()
    await user.click(await screen.findByText("older"))
    expect(apiMocks.openTab).toHaveBeenCalledWith(1, 11, "codex", true)
    expect(useConversationJumpStore.getState().jump).toMatchObject({
      conversationId: 11,
      target: {
        matchId: 0,
        onDemand: {
          turn_id: "turn-1",
          role: "assistant",
          at: "2026-12-12T10:00:00Z",
          excerpt: result(11, "older", 1).matches[0]!.excerpt,
        },
      },
    })
  })

  it("ranks literal titles with reordered terms and searches other projects on demand", async () => {
    workspace.activeFolderId = 1
    apiMocks.listAllConversations.mockResolvedValue([
      row(1, "进度 50% 的 CST_1"),
      row(2, "CST_1 50%"),
      row(3, "CSTa1 50%"),
      row(4, "CST_1 50% project", 2),
    ])
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    expect(screen.getByLabelText(labels.projects)).toHaveValue("all")
    await user.selectOptions(screen.getByLabelText(labels.projects), "current")
    await user.selectOptions(screen.getByLabelText(labels.searchIn), "titles")
    await user.keyboard("CST_1 50%")
    const options = await screen.findAllByRole("option", { name: /CST_1/ })
    expect(options).toHaveLength(2)
    expect(options[0]).toHaveTextContent("CST_1 50%")
    expect(screen.queryByText("CSTa1 50%")).toBeNull()
    await user.selectOptions(screen.getByLabelText(labels.projects), "all")
    await user.click(await screen.findByText("CST_1 50% project"))
    expect(apiMocks.openTab).toHaveBeenCalledWith(2, 4, "codex", true)
    expect(apiMocks.searchConversationPage).not.toHaveBeenCalled()
  })

  it("filters by speaker and update time before reading messages, and retries errors", async () => {
    apiMocks.listAllConversations.mockResolvedValue([
      row(1, "needle"),
      { ...row(2, "older"), updated_at: "2020-01-01T00:00:00Z" },
    ])
    apiMocks.searchConversationPage
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...emptyPage, pending: [1] })
      .mockResolvedValueOnce({ ...emptyPage, hits: [result(1)] })
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.selectOptions(
      screen.getByLabelText(labels.searchIn),
      "assistant"
    )
    await user.selectOptions(screen.getByLabelText(labels.updated), "7")
    await user.keyboard("needle")
    expect(screen.queryByText("needle")).toBeNull()
    await user.click(await screen.findByText(labels.retry))
    expect(
      await screen.findByText("needle", { selector: "mark" })
    ).toBeInTheDocument()
    expect(apiMocks.searchConversationPage).toHaveBeenLastCalledWith({
      query: "needle",
      conversation_ids: [1],
      scope: "assistant",
      cache_only: false,
    })
  })

  it("lets the keyboard pause and resume without opening the selected result", async () => {
    apiMocks.listAllConversations.mockResolvedValue([row(1, "Needle")])
    let finishProbe!: () => void
    apiMocks.searchConversationPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishProbe = () => resolve({ ...emptyPage, pending: [1] })
        })
    )
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.keyboard("needle")
    await vi.waitFor(() => expect(finishProbe).toBeDefined())
    const pause = await screen.findByRole("button", { name: labels.pause })
    act(() => pause.focus())
    await user.keyboard("{Enter}")
    expect(apiMocks.openTab).not.toHaveBeenCalled()
    await act(async () => finishProbe())
    const resume = await screen.findByRole("button", { name: labels.continue })
    act(() => resume.focus())
    await user.keyboard("{Enter}")
    await vi.waitFor(() =>
      expect(apiMocks.searchConversationPage).toHaveBeenCalledTimes(2)
    )
    expect(apiMocks.openTab).not.toHaveBeenCalled()
  })

  it("can resume past 120 cold transcripts with no duplicate reads or false empty state", async () => {
    apiMocks.listAllConversations.mockResolvedValue(
      Array.from({ length: 125 }, (_, i) => row(i + 1, "Chat " + i))
    )
    const reads: number[] = []
    apiMocks.searchConversationPage.mockImplementation(
      async ({ cache_only, conversation_ids }) => {
        if (cache_only) return { ...emptyPage, pending: conversation_ids }
        reads.push(...conversation_ids)
        return {
          ...emptyPage,
          hits: conversation_ids.includes(125) ? [result(125)] : [],
        }
      }
    )
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.keyboard("needle")
    const more = await screen.findByText(labels.continue)
    expect(screen.getByText(labels.partial)).toBeInTheDocument()
    expect(reads.length).toBeLessThanOrEqual(120)
    await user.click(more)
    expect(await screen.findByText("Chat 124")).toBeInTheDocument()
    expect(reads).toEqual(Array.from({ length: 125 }, (_, i) => i + 1))
  })

  it("invalidates old results immediately and never starts a late disk page after the query changes", async () => {
    apiMocks.listAllConversations.mockResolvedValue([
      row(1, "Auth session"),
      row(2, "Billing session"),
    ])
    let resolveLate: ((page: unknown) => void) | undefined
    apiMocks.searchConversationPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve
        })
    )
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    const input = screen.getByPlaceholderText(labels.placeholder)
    await user.keyboard("auth")
    expect(await screen.findByText("Auth session")).toBeInTheDocument()
    await vi.waitFor(() => expect(resolveLate).toBeDefined())
    await user.clear(input)
    await user.type(input, "billing")
    expect(screen.queryByText("Auth session")).toBeNull()
    await act(async () =>
      resolveLate?.({ ...emptyPage, hits: [result(1)], pending: [2] })
    )
    expect(await screen.findByText("Billing session")).toBeInTheDocument()
    expect(screen.queryByText("Auth session")).toBeNull()
    expect(apiMocks.searchConversationPage).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: "auth", cache_only: false })
    )
    expect(apiMocks.listAllConversations).toHaveBeenCalledTimes(1)
  })
  it("uses the index until requested, carries the active scope between modes, and ignores stale keys", async () => {
    const user = userEvent.setup()
    workspace.activeFolderId = 1
    apiMocks.listAllConversations.mockResolvedValue([
      row(1, "Alpha"),
      row(2, "Beta", 2),
    ])
    renderDialog()
    await user.click(screen.getByRole("button", { name: "Current" }))
    await user.keyboard("alpha")
    expect(apiMocks.listAllConversations).not.toHaveBeenCalled()
    expect(apiMocks.searchConversationPage).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    expect(screen.getByLabelText(labels.projects)).toHaveValue("current")
    expect(await screen.findByText("Alpha")).toBeInTheDocument()
    expect(apiMocks.indexed).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false })
    )
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    expect(screen.getByRole("button", { name: "Current" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(apiMocks.indexed).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, query: "alpha", folderIds: [1] })
    )
  })
  it("retains the indexed location when a cached result has both representations", async () => {
    const user = userEvent.setup()
    apiMocks.listAllConversations.mockResolvedValue([row(1, "Alpha")])
    const hit = result(1)
    apiMocks.searchConversationPage.mockResolvedValue({
      ...emptyPage,
      hits: [
        {
          ...hit,
          matches: [{ ...hit.matches[0], match_id: 456, item_id: "old-id" }],
        },
      ],
    })
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.keyboard("needle")
    await user.click(await screen.findByText("needle", { selector: "mark" }))
    expect(useConversationJumpStore.getState().jump?.target).toEqual({
      matchId: 456,
    })
  })

  it("retires the index preview when the authoritative page no longer has the words", async () => {
    const user = userEvent.setup()
    apiMocks.listAllConversations.mockResolvedValue([row(1, "Stale title")])
    let finish!: () => void
    apiMocks.searchConversationPage
      .mockResolvedValueOnce({ ...emptyPage, hits: [result(1)], pending: [1] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(emptyPage)
          })
      )
    renderDialog()
    await user.click(screen.getByRole("button", { name: labels.deepSearch }))
    await user.keyboard("needle")
    expect(await screen.findByText("Stale title")).toBeInTheDocument()
    await act(async () => finish())
    expect(screen.queryByText("Stale title")).toBeNull()
    expect(screen.getByText(labels.noResults)).toBeInTheDocument()
  })
})
