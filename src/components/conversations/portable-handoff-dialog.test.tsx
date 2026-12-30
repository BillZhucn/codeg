import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type {
  CreateConversationHandoffInput,
  CreateConversationHandoffResult,
  PortableHandoffPreview,
} from "@/lib/portable-handoff-api"

const mockPreview = vi.hoisted(() =>
  vi.fn<(id: number) => Promise<PortableHandoffPreview>>()
)
const mockCreate = vi.hoisted(() =>
  vi.fn<
    (
      input: CreateConversationHandoffInput
    ) => Promise<CreateConversationHandoffResult>
  >()
)
const mockSeedQueue = vi.hoisted(() => vi.fn())
const mockOpenTab = vi.hoisted(() => vi.fn())
const mockRefreshConversations = vi.hoisted(() => vi.fn())
const mockUpsertFolder = vi.hoisted(() => vi.fn())

vi.mock("@/lib/portable-handoff-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/portable-handoff-api")>()),
  previewConversationHandoff: (id: number) => mockPreview(id),
  createConversationHandoff: (input: CreateConversationHandoffInput) =>
    mockCreate(input),
}))

vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({
    agents: [
      {
        agent_type: "claude_code",
        name: "Claude Code",
        enabled: true,
        available: true,
      },
      {
        agent_type: "codex",
        name: "Codex CLI",
        enabled: true,
        available: true,
      },
    ],
  }),
}))

const mockAgentOptions = vi.hoisted(() =>
  vi.fn(() => ({
    current: true,
    snapshot: { config_options: [], modes: [] },
    error: null,
    reload: vi.fn(),
  }))
)
vi.mock("@/components/automations/use-agent-options", () => ({
  useAgentOptions: mockAgentOptions,
}))

vi.mock("@/components/automations/agent-config-section", () => ({
  AgentConfigSection: () => null,
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openTab: mockOpenTab,
  }),
}))

vi.mock("@/hooks/use-message-queue", () => ({
  seedRetainedMessageQueue: mockSeedQueue,
}))

vi.mock("@/lib/selector-prefs-storage", () => ({
  getSavedModeId: () => null,
  getSavedPrefsForConnect: () => ({ configValues: {} }),
  setConnectSelection: vi.fn(),
}))

vi.mock("@/stores/app-workspace-store", () => {
  const state = {
    conversations: [] as Array<{ id: number; status: string }>,
    folders: [] as unknown[],
    refreshConversations: mockRefreshConversations,
    upsertFolder: mockUpsertFolder,
  }
  const hook = (selector: (s: typeof state) => unknown) => selector(state)
  hook.getState = () => state
  hook.subscribe = () => () => {}
  return { useAppWorkspaceStore: hook }
})

import { PortableHandoffDialog } from "./portable-handoff-dialog"

function makePreview(
  overrides: Partial<PortableHandoffPreview> = {}
): PortableHandoffPreview {
  return {
    sourceConversationId: 42,
    sourceAgentType: "claude_code",
    sourceTitle: "Refactor auth",
    folderId: 7,
    isChat: false,
    totalTurns: 2,
    includedTurns: 2,
    truncated: false,
    touchedFiles: ["src/auth.ts"],
    contextMarkdown: "## Original Request\nPreview A content",
    charCount: 38,
    estimatedTokens: 10,
    sourceBusy: false,
    ...overrides,
  }
}

describe("PortableHandoffDialog", () => {
  const labels = enMessages.Folder.portableHandoff

  beforeEach(() => {
    mockPreview.mockReset()
    mockCreate.mockReset()
    mockSeedQueue.mockReset()
    mockOpenTab.mockReset()
    mockRefreshConversations.mockReset()
    mockUpsertFolder.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("refreshes preview and unlocks submit automatically when source turn finishes", async () => {
    mockPreview
      .mockResolvedValueOnce(
        makePreview({
          sourceBusy: true,
          totalTurns: 2,
          includedTurns: 2,
          contextMarkdown: "## Original Request\nStill running",
        })
      )
      .mockResolvedValueOnce(
        makePreview({
          sourceBusy: false,
          totalTurns: 4,
          includedTurns: 4,
          contextMarkdown: "## Original Request\nCompleted turn context",
        })
      )

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PortableHandoffDialog
          open
          onOpenChange={() => {}}
          sourceConversationId={42}
          sourceAgentType="claude_code"
          sourceTitle="Refactor auth"
          sourceBusy={true}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(1))
    const submitBtn = screen.getByRole("button", { name: labels.startHandoff })
    expect(submitBtn).toBeDisabled()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PortableHandoffDialog
          open
          onOpenChange={() => {}}
          sourceConversationId={42}
          sourceAgentType="claude_code"
          sourceTitle="Refactor auth"
          sourceBusy={false}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(submitBtn).not.toBeDisabled())
  })

  it("passes the exact previewed contextMarkdown to createConversationHandoff", async () => {
    const previewA = makePreview({
      contextMarkdown: "## Original Request\nExact previewed context A",
    })
    mockPreview.mockResolvedValue(previewA)
    mockCreate.mockImplementation(async (input) => ({
      conversationId: 99,
      folderId: 7,
      agentType: input.targetAgentType,
      title: "Refactor auth",
      promptEnvelope: `[Handoff from codeg://session/42 (claude_code)]\n<codeg-portable-handoff source_session="42" source_agent="claude_code">\n${input.contextMarkdown ?? ""}\n</codeg-portable-handoff>\n\n${input.continuationPrompt ?? ""}`,
    }))

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PortableHandoffDialog
          open
          onOpenChange={() => {}}
          sourceConversationId={42}
          sourceAgentType="claude_code"
          sourceTitle="Refactor auth"
          sourceBusy={false}
        />
      </NextIntlClientProvider>
    )

    const submitBtn = screen.getByRole("button", { name: labels.startHandoff })
    await waitFor(() => expect(submitBtn).not.toBeDisabled())

    const user = userEvent.setup()
    await user.click(submitBtn)

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceConversationId: 42,
        targetAgentType: "codex",
        contextMarkdown: "## Original Request\nExact previewed context A",
      })
    )
    expect(mockAgentOptions).toHaveBeenCalledWith(
      "codex",
      null,
      true,
      {},
      [],
      null,
      true
    )
    expect(mockOpenTab).toHaveBeenCalledWith(
      7,
      99,
      "codex",
      true,
      "Refactor auth"
    )
    expect(mockSeedQueue).toHaveBeenCalledTimes(1)
    // Use the production id helper. The agent or folder may change while
    // the linked conversation owns the same queue and open tab.
    expect(mockSeedQueue).toHaveBeenCalledWith(
      "conv-99",
      "conv:99",
      expect.objectContaining({
        draft: expect.objectContaining({
          displayText: expect.stringContaining("Exact previewed context A"),
        }),
      })
    )
  })
})
