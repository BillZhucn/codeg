/**
 * A draft card's agent picker stays usable while the card connects, and
 * `connect()` tears the previous agent's connection down only once the new
 * pick gets past its preflight. Until then — and for good when the pick can't
 * connect at all (not installed) — the connection under the card's key still
 * belongs to the agent the user just left, often already `connected`.
 *
 * These pin what the card shows and does in that state: the composer must not
 * offer the old agent's session as the picked one's (its status, its mode and
 * config chips, its commands), a send must not reach it, and a mode change must
 * not file the old agent's mode list under the new agent's saved preference.
 * The heavy children (shell, transcript) are stubbed; the card's own
 * wiring is real.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ComposerAgentPicker } from "@/components/chat/settings-agent-rail"
import type { AcpAgentInfo, PromptDraft } from "@/lib/types"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const shell = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock("@/components/chat/conversation-shell", () => ({
  ConversationShell: (props: Record<string, unknown>) => {
    shell.props = props
    return (
      <>
        {props.composerBanner as React.ReactNode}
        {props.children as React.ReactNode}
      </>
    )
  },
}))

const messageList = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock("@/components/message/message-list-view", () => ({
  MessageListView: (props: Record<string, unknown>) => {
    messageList.props = props
    return null
  },
}))

const acpActions = vi.hoisted(() => ({
  registerLiveMessageSink: () => () => {},
  answerQuestion: vi.fn(),
  answerPlanApproval: vi.fn(),
  dismissSessionFailures: vi.fn(),
  clearAcpLoadError: vi.fn(),
}))
const cachedSelectors = vi.hoisted(
  () =>
    new Map<
      string,
      { modes: unknown; configOptions: unknown; availableCommands?: unknown }
    >()
)
vi.mock("@/contexts/acp-connections-context", () => {
  return {
    useAcpActions: () => acpActions,
    useConnectionStore: () => ({ getConnection: () => null }),
    getCachedSelectors: (agentType: string) =>
      cachedSelectors.get(agentType) ?? null,
  }
})

const feedback = vi.hoisted(() => ({
  enabled: true,
  extensionsEnabled: false,
  lastArgs: null as Record<string, unknown> | null,
  steer: vi.fn(),
  submit: vi.fn(),
  openDialog: vi.fn(),
  closeDialog: vi.fn(),
  resendNote: vi.fn(),
  dismissNote: vi.fn(),
  state: {
    notes: [] as Array<Record<string, unknown>>,
    featureEnabled: true,
    canSubmit: false,
    channel: "native" as "native" | "pull",
    steerAvailable: false,
    showList: false,
    notesExpired: false,
    submitting: false,
    dialogOpen: false,
  },
}))
vi.mock("@/hooks/use-feedback-enabled", () => ({
  useFeedbackEnabled: () => feedback.enabled,
}))
vi.mock("@/lib/extensions/experimental", () => ({
  useExtensionsEnabled: () => feedback.extensionsEnabled,
}))
vi.mock("@/hooks/use-session-feedback", () => ({
  useSessionFeedback: (args: Record<string, unknown>) => {
    feedback.lastArgs = args
    return {
      ...feedback.state,
      steer: feedback.steer,
      submit: feedback.submit,
      openDialog: feedback.openDialog,
      closeDialog: feedback.closeDialog,
      resendNote: feedback.resendNote,
      dismissNote: feedback.dismissNote,
    }
  },
}))
const feedbackDialog = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock("@/components/chat/feedback-dialog", () => ({
  FeedbackDialog: (props: Record<string, unknown>) => {
    feedbackDialog.props = props
    return null
  },
}))
vi.mock("@/components/chat/feedback-notes-display", () => ({
  FeedbackNotesDisplay: (props: Record<string, unknown>) => (
    <div data-testid="feedback-notes" data-expired={String(props.expired)} />
  ),
}))

const toast = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}))
vi.mock("sonner", () => ({ toast }))

const lifecycle = vi.hoisted(() => ({
  conn: {} as Record<string, unknown>,
  handleSend: vi.fn(),
  handleSetConfigOption: vi.fn(),
  handleRespondPermissionAsync: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/hooks/use-connection-lifecycle", () => ({
  useConnectionLifecycle: () => ({
    conn: lifecycle.conn,
    modeLoading: false,
    configOptionsLoading: false,
    selectorsLoading: false,
    autoConnectError: null,
    handleFocus: vi.fn(),
    handleSend: lifecycle.handleSend,
    handleSetConfigOption: lifecycle.handleSetConfigOption,
    handleCancel: vi.fn(),
    handleRespondPermission: vi.fn(),
    handleRespondPermissionAsync: lifecycle.handleRespondPermissionAsync,
  }),
}))

const detailState = vi.hoisted(() => ({
  detail: null as unknown,
  loading: false,
  error: null as string | null,
  acpLoadError: null as string | null,
}))
vi.mock("@/hooks/use-conversation-detail", () => ({
  useConversationDetail: () => detailState,
}))

const registry = vi.hoisted(() => ({ agents: [] as AcpAgentInfo[] }))
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({
    agents: registry.agents,
    fresh: true,
    refresh: vi.fn(),
  }),
}))

const api = vi.hoisted(() => ({
  acpStopAsyncTask: vi.fn(),
  createChatConversation: vi.fn(),
  createConversation: vi.fn(),
  createChatDir: vi.fn(),
  listConversationSummaries: vi.fn(async () => []),
  listAllConversations: vi.fn(async () => []),
  openSettingsWindow: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/lib/api", () => api)

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }))

const utilsMock = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn().mockResolvedValue(true),
}))
vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    copyTextToClipboard: utilsMock.copyTextToClipboard,
  }
})

const prefs = vi.hoisted(() => ({
  getSavedModeId: vi.fn((): string | null => null),
  saveModePreference: vi.fn(),
  saveLastSelectedAgent: vi.fn(),
  getSavedPrefsForConnect: vi.fn(() => ({
    modeId: null as string | null,
    configValues: null as Record<string, string> | null,
  })),
  applyConfigValuesToOptions: vi.fn(
    (
      options: Array<{
        id: string
        kind: {
          type: string
          current_value: string | boolean
          options?: Array<{ value: string }>
          groups?: Array<{ options: Array<{ value: string }> }>
        }
      }>,
      values: Record<string, string> | null | undefined
    ) => {
      if (!values) return options
      return options.map((o) => {
        const next = values[o.id]
        if (next == null) return o
        return {
          ...o,
          kind: {
            ...o.kind,
            current_value: o.kind.type === "boolean" ? next === "true" : next,
          },
        }
      })
    }
  ),
  getSelectorPrefsVersion: vi.fn(() => 0),
  subscribeSelectorPrefs: vi.fn(() => () => {}),
}))
vi.mock("@/lib/selector-prefs-storage", () => prefs)

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import { notify } from "@/lib/notify"
import type { HeldPrompt } from "@/lib/extensions/acp-compat"
import type { PromptHandle } from "@/lib/types"
import {
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const CLAUDE_MODES = {
  current_mode_id: "default",
  available_modes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
}
const CLAUDE_CONFIG = [
  {
    id: "model",
    name: "Model",
    type: "select",
    current_value: "sonnet",
    options: [{ value: "sonnet", name: "Sonnet" }],
  },
]
const CODEX_MODES = {
  current_mode_id: "auto",
  available_modes: [{ id: "auto", name: "Auto" }],
}
const CODEX_CONFIG = [
  {
    id: "model",
    name: "Model",
    type: "select",
    current_value: "gpt-5.5",
    options: [
      { value: "gpt-5.5", name: "GPT-5.5" },
      { value: "gpt-5.4", name: "GPT-5.4" },
    ],
  },
]

function agent(
  agentType: string,
  installedVersion: string | null
): AcpAgentInfo {
  return {
    agent_type: agentType,
    enabled: true,
    available: true,
    installed_version: installedVersion,
    is_acp_adapter: false,
  } as unknown as AcpAgentInfo
}

function connection(agentType: string, status: string) {
  return {
    connectionId: `${agentType}-conn`,
    agentType,
    status,
    sessionId: `${agentType}-session`,
    modes: agentType === "claude_code" ? CLAUDE_MODES : null,
    configOptions: agentType === "claude_code" ? CLAUDE_CONFIG : null,
    availableCommands:
      agentType === "claude_code" ? [{ name: "review", description: "" }] : [],
    loadError: null as string | null,
    loadErrorCommand: null as string | null,
    steeredMessageIds: [],
    composerModeId: null,
    selectorsLocked: false,
    beginFirstSend: () => 1,
    releaseFirstSend: () => {},
    setComposerMode: () => Promise.resolve(true),
  }
}

/** What the card hands its composer to switch agents with. */
function agentPicker() {
  return shell.props?.agentPicker as ComposerAgentPicker | undefined
}

