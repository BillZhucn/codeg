import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import { useSyncExternalStore, type ReactNode, type Ref } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ConnectionState,
  ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import { shouldDisconnectOnUnmount } from "@/hooks/use-connection-lifecycle"
import { useMessageQueue } from "@/hooks/use-message-queue"
import {
  adoptLeftPrompts,
  resetUnsentPrompts,
  selectUnsent,
  useUnsentPromptsStore,
} from "@/stores/unsent-prompts-store"
import {
  buildConversationDraftStorageKey,
  setLiveComposerContent,
} from "@/lib/message-input-draft"
import { singleGroupLayout, splitGroup } from "@/lib/tab-group-layout"
import type {
  AgentType,
  DbConversationDetail,
  EventEnvelope,
  PromptDraft,
} from "@/lib/types"
import {
  transcriptFromSnapshot,
  selectTimelineView,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import type { TabItemInternal } from "@/stores/tab-store"

const testState = vi.hoisted(() => ({
  connections: new Map<string, ConnectionState>(),
  disconnect: vi.fn<(contextKey?: string) => Promise<void>>(async () => {}),
  disconnectIfIdle: vi.fn<(contextKey?: string) => Promise<void>>(
    async () => {}
  ),
  connect: vi.fn(async () => {}),
  send: vi.fn(async () => true),
  create: vi.fn<() => Promise<number>>(),
  createChat: vi.fn<
    () => Promise<{
      conversationId: number
      folderId: number
      folder: { id: number; name: string; path: string; kind: string }
    }>
  >(),
  releaseFirstSend: vi.fn(),
  refusedForSource: vi.fn(() => false),
  post: null as ((draft: PromptDraft) => unknown) | null,
  inject: null as unknown,
  picked: null as AgentType | null,
  firstSend: undefined as unknown,
  useConnectionLifecycleDisconnectCalls: [] as string[],
  scrollRef: { current: null as HTMLDivElement | null },
  stopScroll: vi.fn(),
  scrollToBottom: vi.fn(),
  stickState: {
    isAtBottom: true,
    escapedFromLock: false,
    resizeDifference: 0,
  },
  tabViewMounts: new Set<string>(),
  tabViewLazyProps: new Map<string, boolean>(),
  acpEventHandlers: new Set<(envelope: EventEnvelope) => void>(),
  heldTabIds: new Set<string>(),
  heldTabListeners: new Set<() => void>(),
  isMobile: false,
  attention: new Map<number, "permission" | "question" | "plan">(),
  attentionListeners: new Set<() => void>(),
  detailOverrides: new Map<number, DbConversationDetail>(),
  detailOverrideVersion: 0,
  detailOverrideListeners: new Set<() => void>(),
  connectionVersion: 0,
  connectionListeners: new Set<() => void>(),
  reconnectCallbacks: new Set<() => void>(),
}))

function setTestConnection(tabId: string, conn: ConnectionState | undefined) {
  if (conn === undefined) {
    testState.connections.delete(tabId)
  } else {
    testState.connections.set(tabId, conn)
  }
  testState.connectionVersion += 1
  for (const listener of testState.connectionListeners) {
    listener()
  }
}

function setTestDetailOverride(
  conversationId: number,
  detail: DbConversationDetail
) {
  testState.detailOverrides.set(conversationId, detail)
  testState.detailOverrideVersion += 1
  for (const listener of testState.detailOverrideListeners) {
    listener()
  }
}

function setTestTabHeld(tabId: string, held: boolean) {
  if (held) {
    testState.heldTabIds.add(tabId)
  } else {
    testState.heldTabIds.delete(tabId)
  }
  for (const listener of testState.heldTabListeners) {
    listener()
  }
}

function createMockConnection(
  tabId: string,
  over: Partial<ConnectionState> = {}
): ConnectionState {
  return {
    connectionId: `conn-${tabId}`,
    contextKey: tabId,
    agentType: "claude_code",
    workingDir: "/repo",
    status: "connected",
    promptCapabilities: { image: false, audio: false, embedded_context: false },
    supportsFork: false,
    supportsRewind: false,
    rewindsFiles: false,
    supportsBranchEdit: false,
    selectorsReady: true,
    sessionId: `sess-${tabId}`,
    modes: null,
    configOptions: null,
    availableCommands: [],
    usage: null,
    promptSuggestion: null,
    remoteControl: null,
    pendingUserMessage: null,
    steeredMessageIds: [],
    claudeApiRetry: null,
    sessionFailures: [],
    toolApprovals: new Map(),
    backgroundOutstanding: 0,
    backgroundTasks: [],
    asyncTasks: [],
    delegatedChildren: [],
    isViewer: false,
    hasPrompted: false,
    loadError: null,
    loadErrorCommand: null,
    ...over,
  } as unknown as ConnectionState
}

const mockConnectionStore: ConnectionStoreApi = {
  getConnection: (key) => testState.connections.get(key),
  getConnectPending: () => undefined,
  getConnectError: () => undefined,
  getActiveKey: () => null,
  subscribeKey: () => () => {},
  subscribeActiveKey: () => () => {},
  getAttention: () =>
    testState.attention as ReturnType<ConnectionStoreApi["getAttention"]>,
  subscribeAttention: (cb) => {
    testState.attentionListeners.add(cb)
    return () => {
      testState.attentionListeners.delete(cb)
    }
  },
}

// This harness has a single ready source and no settings overlay. The
// connection lifecycle, event intake, queue and hibernation remain real.
vi.mock("@/components/chat/source-menu/use-agent-switch", () => ({
  useAgentSwitch: ({ rowAgent }: { rowAgent: AgentType }) => ({
    sessionAgent: rowAgent,
    composerAgent: testState.picked ?? rowAgent,
    nextAgent: null,
    pending: testState.picked ? { agent: testState.picked } : null,
    held: false,
    picker: null,
    openSettings: () => {},
    trackSend: () => () => {},
  }),
}))
vi.mock("@/lib/api/conversation-stop", () => ({
  getConversationStop: async () => null,
  listConversationStops: async () => [],
}))
vi.mock("@/components/chat/source-needed", () => ({
  useSourceNeeded: () => ({}),
}))
vi.mock("@/components/chat/source-menu", () => ({
  useComposerSource: () => ({
    held: false,
    sessionHeld: false,
    source: null,
    preview: null,
    menu: {},
  }),
  useSourceRefusal: () => testState.refusedForSource,
  connectionOnOtherSource: () => false,
}))
vi.mock("@/components/chat/composer/composer-readiness", () => ({
  useComposerReadiness: () => ({
    blocked: false,
    agentMissing: false,
    guided: false,
  }),
  useComposerTrustNotice: () => null,
}))
vi.mock("@/components/chat/composer/use-composer-settings", () => ({
  useComposerSettings: () => ({
    modes: null,
    configOptions: [],
    selectedModeId: null,
    promptCapabilities: { image: false, audio: false, embedded_context: false },
    loading: false,
    holding: false,
    changeOption: () => {},
    changeMode: () => {},
  }),
}))

vi.mock("next-intl", () => ({
  useFormatter: () => ({ dateTime: () => "" }),
  useTranslations: () =>
    Object.assign((key: string) => key, { rich: (k: string) => k }),
  useLocale: () => "en",
}))

const stableAcpActions = vi.hoisted(() => ({
  setActiveKey: vi.fn(),
  releaseActiveKey: vi.fn(),
  touchActivity: vi.fn(),
  connect: testState.connect,
  disconnect: testState.disconnect,
  disconnectIfIdle: testState.disconnectIfIdle,
  bindTranscriptView: () => () => {},
  registerSessionFailureActions: () => () => {},
  dismissSessionFailures: vi.fn(),
  answerQuestion: vi.fn(),
  answerPlanApproval: vi.fn(),
  clearAcpLoadError: vi.fn(),
  goalControl: vi.fn(),
}))

vi.mock("@/contexts/acp-connections-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/contexts/acp-connections-context")>()
  const { useEffect } = await vi.importActual<typeof import("react")>("react")
  return {
    ...actual,
    useConnectionStore: () => mockConnectionStore,
    useOptionalConnectionStore: () => mockConnectionStore,
    useAcpActions: () => stableAcpActions,
    useAcpEvent: (handler: (envelope: EventEnvelope) => void) => {
      useEffect(() => {
        testState.acpEventHandlers.add(handler)
        return () => {
          testState.acpEventHandlers.delete(handler)
        }
      }, [handler])
    },
  }
})

