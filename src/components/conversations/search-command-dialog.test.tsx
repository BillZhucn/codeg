import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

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
  searchConversationContents: vi.fn<
    (...args: unknown[]) => Promise<{ hits: unknown[]; truncated: boolean }>
  >(async () => ({
    hits: [],
    truncated: false,
  })),
  openTab: vi.fn(),
}))

vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

vi.mock("@/lib/api", () => ({
  listAllConversations: apiMocks.listAllConversations,
  searchConversationContents: apiMocks.searchConversationContents,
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
    activeFolder: null,
    activeFolderId: workspace.activeFolderId,
  }),
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (selector: (s: unknown) => unknown) =>
    selector({ conversations: workspace.conversations }),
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

describe("SearchCommandDialog focus", () => {
  beforeEach(() => {
    workspace.activeFolderId = null
    workspace.conversations = []
    fileTree.reset.mockReset()
    apiMocks.listAllConversations.mockReset().mockResolvedValue([])
    apiMocks.searchConversationContents
      .mockReset()
      .mockResolvedValue({ hits: [], truncated: false })
    apiMocks.openTab.mockReset()
  })

  it("opens with the cursor in the search box, so typing searches", async () => {
    const user = userEvent.setup()
    renderDialog()

    const input = await screen.findByPlaceholderText(
      enMessages.Folder.search.placeholder
    )
    expect(input).toHaveFocus()

    await user.keyboard("auth")
    expect(input).toHaveValue("auth")
  })

  it("keeps the cursor in the search box when switching tabs", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(
      screen.getByRole("button", { name: enMessages.Folder.search.tabFiles })
    )

    expect(
      await screen.findByPlaceholderText(
        enMessages.Folder.search.filePlaceholder
      )
    ).toHaveFocus()
  })

  it("keeps the cursor in the search box when picking an agent filter", async () => {
    workspace.activeFolderId = 1
    workspace.conversations = [
      { folder_id: 1, agent_type: "claude_code" },
      { folder_id: 1, agent_type: "codex" },
    ]
    const user = userEvent.setup()
    renderDialog()

    const input = await screen.findByPlaceholderText(
      enMessages.Folder.search.placeholder
    )
    await user.click(screen.getByRole("button", { name: "Codex" }))
    expect(input).toHaveFocus()

    await user.click(
      screen.getByRole("button", { name: enMessages.Folder.search.allAgents })
    )
    expect(input).toHaveFocus()
  })

  it("pulls the cursor back when the chat composer behind it takes focus", async () => {
    // The composer refocuses itself when an agent turn ends, whether or not
    // the dialog is open over it. The dialog's focus trap must bring the
    // cursor back, or the rest of the query is typed into the composer.
    const composer = document.createElement("textarea")
    document.body.appendChild(composer)
    try {
      const user = userEvent.setup()
      renderDialog()

      const input = await screen.findByPlaceholderText(
        enMessages.Folder.search.placeholder
      )
      act(() => composer.focus())
      expect(input).toHaveFocus()

      await user.keyboard("auth")
      expect(input).toHaveValue("auth")
      expect(composer).toHaveValue("")
    } finally {
      composer.remove()
    }
  })

  it("asks for a native snapshot newer than each opening once it closes", () => {
    const { rerender } = render(dialog(false))
    expect(fileTree.reset).toHaveBeenLastCalledWith(true)
    rerender(dialog(true))
    fileTree.reset.mockClear()
    rerender(dialog(false))
    expect(fileTree.reset).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("searches child conversations and chat content title-first without cmdk filtering out content hits", async () => {
    workspace.activeFolderId = 1
    workspace.conversations = [
      { id: 10, folder_id: 1, agent_type: "claude_code", title: "Parent Chat" },
    ]
    apiMocks.listAllConversations.mockResolvedValue([
      {
        id: 11,
        folder_id: 1,
        agent_type: "codex",
        status: "completed",
        title: "Needle sub-session",
        parent_id: 10,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ])
    apiMocks.searchConversationContents.mockResolvedValue({
      hits: [
        {
          conversation: {
            id: 22,
            folder_id: 1,
            agent_type: "claude_code",
            status: "completed",
            title: "Completely different heading",
            parent_id: 10,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          excerpt: "discussed \u0002needle\u0003 inside message",
          role: "assistant",
          match_count: 3,
          parent_title: "Parent Chat",
        },
      ],
      truncated: false,
    })

    const user = userEvent.setup()
    renderDialog()
    await user.keyboard("needle")

    expect(await screen.findByText("Needle sub-session")).toBeInTheDocument()
    expect(
      await screen.findByText("Completely different heading")
    ).toBeInTheDocument()
    expect(apiMocks.listAllConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        folder_ids: [1],
        search: "needle",
        include_children: true,
      })
    )
    expect(apiMocks.searchConversationContents).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "needle",
        folder_ids: [1],
        include_children: true,
        exclude_conversation_ids: [11],
      })
    )
    expect(
      screen.getByText(enMessages.Folder.search.titleMatchesHeading)
    ).toBeInTheDocument()
    expect(
      screen.getByText(enMessages.Folder.search.contentMatchesHeading)
    ).toBeInTheDocument()
    expect(screen.getAllByText("↳ Parent Chat")).toHaveLength(2)
    expect(screen.getByText("3 matches")).toBeInTheDocument()
    const mark = document.querySelector("mark")
    expect(mark?.textContent).toBe("needle")

    await user.click(screen.getByText("Completely different heading"))
    expect(apiMocks.openTab).toHaveBeenCalledWith(1, 22, "claude_code", true)
  })

  it("shows the content truncation warning even when no content hits were found", async () => {
    workspace.activeFolderId = 1
    apiMocks.listAllConversations.mockResolvedValue([])
    apiMocks.searchConversationContents.mockResolvedValue({
      hits: [],
      truncated: true,
    })

    const user = userEvent.setup()
    renderDialog()
    await user.keyboard("older")

    expect(
      await screen.findByText(enMessages.Folder.search.contentTruncatedHint)
    ).toBeInTheDocument()
  })

  it("hides stale results immediately when the query changes during debounce and ignores late responses", async () => {
    workspace.activeFolderId = 1
    let resolveLateContent:
      | ((value: { hits: unknown[]; truncated: boolean }) => void)
      | undefined
    apiMocks.searchConversationContents.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLateContent = resolve
        })
    )
    apiMocks.listAllConversations.mockResolvedValueOnce([
      {
        id: 31,
        folder_id: 1,
        agent_type: "codex",
        status: "completed",
        title: "Auth session",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ])

    let resolveBilling: ((value: unknown[]) => void) | undefined
    apiMocks.listAllConversations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBilling = resolve
        })
    )

    const user = userEvent.setup()
    renderDialog()
    const input = screen.getByPlaceholderText(
      enMessages.Folder.search.placeholder
    )
    await user.keyboard("auth")
    expect(await screen.findByText("Auth session")).toBeInTheDocument()

    await user.clear(input)
    await user.type(input, "billing")

    // Old rows disappear immediately — before the 300ms debounce or new request finishes.
    expect(screen.queryByText("Auth session")).toBeNull()
    expect(
      screen.getByText(enMessages.Folder.search.searching)
    ).toBeInTheDocument()

    // A late content response from the previous query must not overwrite state.
    resolveLateContent?.({ hits: [], truncated: false })

    // Wait for the debounced billing call and resolve it.
    await vi.waitFor(() => {
      expect(resolveBilling).toBeDefined()
    })
    resolveBilling?.([
      {
        id: 32,
        folder_id: 1,
        agent_type: "claude_code",
        status: "completed",
        title: "Billing session",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ])
    expect(await screen.findByText("Billing session")).toBeInTheDocument()
    expect(screen.queryByText("Auth session")).toBeNull()
  })
})