function renderDraftCard(onAgentTypeChange = vi.fn()) {
  return render(
    <CanvasConversationSurface
      contextKey="canvas-draft-1"
      conversationId={null}
      agentType="codex"
      onAgentTypeChange={onAgentTypeChange}
      draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
      isActive
    />
  )
}

const draft: PromptDraft = {
  blocks: [{ type: "text", text: "hello" }],
  displayText: "hello",
}

describe("a draft card whose connection still belongs to the previous agent", () => {
  beforeEach(() => {
    shell.props = null
    cachedSelectors.clear()
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", "2.0.0")]
    lifecycle.handleSend.mockReset()
    api.createConversation.mockReset()
    api.createChatConversation.mockReset()
    prefs.saveModePreference.mockReset()
    prefs.saveLastSelectedAgent.mockReset()
    prefs.getSavedPrefsForConnect.mockReturnValue({
      modeId: null,
      configValues: null,
    })
  })
  afterEach(() => cleanup())

  it("keeps the picker usable while the draft is still connecting", () => {
    lifecycle.conn = connection("codex", "connecting")
    renderDraftCard()
    expect(agentPicker()?.locked).toBe(false)
  })

  it("only shows the agent of a card that already has a conversation", () => {
    lifecycle.conn = connection("codex", "connected")
    render(
      <CanvasConversationSurface
        contextKey="canvas-1"
        conversationId={12}
        agentType="codex"
        onAgentTypeChange={vi.fn()}
        isActive
      />
    )
    expect(agentPicker()?.locked).toBe(true)
  })

  it("says in the agent settings that the picked agent is not installed", () => {
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", null)]
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()
    expect(agentPicker()?.error).toBe("agentNotInstalled")
  })

  it("tells the picker when no agent is enabled at all", () => {
    registry.agents = [{ ...agent("codex", "2.0.0"), enabled: false }]
    lifecycle.conn = connection("codex", "disconnected")
    renderDraftCard()
    expect(agentPicker()?.noneEnabled).toBe(true)
    expect(agentPicker()?.error).toBe("noEnabledAgents")
  })

  it("moves a draft off an agent this device does not offer", () => {
    registry.agents = [agent("claude_code", "1.0.0")]
    lifecycle.conn = connection("codex", "disconnected")
    const onAgentTypeChange = vi.fn()
    renderDraftCard(onAgentTypeChange)
    expect(onAgentTypeChange).toHaveBeenCalledWith("claude_code")
  })

  it("shows the picked agent's own session once it is the one connected", () => {
    lifecycle.conn = { ...connection("codex", "connected"), modes: CODEX_MODES }
    renderDraftCard()
    expect(shell.props?.status).toBe("connected")
    expect(shell.props?.modes).toEqual(CODEX_MODES.available_modes)
  })

  it("presents the switch as still connecting, with the picked agent's chips", () => {
    // Codex is installed, so its connect is on its way and will replace this.
    cachedSelectors.set("codex", {
      modes: CODEX_MODES,
      configOptions: CODEX_CONFIG,
    })
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    expect(shell.props?.status).toBe("connecting")
    expect(shell.props?.modes).toEqual(CODEX_MODES.available_modes)
    // Codex's own list, not Claude's. An edit to it is kept off Claude's
    // connection by the lifecycle hook (use-connection-lifecycle.agent-switch).
    expect(shell.props?.configOptions).toEqual(CODEX_CONFIG)
    // A draft's pick goes through and becomes the new-conversation default.
    const onConfig = shell.props?.onConfigOptionChange as
      | ((configId: string, valueId: string) => void)
      | undefined
    onConfig?.("model", "gpt-5")
    expect(lifecycle.handleSetConfigOption).toHaveBeenCalledWith(
      "model",
      "gpt-5",
      { saveAsDefault: true }
    )
    expect(shell.props?.selectedModeId).toBe("auto")
    expect(shell.props?.availableCommands).toEqual([])
  })

  it("reads as disconnected when the picked agent is not installed", () => {
    // The preflight refused Codex before tearing Claude's connection down, so
    // that connection stays here, live, for as long as Codex is selected.
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", null)]
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()
    expect(shell.props?.status).toBe("disconnected")
  })

  it("does not send to the previous agent or file a conversation for it", async () => {
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", null)]
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })

    expect(api.createConversation).not.toHaveBeenCalled()
    expect(api.createChatConversation).not.toHaveBeenCalled()
    expect(lifecycle.handleSend).not.toHaveBeenCalled()
  })

  it("does not save the previous agent's modes as the picked agent's preference", () => {
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    const onModeChange = shell.props?.onModeChange as (id: string) => void
    act(() => onModeChange("plan"))

    expect(prefs.saveModePreference).not.toHaveBeenCalled()
  })

  it("updates a draft card's mode locally without persisting it as the default", () => {
    lifecycle.conn = {
      ...connection("codex", "connected"),
      modes: {
        current_mode_id: "auto",
        available_modes: [
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      },
    }
    renderDraftCard()

    expect(shell.props?.selectedModeId).toBe("auto")
    const onModeChange = shell.props?.onModeChange as (id: string) => void
    act(() => onModeChange("plan"))

    expect(shell.props?.selectedModeId).toBe("plan")
    expect(prefs.saveModePreference).not.toHaveBeenCalled()
  })

  it("still sends once the connection is the picked agent's", async () => {
    api.createConversation.mockResolvedValue(42)
    api.listConversationSummaries.mockClear()
    api.listAllConversations.mockClear()
    lifecycle.conn = connection("codex", "connected")
    renderDraftCard()

    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })

    expect(api.createConversation).toHaveBeenCalledWith(7, "codex", "hello")
    expect(api.listConversationSummaries).toHaveBeenCalledExactlyOnceWith(
      [42],
      { fallbackToDetail: false }
    )
    expect(api.listAllConversations).not.toHaveBeenCalled()
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
  })

  it("saves config picks as default on persisted cards too", () => {
    lifecycle.conn = connection("codex", "connected")
    lifecycle.handleSetConfigOption.mockClear()
    render(
      <CanvasConversationSurface
        contextKey="canvas-1"
        conversationId={12}
        agentType="codex"
        onAgentTypeChange={vi.fn()}
        isActive
      />
    )

    const onConfig = shell.props?.onConfigOptionChange as
      | ((configId: string, valueId: string) => void)
      | undefined
    onConfig?.("model", "gpt-5.4")
    expect(lifecycle.handleSetConfigOption).toHaveBeenCalledWith(
      "model",
      "gpt-5.4",
      { saveAsDefault: true }
    )
  })

  it("remembers manual agent picks but not automatic fallbacks", () => {
    registry.agents = [agent("claude_code", "1.0.0")]
    lifecycle.conn = connection("codex", "disconnected")
    const onAgentTypeChange = vi.fn()
    renderDraftCard(onAgentTypeChange)
    expect(onAgentTypeChange).toHaveBeenCalledWith("claude_code")
    expect(prefs.saveLastSelectedAgent).not.toHaveBeenCalled()

    act(() => agentPicker()?.onSelect("claude_code"))
    expect(prefs.saveLastSelectedAgent).toHaveBeenCalledWith("claude_code")
  })

  it("overlays saved preferences onto cached draft config previews", () => {
    const codexOptions = [
      {
        id: "model",
        name: "Model",
        description: null,
        category: "model",
        kind: {
          type: "select" as const,
          current_value: "gpt-5.5",
          options: [
            { value: "gpt-5.5", name: "GPT-5.5", description: null },
            { value: "gpt-5.4", name: "GPT-5.4", description: null },
          ],
          groups: [],
        },
      },
    ]
    cachedSelectors.set("codex", {
      modes: CODEX_MODES,
      configOptions: codexOptions,
    })
    prefs.getSavedPrefsForConnect.mockReturnValue({
      modeId: null,
      configValues: { model: "gpt-5.4" },
    })
    lifecycle.conn = {
      ...connection("codex", "connecting"),
      hasLiveConfigOptions: false,
      configOptions: codexOptions,
    }
    renderDraftCard()

    const rendered = shell.props?.configOptions as typeof codexOptions
    expect(rendered[0].kind.current_value).toBe("gpt-5.4")
  })
})