vi.mock("@/hooks/use-connection", () => ({
  useConnection: (contextKey: string) => {
    useSyncExternalStore(
      (cb) => {
        testState.connectionListeners.add(cb)
        return () => {
          testState.connectionListeners.delete(cb)
        }
      },
      () => testState.connectionVersion,
      () => testState.connectionVersion
    )
    const conn = testState.connections.get(contextKey)
    return {
      ...(conn ?? createMockConnection(contextKey, { status: "disconnected" })),
      connect: testState.connect,
      disconnect: async () => {
        testState.useConnectionLifecycleDisconnectCalls.push(contextKey)
        await testState.disconnect(contextKey)
      },
      sendPrompt: testState.send,
      beginFirstSend: () => 1,
      releaseFirstSend: testState.releaseFirstSend,
      setMode: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      setComposerMode: vi.fn(async () => {}),
      connectedWorkingDir: conn?.workingDir ?? null,
      connectError: null,
    }
  },
}))

vi.mock("@/hooks/use-acp-agents", () => ({
  isAgentReadyForDraftLaunch: () => false,
  useAcpAgents: () => ({ agents: [], fresh: true }),
}))

vi.mock("@/hooks/use-conversation-detail", () => ({
  useConversationDetail: (conversationId: number) => {
    useSyncExternalStore(
      (cb) => {
        testState.detailOverrideListeners.add(cb)
        return () => {
          testState.detailOverrideListeners.delete(cb)
        }
      },
      () => testState.detailOverrideVersion,
      () => testState.detailOverrideVersion
    )
    return {
      detail: testState.detailOverrides.get(conversationId) ?? null,
      loading: false,
      error: null,
      acpLoadError: null,
    }
  },
}))

vi.mock("@/components/agents/agent-guide", () => ({ AgentGuide: () => null }))
vi.mock("@/lib/extensions/experimental", () => ({
  useExtensionsEnabled: () => false,
}))
vi.mock("@/components/welcome-stage", () => ({ WelcomeStage: () => null }))

vi.mock("@/hooks/use-goal-actions", () => ({
  useAdvertisedGoalActions: () => [],
}))

vi.mock("@/hooks/use-feedback-enabled", () => ({
  useFeedbackEnabled: () => false,
}))

vi.mock("@/hooks/use-session-feedback", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/use-session-feedback")>()
  return {
    ...actual,
    useSessionFeedback: () => ({
      featureEnabled: false,
      steerAvailable: false,
      channel: "pull",
      showList: false,
      notes: [],
      notesExpired: false,
      canSubmit: false,
      dialogOpen: false,
      submitting: false,
      openDialog: vi.fn(),
      closeDialog: vi.fn(),
      submit: vi.fn(),
      resendNote: vi.fn(),
      dismissNote: vi.fn(),
      steer: vi.fn(),
    }),
  }
})

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolder: { id: 1, name: "repo", path: "/repo" },
  }),
}))

const stableTasks = vi.hoisted(() => ({
  addTask: vi.fn(),
  updateTask: vi.fn(),
  removeTask: vi.fn(),
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => stableTasks,
}))

vi.mock("@/lib/api", () => ({
  listConversationSummaries: vi.fn(async () => []),
  createConversation: testState.create,
  createChatConversation: testState.createChat,
  acpGetConversationBranches: vi.fn(async () => ({ switchers: [] })),
  getFolderConversation: vi.fn(),
  stripUploadedImagePayloads: (blocks: unknown[]) => blocks,
}))

vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: true }),
}))

vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({ isOpen: false }),
  useOptionalAuxPanelContext: () => null,
}))

vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => null,
  useWorkspaceView: () => ({
    mode: "conversation",
    conversationMaximized: false,
  }),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => testState.isMobile,
  isMobileViewport: () => testState.isMobile,
}))

vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({ isMac: false, isWindows: true, isLinux: false }),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useChatAnimationsEnabled: () => false,
}))

vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
  isDesktop: () => false,
  onTransportReconnect: (cb: () => void) => {
    testState.reconnectCallbacks.add(cb)
    return () => {
      testState.reconnectCallbacks.delete(cb)
    }
  },
}))

vi.mock("@/lib/transport/web-connection-store", () => ({
  subscribeWebConnection: () => () => {},
  getWebConnectionSnapshot: () => "connected",
  getWebConnectionServerSnapshot: () => "connected",
  reconnectWebNow: vi.fn(),
  notifyWebUnauthorized: vi.fn(),
}))

vi.mock("@/lib/use-export-labels", () => ({
  useExportLabels: () => ({}),
}))

vi.mock("@/components/chat/conversation-shell", () => ({
  ConversationShell: ({
    onSend,
    injectContent,
    firstSendState,
    children,
    lazyMountComposer,
    attachmentTabId,
    hideInput,
    status,
  }: {
    children: ReactNode
    lazyMountComposer?: boolean
    attachmentTabId?: string | null
    hideInput?: boolean
    status?: string | null
    onSend: (draft: PromptDraft) => unknown
    injectContent?: unknown
    firstSendState?: unknown
  }) => {
    if (attachmentTabId) {
      testState.firstSend = firstSendState
      testState.post = onSend
      testState.inject = injectContent
      testState.tabViewMounts.add(attachmentTabId)
      testState.tabViewLazyProps.set(
        attachmentTabId,
        Boolean(lazyMountComposer)
      )
    }
    return (
      <div
        data-testid={attachmentTabId ? `shell-${attachmentTabId}` : "shell"}
        data-lazy={String(Boolean(lazyMountComposer))}
        data-hide-input={String(Boolean(hideInput))}
        data-status={status ?? ""}
      >
        {children}
      </div>
    )
  },
}))

vi.mock("@/components/message/message-list-view", () => ({
  MessageListView: ({
    conversationId,
    scrollRestoreKey,
  }: {
    conversationId: number
    scrollRestoreKey?: string | number
  }) => {
    const held = useSyncExternalStore(
      (onStoreChange) => {
        testState.heldTabListeners.add(onStoreChange)
        return () => {
          testState.heldTabListeners.delete(onStoreChange)
        }
      },
      () =>
        scrollRestoreKey != null &&
        testState.heldTabIds.has(String(scrollRestoreKey)),
      () => false
    )
    useTabHibernationHold(held)
    return (
      <div
        data-testid={
          scrollRestoreKey != null
            ? `msg-list-${String(scrollRestoreKey)}`
            : "msg-list"
        }
        data-conversation-id={String(conversationId)}
      />
    )
  },
}))

vi.mock("@/components/conversations/conversation-detail-header", () => ({
  ConversationDetailHeader: () => null,
}))

vi.mock("@/components/conversations/session-details-dialog", () => ({
  SessionDetailsDialog: () => null,
}))

vi.mock("@/components/chat/chat-input", () => ({
  ChatInput: () => <div data-testid="inline-chat-input" />,
}))

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    className,
  }: {
    children: ReactNode
    className?: string
  }) => (
    <div data-slot="scroll-area" className={className}>
      {children}
    </div>
  ),
}))

vi.mock("@/components/chat/feedback-dialog", () => ({
  FeedbackDialog: () => null,
}))

vi.mock("@/components/settings/agent-diagnostics-dialog", () => ({
  AgentDiagnosticsDialog: () => null,
}))

vi.mock("@/components/tabs/tab-bar", () => ({
  TabBar: () => null,
}))

vi.mock("@/components/tabs/focus-session-top-bar", () => ({
  FocusSessionTopBar: () => null,
}))

vi.mock("@/components/tabs/tab-drag-ghost", () => ({
  TabDragGhost: () => null,
}))

vi.mock("@/components/conversations/group-split-handle", () => ({
  GroupSplitHandle: () => null,
}))

vi.mock("@/components/conversations/tile-scroll-container", () => ({
  TileScrollContainer: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
}))

vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({
    scrollRef: testState.scrollRef,
    stopScroll: testState.stopScroll,
    scrollToBottom: testState.scrollToBottom,
    isAtBottom: testState.stickState.isAtBottom,
    state: testState.stickState,
  }),
}))

vi.mock("virtua", async () => {
  const { useImperativeHandle } =
    await vi.importActual<typeof import("react")>("react")
  return {
    Virtualizer: ({
      children,
      data,
      ref,
    }: {
      children: ReactNode | ((row: unknown, index: number) => ReactNode)
      data?: readonly unknown[]
      ref?: Ref<unknown>
    }) => {
      useImperativeHandle(ref, () => ({
        scrollToIndex: vi.fn(),
        getItemOffset: (i: number) => i * 100,
        findItemIndex: (offset: number) => Math.floor(offset / 100),
        get scrollOffset() {
          return 0
        },
        get viewportSize() {
          return 500
        },
        get scrollSize() {
          return 5_000
        },
      }))
      return (
        <>
          {typeof children === "function"
            ? (data ?? []).map((row, index) => children(row, index))
            : children}
        </>
      )
    },
  }
})

vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThreadContent: ({ children }: { children: ReactNode }) => (
    <div
      ref={(el) => {
        testState.scrollRef.current = el
      }}
      data-testid="scroll-viewport"
    >
      {children}
    </div>
  ),
}))

import {
  advanceLruOrder,
  clearActiveTabViewWork,
  ConversationDetailPanel,
  ConversationTabView,
  MAX_RESIDENT_TABS,
  MAX_RESIDENT_TABS_MOBILE,
  selectResidentTabIds,
} from "./conversation-detail-panel"
import { MobileUiProvider } from "@/contexts/mobile-ui-context"
import {
  acquireTabHibernationHold,
  clearTabHibernationHolds,
  hasTabHibernationHold,
  useTabHibernationHold,
} from "@/contexts/tab-hibernation-hold-context"
import {
  clearRetainedSessionFeedback,
  setRetainedSessionFeedback,
} from "@/hooks/use-session-feedback"
import {
  clearTabScrollCache,
  VirtualizedMessageThread,
} from "@/components/message/virtualized-message-thread"
import { getFolderConversation } from "@/lib/api"
import { useTabStore } from "@/stores/tab-store"
import { useAskConversationStore } from "@/stores/ask-conversation-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

function makeTab(
  id: string,
  conversationId: number | null,
  agentType: AgentType = "claude_code"
): TabItemInternal {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType,
    title: `Tab ${id}`,
    isPinned: false,
    workingDir: "/repo",
  }
}

function makeRuntimeSession(
  cid: number,
  over: Partial<ConversationRuntimeSession> = {}
): ConversationRuntimeSession {
  return {
    conversationId: cid,
    externalId: `ext-${cid}`,
    dbConversationId: cid,
    detail: null,
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    transcript: null,
    transcriptLoading: false,
    transcriptError: null,
    optimisticTurns: [],
    syncState: "idle",
    activeTurnToken: null,
    sessionStats: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingCleanup: false,
    ...over,
  }
}

function resetAll() {
  cleanup()
  useAskConversationStore.getState().reset()
  resetUnsentPrompts()
  resetConversationRuntimeStore()
  clearTabScrollCache()
  clearRetainedSessionFeedback()
  clearActiveTabViewWork()
  clearTabHibernationHolds()
  testState.connections.clear()
  testState.isMobile = false
  testState.attention = new Map()
  testState.attentionListeners.clear()
  testState.send.mockReset()
  testState.create.mockReset()
  testState.createChat.mockReset()
  testState.releaseFirstSend.mockClear()
  testState.refusedForSource.mockReset()
  testState.picked = null
  testState.firstSend = undefined
  testState.post = null
  testState.inject = null
  testState.connect.mockClear()
  testState.disconnect.mockClear()
  testState.disconnectIfIdle.mockClear()
  testState.connect.mockClear()
  testState.useConnectionLifecycleDisconnectCalls.length = 0
  testState.scrollRef.current = null
  testState.stopScroll.mockReset()
  testState.scrollToBottom.mockReset()
  testState.stickState.isAtBottom = true
  testState.stickState.escapedFromLock = false
  testState.stickState.resizeDifference = 0
  testState.tabViewMounts.clear()
  testState.tabViewLazyProps.clear()
  testState.acpEventHandlers.clear()
  testState.heldTabIds.clear()
  testState.heldTabListeners.clear()
  testState.detailOverrides.clear()
  testState.detailOverrideVersion += 1
  testState.detailOverrideListeners.clear()
  testState.connectionVersion += 1
  testState.connectionListeners.clear()
  testState.reconnectCallbacks.clear()
  vi.mocked(getFolderConversation).mockReset()
  for (let i = 1; i <= 12; i++) {
    setLiveComposerContent(
      buildConversationDraftStorageKey(i),
      "test-composer",
      false
    )
  }
}