// A card has no message queue. Its composer holds a message written while the
// card can SEE the agent answering, but a send can still meet a turn the card
// hadn't heard of yet — one started from another surface, or its `prompting`
// still on the way — and the backend turns it away. That bounce used to roll
// the message back and stop there: no notice, and the composer had already
// cleared itself for it, so the message was simply gone (#991).
describe("a send the running turn turns away", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.conn = connection("codex", "connected")
    lifecycle.handleSend.mockReset()
    api.createConversation.mockReset()
    vi.mocked(notify).mockReset()
    resetConversationRuntimeStore()
  })
  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  type SendOpts = {
    promptHandle?: PromptHandle | null
    onRerouted?: (held: HeldPrompt) => void
    onTurnInProgress?: () => void
    onSendFailed?: (error: unknown) => void
  }

  /** The backend's verdict on the send, as the lifecycle hook reports it. */
  function sendEndsIn(outcome: "turn-in-progress" | "error") {
    lifecycle.handleSend.mockImplementation(
      (_draft: PromptDraft, _modeId: unknown, opts: SendOpts) => {
        if (outcome === "turn-in-progress") opts.onTurnInProgress?.()
        else opts.onSendFailed?.(new Error("payload too large"))
      }
    )
  }

  function renderPinnedCard() {
    return render(
      <CanvasConversationSurface
        contextKey="canvas-node-1"
        conversationId={5}
        agentType="codex"
        isActive
      />
    )
  }

  async function send(message: PromptDraft) {
    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(message)
    })
  }

  it("queues a bounced message FIFO instead of discarding it", async () => {
    sendEndsIn("turn-in-progress")
    renderPinnedCard()
    const message: PromptDraft = {
      blocks: [{ type: "text", text: "12" }],
      displayText: "12",
    }

    await send(message)

    // Out of the transcript, since it was never delivered, without leaving the
    // session pinned to a persist that will never come...
    expect(getTimelineTurns(5)).toHaveLength(0)
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(5)?.syncState
    ).toBe("idle")
    // ...and parked in the surface's message queue instead of bouncing back.
    const queue = shell.props?.queue as QueuedMessage[]
    expect(queue).toHaveLength(1)
    expect(queue[0]?.draft).toEqual(message)
    expect(shell.props?.injectContent).toBeNull()
    expect(notify).not.toHaveBeenCalled()
  })

  it("preserves FIFO order when a second message is sent while queued", async () => {
    sendEndsIn("turn-in-progress")
    renderPinnedCard()
    const first: PromptDraft = {
      blocks: [{ type: "text", text: "first" }],
      displayText: "first",
    }
    const second: PromptDraft = {
      blocks: [{ type: "text", text: "second" }],
      displayText: "second",
    }

    await send(first)
    await send(second)

    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    const queue = shell.props?.queue as QueuedMessage[]
    expect(queue.map((item) => item.draft.displayText)).toEqual([
      "first",
      "second",
    ])
  })

  it("queues a draft card's first message when turned away by a running turn", async () => {
    sendEndsIn("turn-in-progress")
    api.createConversation.mockResolvedValue(42)
    renderDraftCard()

    await send(draft)

    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    const queue = shell.props?.queue as QueuedMessage[]
    expect(queue).toHaveLength(1)
    expect(queue[0]?.draft).toEqual(draft)
  })

  // Any other failure (a dropped link, a timeout, a 413) already raised its
  // error toast. Nothing was delivered and the composer cleared itself when
  // the message left, so it goes back whole — a flaky remote link must never
  // cost the user what they wrote — with no second notice on top.
  it("hands any other failed send back, leaving the notice to its error", async () => {
    sendEndsIn("error")
    renderPinnedCard()

    await send(draft)

    expect(getTimelineTurns(5)).toHaveLength(0)
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(5)?.syncState
    ).toBe("idle")
    expect(shell.props?.injectContent).toEqual({ handBack: draft.blocks })
    expect(notify).not.toHaveBeenCalled()
  })
})

describe("CanvasConversationSurface live-feedback steering and message queue", () => {
  beforeEach(() => {
    shell.props = null
    feedbackDialog.props = null
    feedback.enabled = true
    feedback.extensionsEnabled = false
    feedback.lastArgs = null
    feedback.steer.mockReset()
    feedback.submit.mockReset()
    feedback.openDialog.mockReset()
    feedback.closeDialog.mockReset()
    feedback.state = {
      notes: [],
      featureEnabled: true,
      canSubmit: true,
      channel: "native",
      steerAvailable: true,
      showList: false,
      notesExpired: false,
      submitting: false,
      dialogOpen: false,
    }
    lifecycle.handleSend.mockReset()
    lifecycle.handleRespondPermissionAsync
      .mockReset()
      .mockResolvedValue(undefined)
    toast.info.mockReset()
    toast.error.mockReset()
    vi.mocked(notify).mockReset()
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", "2.0.0")]
    lifecycle.conn = {
      ...connection("codex", "prompting"),
      connectedWorkingDir: "/tmp/proj",
    }
    resetConversationRuntimeStore()
  })
  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  function renderSurface(
    status = "prompting",
    agentType: "codex" | "claude_code" = "codex"
  ) {
    lifecycle.conn = {
      ...connection(agentType, status),
      connectedWorkingDir: "/tmp/proj",
    }
    return render(
      <CanvasConversationSurface
        contextKey="ask-surface-1"
        conversationId={5}
        agentType={agentType}
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )
  }

  it("wires steering, feedback dialog, and queue steer while prompting", () => {
    feedback.state.showList = true
    feedback.state.notes = [{ id: "n1", text: "note", status: "pending" }]
    renderSurface("prompting")

    expect(feedback.lastArgs).toMatchObject({
      connectionId: "codex-conn",
      connStatus: "prompting",
      enabled: true,
    })
    expect(typeof shell.props?.onSteer).toBe("function")
    expect(typeof shell.props?.onQueueSteer).toBe("function")
    expect(shell.props?.steerChannel).toBe("native")
    expect(shell.props?.onAddFeedback).toBe(feedback.openDialog)
    expect(shell.props?.feedbackAddDisabled).toBe(false)
    expect(shell.props?.feedbackList).not.toBeNull()
    expect(feedbackDialog.props).toMatchObject({
      open: false,
      channel: "native",
      onSubmit: feedback.submit,
    })
  })

  it("omits steering when feedback is disabled, unavailable, or connection belongs to another agent", () => {
    feedback.state.featureEnabled = false
    feedback.state.steerAvailable = false
    const view = renderSurface("prompting")
    expect(shell.props?.onSteer).toBeUndefined()
    expect(shell.props?.onQueueSteer).toBeUndefined()
    expect(shell.props?.onAddFeedback).toBeUndefined()
    view.unmount()

    feedback.state.featureEnabled = true
    feedback.state.steerAvailable = true
    lifecycle.conn = {
      ...connection("claude_code", "connected"),
      connectedWorkingDir: "/tmp/proj",
    }
    render(
      <CanvasConversationSurface
        contextKey="ask-surface-switch"
        conversationId={null}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )
    expect(feedback.lastArgs?.connectionId).toBeNull()
    expect(shell.props?.onQueueSteer).toBeUndefined()
  })

  it("supports enqueue, edit, reorder, delete, and auto-flush with promptHandle on reroute", async () => {
    vi.useFakeTimers()
    const reroutedHandle = { id: "h-1" } as unknown as PromptHandle
    lifecycle.handleSend.mockImplementationOnce(
      (
        _draft: PromptDraft,
        _modeId: unknown,
        opts: { onRerouted?: (held: HeldPrompt) => void }
      ) => {
        opts.onRerouted?.({
          handle: reroutedHandle,
          display: {
            text: "approved text",
            blocks: [{ type: "text", text: "approved text" }],
          },
        })
      }
    )

    const { rerender } = renderSurface("prompting")
    const onEnqueue = shell.props?.onEnqueue as (
      d: PromptDraft,
      modeId: string | null
    ) => void

    act(() => {
      onEnqueue(
        { blocks: [{ type: "text", text: "first" }], displayText: "first" },
        null
      )
      onEnqueue(
        { blocks: [{ type: "text", text: "second" }], displayText: "second" },
        null
      )
    })

    let queue = shell.props?.queue as QueuedMessage[]
    expect(queue.map((item) => item.draft.displayText)).toEqual([
      "first",
      "second",
    ])

    act(() => {
      ;(shell.props?.onQueueEdit as (id: string) => void)(queue[0].id)
    })
    expect(shell.props?.editingDraftText).toBe("first")
    act(() => {
      ;(shell.props?.onSaveQueueEdit as (d: PromptDraft) => void)({
        blocks: [{ type: "text", text: "first-edited" }],
        displayText: "first-edited",
      })
    })
    queue = shell.props?.queue as QueuedMessage[]
    expect(queue[0]?.draft.displayText).toBe("first-edited")

    act(() => {
      ;(shell.props?.onQueueReorder as (items: QueuedMessage[]) => void)([
        queue[1],
        queue[0],
      ])
    })
    queue = shell.props?.queue as QueuedMessage[]
    expect(queue.map((item) => item.draft.displayText)).toEqual([
      "second",
      "first-edited",
    ])

    act(() => {
      ;(shell.props?.onQueueDelete as (id: string) => void)(queue[1].id)
    })
    queue = shell.props?.queue as QueuedMessage[]
    expect(queue.map((item) => item.draft.displayText)).toEqual(["second"])

    // Transition to connected so auto-flush sends "second" and receives onRerouted.
    lifecycle.conn = {
      ...connection("codex", "connected"),
      connectedWorkingDir: "/tmp/proj",
    }
    rerender(
      <CanvasConversationSurface
        contextKey="ask-surface-1"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )
    await act(async () => {
      vi.advanceTimersByTime(50)
    })
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    queue = shell.props?.queue as QueuedMessage[]
    expect(queue).toHaveLength(1)
    expect(queue[0]?.promptHandle).toBe(reroutedHandle)
    expect(queue[0]?.draft.displayText).toBe("approved text")

    // Advance past bounce backoff: flushes again carrying the held promptHandle.
    await act(async () => {
      vi.advanceTimersByTime(1050)
    })
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(2)
    expect(lifecycle.handleSend.mock.calls[1]?.[2]?.promptHandle).toBe(
      reroutedHandle
    )
  })

  it("steers permission rejection notes natively while prompting and queues otherwise", async () => {
    vi.useFakeTimers()
    feedback.steer.mockResolvedValue({ id: "n1", text: "nope", status: "sent" })
    const { rerender } = renderSurface("prompting")
    const reject = shell.props?.onRejectPermissionWithNote as (
      requestId: string,
      optionId: string,
      message: string
    ) => Promise<void>

    await act(async () => {
      await reject("req-1", "deny", "  use a different path  ")
    })
    expect(lifecycle.handleRespondPermissionAsync).toHaveBeenCalledWith(
      "req-1",
      "deny"
    )
    expect(feedback.steer).toHaveBeenCalledWith("use a different path")
    expect(shell.props?.queue).toHaveLength(0)

    lifecycle.conn = {
      ...connection("codex", "connected"),
      connectedWorkingDir: "/tmp/proj",
    }
    rerender(
      <CanvasConversationSurface
        contextKey="ask-surface-1"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )
    await act(async () => {
      await reject("req-2", "deny", "follow up later")
    })
    const queue = shell.props?.queue as QueuedMessage[]
    expect(queue).toHaveLength(1)
    expect(queue[0]?.draft.displayText).toBe("follow up later")
    expect(toast.info).toHaveBeenCalledWith("steerQueuedInstead")
  })

  it("hands rejection note back to composer instead of queuing when disconnected or connection is gone", async () => {
    vi.useFakeTimers()
    const { unmount } = renderSurface("disconnected")
    const reject = shell.props?.onRejectPermissionWithNote as (
      requestId: string,
      optionId: string,
      message: string
    ) => Promise<void>

    await act(async () => {
      await reject("req-disc", "deny", "do not run this")
    })
    expect(shell.props?.queue).toHaveLength(0)
    expect(feedback.steer).not.toHaveBeenCalled()
    expect(shell.props?.injectContent).toMatchObject({
      handBack: [{ type: "text", text: "do not run this" }],
    })
    unmount()

    lifecycle.handleRespondPermissionAsync.mockResolvedValueOnce(false)
    renderSurface("prompting")
    const rejectLive = shell.props?.onRejectPermissionWithNote as (
      requestId: string,
      optionId: string,
      message: string
    ) => Promise<void>
    await act(async () => {
      await rejectLive("req-gone", "deny", "preserve draft")
    })
    expect(shell.props?.queue).toHaveLength(0)
    expect(feedback.steer).not.toHaveBeenCalled()
    expect(shell.props?.injectContent).toMatchObject({
      handBack: [{ type: "text", text: "preserve draft" }],
    })
  })

  it("retains queued messages across remounts when retainQueueOnUnmount returns true and drops them when false", () => {
    const view1 = render(
      <CanvasConversationSurface
        contextKey="file-ask-retain-1"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        retainQueueOnUnmount={() => true}
        isActive
      />
    )
    const onEnqueue = shell.props?.onEnqueue as (
      d: PromptDraft,
      modeId: string | null
    ) => void
    act(() => {
      onEnqueue(
        { blocks: [{ type: "text", text: "keep me" }], displayText: "keep me" },
        null
      )
    })
    view1.unmount()

    const view2 = render(
      <CanvasConversationSurface
        contextKey="file-ask-retain-1"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        retainQueueOnUnmount={() => false}
        isActive
      />
    )
    expect(
      (shell.props?.queue as QueuedMessage[]).map((m) => m.draft.displayText)
    ).toEqual(["keep me"])
    view2.unmount()

    render(
      <CanvasConversationSurface
        contextKey="file-ask-retain-1"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )
    expect(shell.props?.queue as QueuedMessage[]).toHaveLength(0)
  })

  it("adopts a late-arriving conversationId without re-creating the conversation", async () => {
    api.createConversation.mockReset()
    const { rerender } = render(
      <CanvasConversationSurface
        contextKey="file-ask-new-late"
        conversationId={null}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )

    rerender(
      <CanvasConversationSurface
        contextKey="file-ask-new-late"
        conversationId={88}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )

    await act(async () => {
      ;(shell.props?.onSend as (d: PromptDraft) => void)(draft)
    })

    expect(api.createConversation).not.toHaveBeenCalled()
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(lifecycle.handleSend.mock.calls[0]?.[2]?.conversationId).toBe(88)
  })
})