describe("ConversationDetailPanel LRU hibernation & exemptions", () => {
  beforeEach(resetAll)
  afterEach(resetAll)

  it("keeps desktop cap at 20 and mobile cap at 8, while evicting past an explicit cap", () => {
    expect(MAX_RESIDENT_TABS).toBe(20)
    expect(MAX_RESIDENT_TABS_MOBILE).toBe(8)
    const tabs = Array.from({ length: 9 }, (_, idx) =>
      makeTab(`tab-${idx + 1}`, idx + 1)
    )
    let order = advanceLruOrder([], tabs, "tab-1", { "g-main": "tab-1" })
    expect(order[0]).toBe("tab-1")

    // Visit tab-7 then tab-8 -> both move to front.
    order = advanceLruOrder(order, tabs, "tab-7", { "g-main": "tab-7" })
    order = advanceLruOrder(order, tabs, "tab-8", { "g-main": "tab-8" })
    expect(order.slice(0, 3)).toEqual(["tab-8", "tab-7", "tab-1"])
    // Stable identity when nothing changed.
    expect(advanceLruOrder(order, tabs, "tab-8", { "g-main": "tab-8" })).toBe(
      order
    )

    const lookup = {
      visibleTabIds: new Set(tabs.map((t) => t.id)),
      activeTabId: "tab-8",
      groupSelection: { "g-main": "tab-8" },
      inScopeGroupIds: new Set(["g-main"]),
      groupOfTabId: () => "g-main",
      isGroupTiled: () => false,
      getConnection: () => undefined,
      getRuntimeSession: () => undefined,
    }

    // Default desktop cap (20) keeps all 9 tabs resident.
    const defaultResident = selectResidentTabIds(tabs, order, lookup)
    expect(defaultResident.size).toBe(9)

    // Explicit cap 6 evicts the oldest idle tabs cleanly.
    const resident = selectResidentTabIds(tabs, order, lookup, 6)
    expect(resident.size).toBe(6)
    expect([...resident]).toEqual([
      "tab-8",
      "tab-7",
      "tab-1",
      "tab-2",
      "tab-3",
      "tab-4",
    ])
    expect(resident.has("tab-5")).toBe(false)
    expect(resident.has("tab-6")).toBe(false)
    expect(resident.has("tab-9")).toBe(false)
  })

  it("exempts split-selected, tiled, busy/connecting/viewer/pending-prompt ACP connections, active runtime turns, queues/edits, and live composer drafts", () => {
    const tabs = [
      makeTab("tab-1", 1), // active + visible in g-1
      makeTab("tab-2", 2), // split-selected in g-2
      makeTab("tab-3", 3), // tiled in g-2
      makeTab("tab-4", 4), // prompting ACP connection
      makeTab("tab-5", 5), // connecting ACP connection
      makeTab("tab-6", 6), // viewer ACP connection
      makeTab("tab-7", 7), // open request
      makeTab("tab-8", 8), // runtime session active transcript turns
      makeTab("tab-9", 9), // runtime session awaiting_persist
      makeTab("tab-10", 10), // retained message queue
      makeTab("tab-11", 11), // editing retained message queue
      makeTab("tab-12", 12), // live composer content
      makeTab("tab-draft", null), // unbound draft tab
      makeTab("tab-idle-1", 101), // oldest idle -> hibernated
      makeTab("tab-idle-2", 102), // oldest idle -> hibernated
    ]
    const lruOrder = [
      "tab-1",
      "tab-idle-1",
      "tab-idle-2",
      ...tabs.map((t) => t.id),
    ]

    testState.connections.set(
      "tab-4",
      createMockConnection("tab-4", { status: "prompting" })
    )
    testState.connections.set(
      "tab-5",
      createMockConnection("tab-5", { status: "connecting" })
    )
    testState.connections.set(
      "tab-6",
      createMockConnection("tab-6", { status: "connected", isViewer: true })
    )
    const runtimeSessions = new Map<number, ConversationRuntimeSession>([
      [
        7,
        makeRuntimeSession(7, {
          transcript: transcriptFromSnapshot(
            {
              seq: 2,
              session: {},
              open_requests: [
                {
                  type: "approval",
                  request_id: "perm-1",
                  response_route: "live",
                  title: "Allow?",
                  subject: "tool",
                  options: [],
                },
              ],
            },
            "conn-tab-7"
          ),
        }),
      ],
      [
        8,
        makeRuntimeSession(8, {
          transcript: transcriptFromSnapshot(
            { seq: 3, session: {}, turns: [{ turn_id: "live", attempt: 1 }] },
            "conn-tab-8"
          ),
        }),
      ],
      [9, makeRuntimeSession(9, { syncState: "awaiting_persist" })],
    ])

    // Populate retained queue (tab-10) and editing retained queue (tab-11) via real hook.
    const { result: q10, unmount: unmount10 } = renderHook(() =>
      useMessageQueue(10)
    )
    const { result: q11, unmount: unmount11 } = renderHook(() =>
      useMessageQueue(11)
    )
    const sampleDraft: PromptDraft = {
      blocks: [{ type: "text", text: "queued" }],
      displayText: "queued",
    }
    act(() => {
      q10.current.enqueue(sampleDraft, null)
      q11.current.enqueue(sampleDraft, null)
    })
    const q11Id = q11.current.queue[0]!.id
    act(() => {
      q11.current.startEditing(q11Id)
    })
    unmount10()
    unmount11()

    // Live composer content on bound tab-12.
    setLiveComposerContent(
      buildConversationDraftStorageKey(12),
      "composer-12",
      true
    )

    const resident = selectResidentTabIds(
      tabs,
      lruOrder,
      {
        visibleTabIds: new Set(tabs.map((t) => t.id)),
        activeTabId: "tab-1",
        groupSelection: { "g-1": "tab-1", "g-2": "tab-2" },
        inScopeGroupIds: new Set(["g-1", "g-2"]),
        groupOfTabId: (id) =>
          id === "tab-2" || id === "tab-3" ? "g-2" : "g-1",
        isGroupTiled: (groupId) => groupId === "g-2",
        getConnection: (id) => testState.connections.get(id),
        getRuntimeSession: (cid) => runtimeSessions.get(cid),
      },
      6
    )

    for (const exemptId of [
      "tab-1",
      "tab-2",
      "tab-3",
      "tab-4",
      "tab-5",
      "tab-6",
      "tab-7",
      "tab-8",
      "tab-9",
      "tab-10",
      "tab-11",
      "tab-12",
      "tab-draft",
    ]) {
      expect(resident.has(exemptId)).toBe(true)
    }
    // Idle tabs beyond the 6-tab budget are hibernated even though they sat near front of lruOrder.
    expect(resident.has("tab-idle-1")).toBe(false)
    expect(resident.has("tab-idle-2")).toBe(false)
  })

  it("hibernates excess idle tabs in ConversationDetailPanel without disconnecting warm ACP connections, and clears scroll cache on close", () => {
    // Mobile cap = 8: add two pad tabs after tab-1 so tab-1..tab-6 stay resident
    // while tab-7 and tab-8 start hibernated.
    testState.isMobile = true
    const tabs = [
      makeTab("tab-1", 1),
      makeTab("tab-pad-a", 1001),
      makeTab("tab-pad-b", 1002),
      ...Array.from({ length: 7 }, (_, idx) =>
        makeTab(`tab-${idx + 2}`, idx + 2)
      ),
    ]
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, { status: "connected" })
      )
    }

    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    const { container } = render(<ConversationDetailPanel />)

    // First 8 tabs (tab-1, pad-a, pad-b, tab-2..tab-6) mount; tab-7 and tab-8 are hibernated.
    expect(screen.getByTestId("shell-tab-1")).toHaveAttribute(
      "data-lazy",
      "false"
    )
    for (const id of ["tab-2", "tab-3", "tab-4", "tab-5", "tab-6"]) {
      expect(screen.getByTestId(`shell-${id}`)).toHaveAttribute(
        "data-lazy",
        "true"
      )
    }
    expect(screen.queryByTestId("shell-tab-7")).toBeNull()
    expect(screen.queryByTestId("shell-tab-8")).toBeNull()
    // Outer wrapper divs remain present for all 10 tabs.
    expect(container.querySelectorAll("[data-tile-scroll-item]")).toHaveLength(
      10
    )

    // Switch to tab-7 -> wakes tab-7 (with lazyMountComposer=false), hibernates tab-6!
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-7",
        groupSelection: { "g-main": "tab-7" },
      })
    })
    expect(screen.getByTestId("shell-tab-7")).toHaveAttribute(
      "data-lazy",
      "false"
    )
    expect(screen.queryByTestId("shell-tab-6")).toBeNull()
    // Hibernating tab-6 MUST NOT disconnect its warm ACP connection!
    expect(testState.useConnectionLifecycleDisconnectCalls).not.toContain(
      "tab-6"
    )
    expect(testState.disconnect).not.toHaveBeenCalled()

    // Verify shouldDisconnectOnUnmount directly respects transientUnmount=true for idle connected owners.
    expect(
      shouldDisconnectOnUnmount({
        status: "connected",
        backgroundOutstanding: 0,
        asyncTasks: [],
        remoteControl: null,
        delegatedChildren: [],
        isViewer: false,
        transientUnmount: true,
      })
    ).toBe(false)

    // Closing hibernated tab-8 releases any leftover idle connection and removes its tab wrapper.
    act(() => {
      const remaining = tabs.filter((t) => t.id !== "tab-8")
      useTabStore.setState({
        rawTabs: remaining,
        tabs: remaining,
      })
    })
    expect(testState.disconnectIfIdle).toHaveBeenCalledWith("tab-8")
    expect(container.querySelectorAll("[data-tile-scroll-item]")).toHaveLength(
      9
    )

    // Closing a split-group active tab or non-hibernated tab-2 disconnects normally.
    act(() => {
      const remaining = useTabStore
        .getState()
        .tabs.filter((t) => t.id !== "tab-2")
      useTabStore.setState({
        rawTabs: remaining,
        tabs: remaining,
      })
    })
    expect(testState.useConnectionLifecycleDisconnectCalls).toContain("tab-2")
    expect(splitGroup(singleGroupLayout("a"), "a", "right", "b").type).toBe(
      "split"
    )
  })

  it("restores scrollTop across hibernation unmount and remount, and clears it on close", async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ id: `m-${i}` }))
    const { unmount } = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => <div>msg</div>}
        isVisible
        scrollRestoreKey="tab-hibernated"
      />
    )

    const viewport = screen.getByTestId("scroll-viewport")
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 500,
    })
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      value: 5_000,
    })
    viewport.scrollTop = 1_450
    testState.stickState.isAtBottom = false
    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
    })

    // Hibernate (unmount VirtualizedMessageThread completely).
    unmount()
    testState.stopScroll.mockClear()

    // Wake (remount VirtualizedMessageThread with same scrollRestoreKey).
    const remount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => <div>msg</div>}
        isVisible
        scrollRestoreKey="tab-hibernated"
      />
    )
    const wokenViewport = screen.getByTestId("scroll-viewport")
    Object.defineProperty(wokenViewport, "clientHeight", {
      configurable: true,
      value: 500,
    })
    Object.defineProperty(wokenViewport, "scrollHeight", {
      configurable: true,
      value: 5_000,
    })

    await waitFor(() => expect(wokenViewport.scrollTop).toBe(1_450))
    expect(testState.stopScroll).toHaveBeenCalled()
    remount.unmount()

    // Tab close clears cached scroll so a reopened surface starts fresh.
    clearTabScrollCache("tab-hibernated")
    render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => <div>msg</div>}
        isVisible
        scrollRestoreKey="tab-hibernated"
      />
    )
    expect(screen.getByTestId("scroll-viewport").scrollTop).toBe(0)
  })

  it("preserves a paged-in history window across tab hibernation and wake", async () => {
    testState.isMobile = true
    const tabs = [
      makeTab("tab-1", 1),
      makeTab("tab-pad-a", 1001),
      makeTab("tab-pad-b", 1002),
      ...Array.from({ length: 7 }, (_, idx) =>
        makeTab(`tab-${idx + 2}`, idx + 2)
      ),
    ]
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, { status: "connected" })
      )
    }

    const turns = Array.from({ length: 200 }, (_, idx) => ({
      id: `turn-${40 + idx}`,
      role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      blocks: [{ type: "text" as const, text: `msg ${40 + idx}` }],
      timestamp: "2026-12-20T00:00:00.000Z",
    }))
    const windowedDetail = {
      summary: {
        id: 6,
        folder_id: 1,
        agent_type: "claude_code",
        external_id: "ext-6",
        title: "Long conversation",
        status: "idle",
        message_count: 240,
        created_at: "2026-12-20T00:00:00.000Z",
        updated_at: "2026-12-20T00:00:00.000Z",
        title_locked: false,
      },
      turns,
      session_stats: null,
      transcript_watermark: null,
      in_flight_user_turn_id: null,
      turns_offset: 40,
      turns_total: 240,
      assistant_turns_before_offset: 20,
      user_turns_before_offset: 20,
      prefix_hash: "0123456789abcdef",
      uncovered_prefix_max_ts: null,
    } as unknown as DbConversationDetail

    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [6, makeRuntimeSession(6, { detail: windowedDetail })],
      ]),
    })
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)
    expect(screen.getByTestId("shell-tab-6")).toBeInTheDocument()

    // Hibernate tab-6 by switching to tab-7.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-7",
        groupSelection: { "g-main": "tab-7" },
      })
    })
    expect(screen.queryByTestId("shell-tab-6")).toBeNull()

    // Wait past releaseRuntimeSession's setTimeout(0) deferral.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })

    const preserved = useConversationRuntimeStore
      .getState()
      .byConversationId.get(6)?.detail
    expect(preserved).toBeDefined()
    expect(preserved?.turns_offset).toBe(40)
    expect(preserved?.turns).toHaveLength(200)

    // Wake tab-6 back up and confirm the exact loaded window remains intact.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-6",
        groupSelection: { "g-main": "tab-6" },
      })
    })
    expect(screen.getByTestId("shell-tab-6")).toBeInTheDocument()
    const woken = useConversationRuntimeStore
      .getState()
      .byConversationId.get(6)?.detail
    expect(woken?.turns_offset).toBe(40)
    expect(woken?.turns).toHaveLength(200)
  })

  it.each([false, true])(
    "on closing a hibernated tab, keeps its session only while another ask view owns it (shared: %s)",
    async (shared) => {
      const runtimeId = shared ? -808 : 8
      const release = shared
        ? useAskConversationStore.getState().registerFileRuntime(8, runtimeId)
        : undefined
      testState.isMobile = true
      const tabs = [
        makeTab("tab-1", 1),
        makeTab("tab-pad-a", 1001),
        makeTab("tab-pad-b", 1002),
        ...Array.from({ length: 7 }, (_, idx) =>
          idx === 6 && shared
            ? { ...makeTab("tab-8", 8), runtimeConversationId: runtimeId }
            : makeTab(`tab-${idx + 2}`, idx + 2)
        ),
      ]
      for (const tab of tabs) {
        testState.connections.set(
          tab.id,
          createMockConnection(tab.id, { status: "connected" })
        )
      }

      useConversationRuntimeStore.setState({
        byConversationId: new Map([
          [runtimeId, makeRuntimeSession(runtimeId, { dbConversationId: 8 })],
        ]),
      })
      useAppWorkspaceStore.setState({
        folders: [{ id: 1, name: "repo", path: "/repo" } as never],
        allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
        conversations: [],
      })
      useTabStore.setState({
        rawTabs: tabs,
        tabs,
        activeTabId: "tab-1",
        groupLayout: singleGroupLayout("g-main"),
        groupOf: {},
        groupSelection: { "g-main": "tab-1" },
        tileByGroup: {},
        groupViews: {},
      })

      render(<ConversationDetailPanel />)
      expect(screen.queryByTestId("shell-tab-8")).toBeNull()
      expect(
        useConversationRuntimeStore.getState().byConversationId.has(runtimeId)
      ).toBe(true)

      act(() => {
        const remaining = tabs.filter((t) => t.id !== "tab-8")
        useTabStore.setState({
          rawTabs: remaining,
          tabs: remaining,
        })
      })

      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })

      expect(testState.disconnectIfIdle).toHaveBeenCalledWith("tab-8")
      expect(
        useConversationRuntimeStore.getState().byConversationId.has(runtimeId)
      ).toBe(shared)
      release?.()
    }
  )

  it("re-adopts the preserved virtual runtimeConversationId when waking a bound draft-originated tab", () => {
    testState.isMobile = true
    const tabs = [
      makeTab("tab-1", 1),
      makeTab("tab-pad-a", 1001),
      makeTab("tab-pad-b", 1002),
      ...Array.from({ length: 7 }, (_, idx) =>
        idx === 6
          ? {
              ...makeTab("tab-draft-bound", 99),
              runtimeConversationId: -9901,
            }
          : makeTab(`tab-${idx + 2}`, idx + 2)
      ),
    ]
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, { status: "connected" })
      )
    }

    const preservedDetail = {
      summary: {
        id: 99,
        folder_id: 1,
        agent_type: "claude_code",
        external_id: "ext-99",
        title: "Draft bound",
        status: "idle",
        message_count: 160,
        created_at: "2026-12-20T00:00:00.000Z",
        updated_at: "2026-12-20T00:00:00.000Z",
        title_locked: false,
      },
      turns: [],
      session_stats: null,
      transcript_watermark: null,
      in_flight_user_turn_id: null,
      turns_offset: 20,
      turns_total: 160,
      assistant_turns_before_offset: 10,
      user_turns_before_offset: 10,
      prefix_hash: "fedcba9876543210",
      uncovered_prefix_max_ts: null,
    } as unknown as DbConversationDetail

    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [
          -9901,
          makeRuntimeSession(-9901, {
            dbConversationId: 99,
            detail: preservedDetail,
          }),
        ],
      ]),
    })
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)
    expect(screen.queryByTestId("shell-tab-draft-bound")).toBeNull()

    // Wake the hibernated draft-originated tab.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-draft-bound",
        groupSelection: { "g-main": "tab-draft-bound" },
      })
    })

    expect(screen.getByTestId("msg-list-tab-draft-bound")).toHaveAttribute(
      "data-conversation-id",
      "-9901"
    )
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(-9901)?.detail
        ?.turns_offset
    ).toBe(20)
    expect(
      useConversationRuntimeStore.getState().byConversationId.has(99)
    ).toBe(false)
  })

  it("detects unrendered out-of-turn content on hibernated warm connections", () => {
    testState.isMobile = true
    const tabs = [
      makeTab("tab-1", 1, "claude_code"),
      makeTab("tab-pad-a", 1001, "claude_code"),
      makeTab("tab-pad-b", 1002, "claude_code"),
      ...Array.from({ length: 7 }, (_, idx) =>
        idx === 4
          ? makeTab("tab-6", 6, "codex")
          : makeTab(`tab-${idx + 2}`, idx + 2, "claude_code")
      ),
    ]
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, {
          agentType: tab.agentType,
          status: "connected",
          hasPrompted: true,
        })
      )
    }

    useConversationRuntimeStore.setState({
      byConversationId: new Map([
        [
          6,
          makeRuntimeSession(6, {
            transcript: transcriptFromSnapshot(
              { seq: 0, session: {} },
              "conn-tab-6"
            ),
          }),
        ],
        [
          8,
          makeRuntimeSession(8, {
            transcript: transcriptFromSnapshot(
              { seq: 0, session: {} },
              "conn-tab-8"
            ),
          }),
        ],
      ]),
    })
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)

    // Hibernate tab-6 (codex) by switching to tab-7.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-7",
        groupSelection: { "g-main": "tab-7" },
      })
    })
    expect(screen.queryByTestId("shell-tab-6")).toBeNull()
    expect(screen.queryByTestId("shell-tab-8")).toBeNull()

    // The native feed updates the transcript even with its React view gone.
    const add = (id: number, text: string) =>
      act(() =>
        useConversationRuntimeStore
          .getState()
          .actions.applyAgentEvents(id, `conn-tab-${id}`, [
            {
              seq: 1,
              event: {
                type: "item.upsert",
                item: {
                  type: "assistant_text",
                  status: "completed",
                  id: "update",
                  text,
                },
              },
            },
          ])
      )
    add(6, "Autonomous goal update")
    expect(screen.queryByTestId("shell-tab-6")).toBeNull()
    add(8, "Background task")
    expect(screen.queryByTestId("shell-tab-8")).toBeNull()
    const items = (id: number) =>
      useConversationRuntimeStore.getState().byConversationId.get(id)
        ?.transcript?.items
    expect(items(6)).toMatchObject([{ text: "Autonomous goal update" }])
    expect(items(8)).toMatchObject([{ text: "Background task" }])
    // Waking the tab must not throw away the feed the user was away for.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-6",
        groupSelection: { "g-main": "tab-6" },
      })
    })
    expect(screen.getByTestId("shell-tab-6")).toBeInTheDocument()
    expect(items(6)).toMatchObject([{ text: "Autonomous goal update" }])
  })

  it("wakes a hibernated tab when its retained connection becomes busy", () => {
    testState.isMobile = true
    const tabs = [
      makeTab("tab-1", 1),
      makeTab("tab-pad-a", 1001),
      makeTab("tab-pad-b", 1002),
      ...Array.from({ length: 7 }, (_, idx) =>
        makeTab(`tab-${idx + 2}`, idx + 2)
      ),
    ]
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, { status: "connected" })
      )
    }

    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)

    // Hibernate tab-6 by switching to tab-7.
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-7",
        groupSelection: { "g-main": "tab-7" },
      })
    })
    expect(screen.queryByTestId("shell-tab-6")).toBeNull()

    // A request can arrive in the transcript before any ACP event. The
    // global attention bridge should wake a different, formerly idle tab.
    act(() => {
      useConversationRuntimeStore.getState().actions.setTranscript(
        8,
        transcriptFromSnapshot(
          {
            seq: 2,
            session: {},
            open_requests: [
              {
                type: "approval",
                request_id: "approval",
                response_route: "live",
                subject: "tool",
                title: "Run?",
                options: [],
              },
            ],
          },
          "conn-tab-8"
        )
      )
      testState.attention = new Map([[8, "permission"]])
      for (const listener of testState.attentionListeners) listener()
    })
    expect(screen.getByTestId("shell-tab-8")).toBeInTheDocument()

    // Connection flips to prompting and emits an event -> tab-6 wakes up immediately.
    testState.connections.set(
      "tab-6",
      createMockConnection("tab-6", { status: "prompting" })
    )
    act(() => {
      for (const handler of testState.acpEventHandlers) {
        handler({
          seq: 1,
          connection_id: "conn-tab-6",
          type: "status_changed",
          status: "prompting",
        } as EventEnvelope)
      }
    })
    expect(screen.getByTestId("shell-tab-6")).toBeInTheDocument()
  })

  it("exempts tabs with retained session feedback or loading details from eviction", () => {
    const tabs = Array.from({ length: 8 }, (_, idx) =>
      makeTab(`tab-${idx + 1}`, idx + 1)
    )
    const lruOrder = tabs.map((tab) => tab.id)
    const lookup = {
      visibleTabIds: new Set(tabs.map((tab) => tab.id)),
      activeTabId: "tab-1",
      groupSelection: { "g-main": "tab-1" },
      inScopeGroupIds: new Set(["g-main"]),
      groupOfTabId: () => "g-main",
      isGroupTiled: () => false,
      getConnection: () => undefined,
      getRuntimeSession: (conversationId: number) =>
        conversationId === 8
          ? makeRuntimeSession(8, { detailLoading: true })
          : undefined,
    }

    setRetainedSessionFeedback("tab-7", true)
    const resident = selectResidentTabIds(tabs, lruOrder, lookup, 6)
    expect(resident.has("tab-7")).toBe(true)
    expect(resident.has("tab-8")).toBe(true)

    setRetainedSessionFeedback("tab-7", false)
    const afterClear = selectResidentTabIds(
      tabs,
      lruOrder,
      {
        ...lookup,
        getRuntimeSession: () => undefined,
      },
      6
    )
    expect(afterClear.has("tab-7")).toBe(false)
    expect(afterClear.has("tab-8")).toBe(false)
  })

  it("exempts tabs with active hibernation holds until all holds are released", () => {
    const tabs = Array.from({ length: 8 }, (_, idx) =>
      makeTab(`tab-${idx + 1}`, idx + 1)
    )
    const lruOrder = tabs.map((tab) => tab.id)
    const lookup = {
      visibleTabIds: new Set(tabs.map((tab) => tab.id)),
      activeTabId: "tab-1",
      groupSelection: { "g-main": "tab-1" },
      inScopeGroupIds: new Set(["g-main"]),
      groupOfTabId: () => "g-main",
      isGroupTiled: () => false,
      getConnection: () => undefined,
      getRuntimeSession: () => undefined,
    }

    const releaseA = acquireTabHibernationHold("tab-7")
    const releaseB = acquireTabHibernationHold("tab-7")
    expect(selectResidentTabIds(tabs, lruOrder, lookup, 6).has("tab-7")).toBe(
      true
    )

    releaseA()
    expect(selectResidentTabIds(tabs, lruOrder, lookup, 6).has("tab-7")).toBe(
      true
    )

    releaseB()
    expect(selectResidentTabIds(tabs, lruOrder, lookup, 6).has("tab-7")).toBe(
      false
    )
  })

  it("keeps a tab with a descendant hibernation hold mounted across switches and clears holds on close", () => {
    testState.isMobile = true
    const tabs = Array.from({ length: 11 }, (_, idx) =>
      makeTab(`tab-${idx + 1}`, idx + 1)
    )
    for (const tab of tabs) {
      testState.connections.set(
        tab.id,
        createMockConnection(tab.id, { status: "connected" })
      )
    }
    testState.heldTabIds.add("tab-1")

    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "tab-1",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-1" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)
    expect(hasTabHibernationHold("tab-1")).toBe(true)
    expect(screen.getByTestId("shell-tab-1")).toBeInTheDocument()

    // Visit tabs 2..10 so tab-1 falls past MAX_RESIDENT_TABS_MOBILE = 8.
    for (let i = 2; i <= 10; i++) {
      act(() => {
        useTabStore.setState({
          activeTabId: `tab-${i}`,
          groupSelection: { "g-main": `tab-${i}` },
        })
      })
    }
    expect(screen.getByTestId("shell-tab-1")).toBeInTheDocument()

    // Release the descendant hold and switch once more -> tab-1 hibernates.
    act(() => {
      setTestTabHeld("tab-1", false)
    })
    expect(hasTabHibernationHold("tab-1")).toBe(false)
    act(() => {
      useTabStore.setState({
        activeTabId: "tab-11",
        groupSelection: { "g-main": "tab-11" },
      })
    })
    expect(screen.queryByTestId("shell-tab-1")).toBeNull()

    // Closing a held tab clears its hold registry entry.
    acquireTabHibernationHold("tab-2")
    expect(hasTabHibernationHold("tab-2")).toBe(true)
    const withoutTab2 = tabs.filter((tab) => tab.id !== "tab-2")
    act(() => {
      useTabStore.setState({
        rawTabs: withoutTab2,
        tabs: withoutTab2,
      })
    })
    expect(hasTabHibernationHold("tab-2")).toBe(false)
  })

  it("keeps 8+ tabs resident on desktop and idle-warms hidden resident composers", async () => {
    const idleCallbacks: Array<() => void> = []
    const origRic = window.requestIdleCallback
    const origCic = window.cancelIdleCallback
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      value: (cb: () => void) => {
        idleCallbacks.push(cb)
        return idleCallbacks.length
      },
    })
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      value: () => {},
    })
    try {
      const tabs = Array.from({ length: 10 }, (_, idx) =>
        makeTab(`tab-${idx + 1}`, idx + 1)
      )
      for (const tab of tabs) {
        testState.connections.set(
          tab.id,
          createMockConnection(tab.id, { status: "connected" })
        )
      }
      useAppWorkspaceStore.setState({
        folders: [{ id: 1, name: "repo", path: "/repo" } as never],
        allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
        conversations: [],
      })
      useTabStore.setState({
        rawTabs: tabs,
        tabs,
        activeTabId: "tab-1",
        groupLayout: singleGroupLayout("g-main"),
        groupOf: {},
        groupSelection: { "g-main": "tab-1" },
        tileByGroup: {},
        groupViews: {},
      })

      render(<ConversationDetailPanel />)
      for (let i = 1; i <= 10; i++) {
        expect(screen.getByTestId(`shell-tab-${i}`)).toBeInTheDocument()
      }
      expect(screen.getByTestId("shell-tab-2")).toHaveAttribute(
        "data-lazy",
        "true"
      )
      // Selecting tab-2 before its idle callback fires must latch warmth so
      // switching back to tab-1 does not unmount its composer.
      act(() => {
        useTabStore.setState({
          activeTabId: "tab-2",
          groupSelection: { "g-main": "tab-2" },
        })
      })
      expect(screen.getByTestId("shell-tab-2")).toHaveAttribute(
        "data-lazy",
        "false"
      )
      act(() => {
        useTabStore.setState({
          activeTabId: "tab-1",
          groupSelection: { "g-main": "tab-1" },
        })
      })
      expect(screen.getByTestId("shell-tab-2")).toHaveAttribute(
        "data-lazy",
        "false"
      )
      expect(screen.getByTestId("shell-tab-3")).toHaveAttribute(
        "data-lazy",
        "true"
      )
      act(() => {
        for (const cb of idleCallbacks) cb()
      })
      expect(screen.getByTestId("shell-tab-3")).toHaveAttribute(
        "data-lazy",
        "false"
      )
    } finally {
      Object.defineProperty(window, "requestIdleCallback", {
        configurable: true,
        value: origRic,
      })
      Object.defineProperty(window, "cancelIdleCallback", {
        configurable: true,
        value: origCic,
      })
    }
  })

  it("does not wait for a disconnected agent after the user chooses another", () => {
    const tab = makeTab("tab-switch", 42)
    testState.picked = "codex"
    testState.connections.set(
      tab.id,
      createMockConnection(tab.id, {
        sessionId: null,
        selectorsReady: false,
        status: "disconnected",
      })
    )
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [
        {
          id: 42,
          folder_id: 1,
          agent_type: "claude_code",
          external_id: "ext-42",
          title: "Test",
          status: "completed",
          message_count: 1,
        } as never,
      ],
    })
    useTabStore.setState({
      rawTabs: [tab],
      tabs: [tab],
      activeTabId: tab.id,
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": tab.id },
      tileByGroup: {},
      groupViews: {},
    })
    render(<ConversationDetailPanel />)
    expect(screen.getByTestId("shell-tab-switch")).toHaveAttribute(
      "data-status",
      "connected"
    )
    expect(testState.firstSend).toBeUndefined()
  })

  it.each([true, false])(
    "has one owner for a failed send (source refused: %s)",
    async (sourceRefused) => {
      const tab = makeTab("tab-send", 42)
      testState.connections.set(tab.id, createMockConnection(tab.id))
      useAppWorkspaceStore.setState({
        folders: [{ id: 1, name: "repo", path: "/repo" } as never],
        allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
        conversations: [
          {
            id: 42,
            folder_id: 1,
            agent_type: "claude_code",
            external_id: "ext-42",
            title: "Test",
            status: "completed",
            message_count: 1,
          } as never,
        ],
      })
      useTabStore.setState({
        rawTabs: [tab],
        tabs: [tab],
        activeTabId: tab.id,
        groupLayout: singleGroupLayout("g-main"),
        groupOf: {},
        groupSelection: { "g-main": tab.id },
        tileByGroup: {},
        groupViews: {},
      })
      const draft: PromptDraft = {
        blocks: [{ type: "text", text: "send me once" }],
        displayText: "send me once",
      }
      testState.refusedForSource.mockReturnValue(sourceRefused)
      testState.send.mockRejectedValueOnce(new Error("Could not send"))
      render(<ConversationDetailPanel />)
      await act(async () => {
        await testState.post!(draft)
      })
      expect(testState.send).toHaveBeenCalledTimes(1)
      const pending = selectUnsent(useUnsentPromptsStore.getState(), 42)
      if (sourceRefused) {
        expect(testState.inject).toEqual({ handBack: draft.blocks })
        expect(pending).toHaveLength(0)
      } else {
        expect(testState.inject).toBeNull()
        expect(pending).toHaveLength(1)
        expect(pending[0].draft).toEqual(draft)
      }
    }
  )

  it("auto-attaches an active visible tab with attachOnly when attention reports permission or status becomes in_progress", () => {
    const tab = makeTab("tab-perm", 42)
    testState.connections.set(
      tab.id,
      createMockConnection(tab.id, { status: "disconnected" })
    )
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [
        {
          id: 42,
          folder_id: 1,
          agent_type: "claude_code",
          external_id: "ext-42",
          title: "Needs approval",
          status: "completed",
          message_count: 1,
          created_at: "2026-12-20T00:00:00.000Z",
          updated_at: "2026-12-20T00:00:00.000Z",
          title_locked: false,
        } as never,
      ],
    })
    useTabStore.setState({
      rawTabs: [tab],
      tabs: [tab],
      activeTabId: "tab-perm",
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": "tab-perm" },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)
    testState.connect.mockClear()

    act(() => {
      testState.attention = new Map([[42, "permission"]])
      for (const listener of testState.attentionListeners) listener()
    })
    expect(testState.connect).toHaveBeenCalledWith(
      "claude_code",
      "/repo",
      "sess-tab-perm",
      42,
      undefined,
      { attachOnly: true }
    )

    testState.connect.mockClear()
    act(() => {
      testState.attention = new Map()
      for (const listener of testState.attentionListeners) listener()
    })
    act(() => {
      useAppWorkspaceStore.setState({
        conversations: [
          {
            id: 42,
            folder_id: 1,
            agent_type: "claude_code",
            external_id: "ext-42",
            title: "Running remotely",
            status: "in_progress",
            message_count: 1,
            created_at: "2026-12-20T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z",
            title_locked: false,
          } as never,
        ],
      })
    })
    expect(testState.connect).toHaveBeenCalledWith(
      "claude_code",
      "/repo",
      "sess-tab-perm",
      42,
      undefined,
      { attachOnly: true }
    )
  })

  it("shows a viewer prompt once across a mid-turn detail refetch", () => {
    const tab = makeTab("tab-live-msg", 271)
    testState.connections.set(
      tab.id,
      createMockConnection(tab.id, {
        status: "prompting",
        pendingUserMessage: {
          messageId: "msg-271",
          blocks: [{ type: "text", text: "from #271" }],
        },
      })
    )
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: [tab],
      tabs: [tab],
      activeTabId: tab.id,
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": tab.id },
      tileByGroup: {},
      groupViews: {},
    })

    const showPrompt = () =>
      useConversationRuntimeStore.getState().actions.setTranscript(
        271,
        transcriptFromSnapshot(
          {
            seq: 1,
            session: {},
            items: [
              {
                type: "user_message",
                id: "item-271",
                op_id: "msg-271",
                source: "prompt",
                status: "completed",
                content: [{ type: "text", text: "from #271" }],
              },
            ],
          },
          "conn-tab-live-msg"
        )
      )
    showPrompt()
    render(<ConversationDetailPanel />)
    const onscreen = () =>
      selectTimelineView(useConversationRuntimeStore.getState(), 271).flatMap(
        (turn) =>
          turn.items.filter(
            (item) => item.type === "user_message" && item.op_id === "msg-271"
          )
      )
    expect(onscreen()).toHaveLength(1)
    // Supplementary row details must not own or replace a live transcript.
    act(() => {
      const prev = useConversationRuntimeStore
        .getState()
        .byConversationId.get(271)
      if (!prev) throw new Error("expected runtime session 271")
      const nextDetail = {
        summary: {
          id: 271,
          folder_id: 1,
          agent_type: "claude_code",
          external_id: "sess-tab-live-msg",
          status: "in_progress",
        },
        turns: [],
      } as unknown as DbConversationDetail
      useConversationRuntimeStore.setState({
        byConversationId: new Map([
          [271, { ...prev, optimisticTurns: [], detail: nextDetail }],
        ]),
      })
      setTestDetailOverride(271, nextDetail)
    })

    expect(onscreen()).toHaveLength(1)
    testState.detailOverrides.delete(271)
  })

  it("auto-attaches an unfocused visible split pane via attachOnly when its conversation becomes in_progress", () => {
    const leftTab = makeTab("tab-left", 101)
    const rightTab = makeTab("tab-right", 271)
    testState.connections.set(
      leftTab.id,
      createMockConnection(leftTab.id, { status: "connected" })
    )
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [
        {
          id: 271,
          folder_id: 1,
          agent_type: "claude_code",
          external_id: "ext-271",
          status: "pending_review",
        } as never,
      ],
    })
    useTabStore.setState({
      rawTabs: [leftTab, rightTab],
      tabs: [leftTab, rightTab],
      activeTabId: leftTab.id,
      groupLayout: splitGroup(
        singleGroupLayout("g-left"),
        "g-left",
        "right",
        "g-right"
      ),
      groupOf: { [leftTab.id]: "g-left", [rightTab.id]: "g-right" },
      groupSelection: { "g-left": leftTab.id, "g-right": rightTab.id },
      tileByGroup: {},
      groupViews: {},
    })

    render(<ConversationDetailPanel />)
    expect(testState.connect).not.toHaveBeenCalledWith(
      "claude_code",
      "/repo",
      undefined,
      271,
      undefined,
      { attachOnly: true }
    )

    act(() => {
      useAppWorkspaceStore.setState({
        conversations: [
          {
            id: 271,
            folder_id: 1,
            agent_type: "claude_code",
            external_id: "ext-271",
            status: "in_progress",
          } as never,
        ],
      })
    })

    expect(testState.connect).toHaveBeenCalledWith(
      "claude_code",
      "/repo",
      "sess-tab-right",
      271,
      undefined,
      { attachOnly: true }
    )
  })

  // Live and history now both use a TranscriptSnapshot. A connection that
  // disappears may be followed by a cold re-open; a lost send stays visible
  // only while its dispatch isn't in that new snapshot.
  it.each(["reconnect", "reopen", "recovery"] as const)(
    "keeps one copy of an admitted round after %s",
    async (trigger) => {
      const cid = 280
      const tab = makeTab("tab-round", cid, "antigravity")
      setTestConnection(
        tab.id,
        createMockConnection(tab.id, {
          agentType: "antigravity",
          status: "connected",
        })
      )
      useAppWorkspaceStore.setState({
        folders: [{ id: 1, name: "repo", path: "/repo" } as never],
        allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
        conversations: [],
      })
      useTabStore.setState({
        rawTabs: [tab],
        tabs: [tab],
        activeTabId: tab.id,
        groupLayout: singleGroupLayout("g-main"),
        groupOf: {},
        groupSelection: { "g-main": tab.id },
        tileByGroup: {},
        groupViews: {},
      })
      const actions = useConversationRuntimeStore.getState().actions
      actions.appendOptimisticTurn(
        cid,
        {
          id: "opt-1",
          timestamp: "2026-12-23T17:00:00Z",
          blocks: [{ type: "text", text: "second question" }],
          role: "user",
        },
        "token"
      )
      render(<ConversationDetailPanel />)
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(cid)
          ?.syncState
      ).toBe("awaiting_persist")
      await act(async () => {
        if (trigger === "reconnect")
          for (const cb of testState.reconnectCallbacks) cb()
        else if (trigger === "reopen") setTestConnection(tab.id, undefined)
        else
          setTestConnection(
            tab.id,
            createMockConnection(tab.id, { status: "disconnected" })
          )
        const copy = transcriptFromSnapshot(
          {
            seq: 5,
            session: {},
            turns: [{ turn_id: "t", attempt: 1, stop_reason: "end_turn" }],
            items: [
              {
                id: "agy-2-user",
                type: "user_message",
                source: "prompt",
                status: "completed",
                content: [{ type: "text", text: "second question" }],
                op_id: "opt-1",
              },
              {
                id: "agy-1",
                type: "assistant_text",
                status: "completed",
                text: "second answer",
              },
            ],
          },
          trigger === "reconnect" ? "conn-tab-round" : null
        )
        actions.setTranscript(cid, copy)
      })
      const state = useConversationRuntimeStore.getState()
      expect(state.byConversationId.get(cid)?.optimisticTurns).toEqual([])
      expect(state.byConversationId.get(cid)?.syncState).toBe("idle")
      expect(
        selectTimelineView(state, cid).flatMap((view) =>
          view.items.map((item) => item.id)
        )
      ).toEqual(["agy-2-user", "agy-1"])
    }
  )
})