describe("session load error banner and reload", () => {
  beforeEach(() => {
    shell.props = null
    messageList.props = null
    cachedSelectors.clear()
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", "2.0.0")]
    detailState.detail = null
    detailState.loading = false
    detailState.error = null
    detailState.acpLoadError = null
    acpActions.clearAcpLoadError.mockReset()
    utilsMock.copyTextToClipboard.mockReset()
    utilsMock.copyTextToClipboard.mockResolvedValue(true)
    resetConversationRuntimeStore()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
  })

  it("hides the composer and shows the loadError banner with Reload on a persisted surface", () => {
    const busyMsg = "This session is open elsewhere."
    const refetchSpy = vi
      .spyOn(useConversationRuntimeStore.getState().actions, "refetchDetail")
      .mockResolvedValue(undefined)
    lifecycle.conn = {
      ...connection("codex", "disconnected"),
      loadError: busyMsg,
    }
    render(
      <CanvasConversationSurface
        contextKey="canvas-conv-5"
        conversationId={5}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )

    expect(shell.props?.hideInput).toBe(true)
    expect(messageList.props?.acpLoadError).toBe(busyMsg)
    expect(screen.getByRole("alert")).toHaveTextContent(busyMsg)

    fireEvent.click(screen.getByRole("button", { name: "errorActionReload" }))
    expect(acpActions.clearAcpLoadError).toHaveBeenCalledWith("canvas-conv-5")
    expect(refetchSpy).toHaveBeenCalledWith(5)
  })

  it("shows and copies the recovery command when loadErrorCommand is set", async () => {
    const cmd = "codex unarchive 01a28e8e-014a-7493-a72b-2192038c4735"
    lifecycle.conn = {
      ...connection("codex", "disconnected"),
      loadError: "Archived session",
      loadErrorCommand: cmd,
    }
    render(
      <CanvasConversationSurface
        contextKey="canvas-conv-6"
        conversationId={6}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "errorActionCopyCommand" })
      )
    })
    expect(utilsMock.copyTextToClipboard).toHaveBeenCalledWith(cmd)
    expect(
      screen.getByRole("button", { name: "errorActionCommandCopied" })
    ).toBeInTheDocument()
  })

  it("ignores the previous agent's loadError on a draft card mid-switch", () => {
    lifecycle.conn = {
      ...connection("claude_code", "disconnected"),
      loadError: "Old agent failed to load",
    }
    renderDraftCard()

    expect(shell.props?.hideInput).toBe(false)
    expect(shell.props?.composerBanner).toBeNull()
    expect(messageList.props?.acpLoadError).toBeNull()
  })

  it("ignores a stale runtime-store acpLoadError while the surface is connected", () => {
    detailState.acpLoadError = "Stale session load error"
    lifecycle.conn = connection("codex", "connected")
    render(
      <CanvasConversationSurface
        contextKey="canvas-conv-7"
        conversationId={7}
        agentType="codex"
        draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
        isActive
      />
    )

    expect(shell.props?.hideInput).toBe(false)
    expect(shell.props?.composerBanner).toBeNull()
    expect(messageList.props?.acpLoadError).toBeNull()
  })
})