describe("ConversationTabView welcome layout (desktop vs mobileUi)", () => {
  beforeEach(resetAll)
  afterEach(() => {
    useTabStore.setState({ draftRetargetRequests: [] })
    resetAll()
  })

  function setupDraftTab(
    draftRetargetRequests: { tabId: string }[] = [],
    chat = false
  ) {
    const draftTab = {
      ...makeTab("tab-draft", null),
      ...(chat ? { isChat: true, folderId: 0 } : {}),
    }
    testState.connections.set(
      "tab-draft",
      createMockConnection("tab-draft", { status: "connected" })
    )
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo", path: "/repo" } as never],
      allFolders: [{ id: 1, name: "repo", path: "/repo" } as never],
      conversations: [],
    })
    useTabStore.setState({
      rawTabs: [draftTab],
      tabs: [draftTab],
      activeTabId: draftTab.id,
      groupLayout: singleGroupLayout("g-main"),
      groupOf: {},
      groupSelection: { "g-main": draftTab.id },
      tileByGroup: {},
      groupViews: {},
      draftRetargetRequests: draftRetargetRequests as never,
    })
    return draftTab
  }

  function renderDraft(mobile: boolean) {
    const view = (
      <ConversationTabView
        tabId="tab-draft"
        conversationId={null}
        agentType="claude_code"
        workingDir="/repo"
        isActive
        showActiveFlow={false}
        reloadSignal={0}
        groupId="g-main"
        isVisible
      />
    )
    return render(mobile ? <MobileUiProvider>{view}</MobileUiProvider> : view)
  }

  it.each([
    ["folder", false],
    ["chat", false],
    ["folder", true],
    ["chat", true],
  ] as const)(
    "recovers the first %s message after storage refuses the target (closed before creation: %s)",
    async (kind, closeEarly) => {
      // Isolate this synthetic backend from earlier failed-send fixtures.
      const conversationId = 640042
      const before = new Set(Object.keys(localStorage))
      const draft: PromptDraft = {
        blocks: [{ type: "text", text: "keep first message" }],
        displayText: "keep first message",
      }
      const tab = setupDraftTab([], kind === "chat")
      const folder = { id: 2, name: "chat", path: "/repo", kind: "chat" }
      let finishCreation!: () => void
      const creating = new Promise<void>((resolve) => {
        finishCreation = resolve
      })
      testState.create.mockImplementationOnce(async () => {
        await creating
        return conversationId
      })
      testState.createChat.mockImplementationOnce(async () => {
        await creating
        return { conversationId, folderId: folder.id, folder }
      })
      testState.send.mockRejectedValueOnce(new Error("transport refused"))
      const { unmount } = renderDraft(false)
      const sourcePrefix = "codeg:queue:local:draft:" + tab.id + ":"
      const set = Storage.prototype.setItem
      const blocked = vi.fn()
      const writes = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (
          this: Storage,
          key: string,
          value: string
        ) {
          if (key.startsWith(`codeg:queue:local:${conversationId}:`)) {
            blocked()
            throw new DOMException("full", "QuotaExceededError")
          }
          return set.call(this, key, value)
        })
      try {
        act(() => {
          testState.post!(draft)
        })
        expect(
          kind === "chat" ? testState.createChat : testState.create
        ).toHaveBeenCalledTimes(1)
        const source = Object.keys(localStorage).find((key) =>
          key.startsWith(sourcePrefix)
        )!
        const saved = localStorage.getItem(source)
        expect(saved).toContain(draft.displayText)
        const opId = JSON.parse(saved!).rows[0].opId
        if (closeEarly) unmount()
        await act(async () => {
          finishCreation()
        })
        await waitFor(() =>
          expect(testState.releaseFirstSend).toHaveBeenCalledTimes(1)
        )
        expect(testState.send).toHaveBeenCalledTimes(closeEarly ? 0 : 1)
        expect(blocked).toHaveBeenCalled()
        if (!closeEarly) unmount()
        expect(localStorage.getItem(source)).toBe(saved)

        // Reopen with no in-memory state. A copy still in the draft bucket
        // must also be discoverable by its new conversation, exactly once.
        resetUnsentPrompts()
        await adoptLeftPrompts(conversationId)
        expect(
          selectUnsent(useUnsentPromptsStore.getState(), conversationId)
        ).toMatchObject([{ opId, draft }])
        await adoptLeftPrompts(`draft:${tab.id}`)
        expect(
          selectUnsent(useUnsentPromptsStore.getState(), `draft:${tab.id}`)
        ).toEqual([])
      } finally {
        writes.mockRestore()
        for (const key of Object.keys(localStorage)) {
          if (!before.has(key)) localStorage.removeItem(key)
        }
      }
    }
  )

  it("keeps the inline welcome composer and tip on desktop", () => {
    setupDraftTab()
    renderDraft(false)

    expect(screen.getByTestId("shell-tab-draft")).toHaveAttribute(
      "data-hide-input",
      "true"
    )
    expect(screen.getByTestId("inline-chat-input")).toBeInTheDocument()
    expect(screen.getByText("greeting")).toBeInTheDocument()
    expect(screen.getByText(/^tips\./)).toBeInTheDocument()
  })

  it("docks the welcome composer at the bottom and omits the tip on mobile", () => {
    setupDraftTab()
    renderDraft(true)

    expect(screen.getByTestId("shell-tab-draft")).toHaveAttribute(
      "data-hide-input",
      "false"
    )
    expect(screen.queryByTestId("inline-chat-input")).toBeNull()
    expect(screen.getByText("greeting")).toBeInTheDocument()
    expect(screen.queryByText(/^tips\./)).toBeNull()
  })

  it("reports connecting status on the docked mobile composer while retargeting", () => {
    setupDraftTab([{ tabId: "tab-draft" }])
    renderDraft(true)

    expect(screen.getByTestId("shell-tab-draft")).toHaveAttribute(
      "data-status",
      "connecting"
    )
  })
})
