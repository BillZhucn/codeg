/**
 * Optional, real-clock jsdom probe. The tab action, Canvas draft, ask panel,
 * connection lifecycle, message queue and timeline are production code. The
 * editor and transcript are reduced to buttons and text, and the agent and
 * database answer in memory. No network, model, layout or paint is timed.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useLayoutEffect, useMemo, useState, type ReactNode } from "react"
import { expect, it, vi } from "vitest"
import type { Item } from "@/lib/agent-contract"
import type { AgentType, PromptDraft } from "@/lib/types"
import { createTimelineAdapter } from "@/lib/adapters/ai-elements-adapter"
import { buildActivity } from "@/lib/activity/build-activity"
import { MOCKUP_ADAPTER_TEXT } from "@/lib/activity/__fixtures__/mockup-turn"
import {
  transcriptFromSnapshot,
  resetConversationRuntimeStore,
  selectTimelineView,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { resetAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAskConversationStore } from "@/stores/ask-conversation-store"
import { resetTabStore, useTabStore } from "@/stores/tab-store"

const agents = ["codex", "claude_code", "antigravity"] as const
const noop = () => {}
const resolve = async () => {}
const workDir = "/bench"
const folder = 7
const parent = 13
const created = 42
const draft: PromptDraft = {
  blocks: [{ type: "text", text: "First question" }],
  displayText: "First question",
}
const followUp: PromptDraft = {
  blocks: [{ type: "text", text: "Second question" }],
  displayText: "Second question",
}

type SendOptions = {
  conversationId: number
  clientMessageId: string
  folderId: number
  onDispatch: () => void
}
type Send = {
  id: string
  text: PromptDraft["blocks"]
  row: number
  folder: number
}
type Trace = {
  opened: number
  ready: number
  connected: AgentType[]
  rows: unknown[][]
  calls: Send[]
  dispatch: number[]
  mounted: Map<string, number>
}
let trace: Trace

// A disconnected adapter taking one microtask to acknowledge connect. Only
// the actual lifecycle hook can move it through the readiness gate.
function useBenchConnection() {
  const [agent, setAgent] = useState<AgentType | null>(null)
  const callbacks = useMemo(
    () => ({
      connect: async (target: AgentType) => {
        trace.connected.push(target)
        await Promise.resolve()
        setAgent(target)
      },
      disconnect: resolve,
      setMode: resolve,
      setConfigOption: resolve,
      cancel: resolve,
      respondPermission: resolve,
      setComposerMode: async () => true,
      beginFirstSend: () => 1,
      releaseFirstSend: noop,
      sendPrompt: async (text: PromptDraft["blocks"], opts: SendOptions) => {
        trace.dispatch.push(performance.now())
        opts.onDispatch()
        trace.calls.push({
          id: opts.clientMessageId,
          row: opts.conversationId,
          folder: opts.folderId,
          text,
        })
        return true
      },
    }),
    []
  )
  return {
    ...callbacks,
    agentType: agent,
    status: agent ? "connected" : null,
    sessionId: agent && `${agent}-session`,
    connectionId: agent && `${agent}-connection`,
    connectedWorkingDir: agent && workDir,
    selectorsReady: Boolean(agent),
    configOptions: null,
    modes: null,
    isViewer: false,
    availableCommands: [],
    steeredMessageIds: [],
    backgroundTasks: [],
    asyncTasks: [],
    delegatedChildren: [],
    backgroundOutstanding: 0,
  }
}

vi.mock("@/hooks/use-connection", () => ({ useConnection: useBenchConnection }))
vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => ({ addTask: noop, updateTask: noop, removeTask: noop }),
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpEvent: () => {},
  useOptionalConnectionStore: () => null,
  useConnectionStore: () => ({
    getConnection: () => null,
    getConnectPending: () => undefined,
    getActiveKey: () => null,
    subscribeKey: () => noop,
    getAttention: () => new Map(),
    subscribeAttention: () => noop,
  }),
  useAcpActions: () => ({
    setActiveKey: noop,
    releaseActiveKey: noop,
    registerLiveSurfaceKeys: noop,
    bindTranscriptView: () => noop,
    touchActivity: noop,
  }),
}))
vi.mock("@/hooks/use-acp-agents", () => ({
  isAgentReadyForDraftLaunch: () => true,
  useAcpAgents: () => ({
    fresh: true,
    agents: agents.map((agent_type) => ({
      agent_type,
      enabled: true,
      available: true,
      installed_version: "1",
    })),
  }),
}))
vi.mock("@/lib/api", () => ({
  createConversation: async (...args: unknown[]) => {
    trace.rows.push(args)
    return created
  },
  createAskConversation: async (...args: unknown[]) => {
    trace.rows.push(args)
    return {
      conversationId: created,
      folderId: folder,
      parentConversationId: parent,
    }
  },
  stripUploadedImagePayloads: (blocks: unknown[]) => blocks,
  listConversationSummaries: async () => [],
  listAllConversations: async () => [],
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  subscribe: async () => noop,
  onTransportReconnect: () => noop,
}))
vi.mock("@/hooks/use-feedback-enabled", () => ({
  useFeedbackEnabled: () => false,
}))
vi.mock("@/lib/extensions/experimental", () => ({
  useExtensionsEnabled: () => false,
}))

// This harness has a single ready source and no settings overlay. The
// connection lifecycle, event intake, queue and hibernation remain real.
vi.mock("@/components/chat/source-menu/use-agent-switch", () => ({
  useAgentSwitch: ({ rowAgent }: { rowAgent: AgentType }) => ({
    sessionAgent: rowAgent,
    composerAgent: rowAgent,
    nextAgent: null,
    pending: null,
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
  useSourceRefusal: () => () => {},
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
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/hooks/use-ask-conversations", () => ({
  useLinkedConversations: () => [],
}))
vi.mock("@/hooks/use-session-feedback", () => ({
  useSessionFeedback: () => ({ notes: [], featureEnabled: false }),
}))
vi.mock("@/components/chat/feedback-dialog", () => ({
  FeedbackDialog: () => null,
}))
vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

function Composer({
  children,
  status,
  onSend,
}: {
  children: ReactNode
  status: string | null
  onSend: (prompt: PromptDraft) => void
}) {
  useLayoutEffect(() => {
    if (!trace.opened) trace.opened = performance.now()
    if (!trace.ready && status === "connected") trace.ready = performance.now()
  }, [status])
  return (
    <>
      {children}
      <button
        data-testid="send"
        disabled={status !== "connected"}
        onClick={() => onSend(trace.calls.length ? followUp : draft)}
      >
        Send
      </button>
    </>
  )
}

function Timeline({ conversationId }: { conversationId: number }) {
  const turns = useConversationRuntimeStore((s) =>
    selectTimelineView(s, conversationId)
  )
  const [adapter] = useState(createTimelineAdapter)
  const messages = turns.flatMap((view) =>
    adapter
      .adapt(view, { text: MOCKUP_ADAPTER_TEXT })
      .map((turn) => ({ turn, live: view.live }))
  )
  return (
    <section>
      {messages.map(({ turn, live }) => (
        <p
          key={turn.id}
          data-turn={turn.opId ?? turn.id}
          data-tools={
            turn.role === "assistant"
              ? buildActivity(turn.content, { isStreaming: live }).steps.length
              : undefined
          }
          ref={(node) => {
            const dispatchId = turn.opId ?? turn.id
            if (
              node &&
              turn.role === "user" &&
              !trace.mounted.has(dispatchId)
            ) {
              trace.mounted.set(dispatchId, performance.now())
            }
          }}
        >
          {turn.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("")}
        </p>
      ))}
    </section>
  )
}
vi.mock("@/components/chat/conversation-shell", () => ({
  ConversationShell: Composer,
}))
vi.mock("@/components/message/message-list-view", () => ({
  MessageListView: Timeline,
}))

// Prepare the payloads outside the clock. Each background conversation has
// completed 16 tools and is still receiving its reply one batch at a time.
function workload(ids: number[]) {
  const { setTranscript, applyAgentEvents } =
    useConversationRuntimeStore.getState().actions
  for (const id of ids) {
    const turn_id = `turn-${id}`
    const tools = Array.from(
      { length: 16 },
      (_, n): Item => ({
        type: "tool_call",
        id: `call-${id}-${n}`,
        status: "completed",
        canonical: "shell",
        turn_id,
        name: "Bash",
        title: "Test",
        kind: "execute",
        output: "passed\n".repeat(256),
        input: { command: "pnpm test" },
      })
    )
    setTranscript(
      id,
      transcriptFromSnapshot(
        { seq: 0, session: {}, turns: [{ turn_id, attempt: 1 }], items: tools },
        `stream-${id}`
      )
    )
  }
  const frames = Array.from({ length: 4 }, (_, i) =>
    ids.map(
      (id): Item => ({
        id: `text-${id}`,
        turn_id: `turn-${id}`,
        type: "assistant_text",
        status: "in_progress",
        text: `end-${i}`,
      })
    )
  )
  let seq = 0
  return (sequence: number) => {
    seq++
    ids.forEach((id, i) =>
      applyAgentEvents(id, `stream-${id}`, [
        { seq, event: { type: "item.upsert", item: frames[sequence][i] } },
      ])
    )
  }
}

function summarize(ms: number[]) {
  const values = [...ms].sort((a, b) => a - b)
  const mid = values.length / 2
  return {
    n: values.length,
    medianMs: +(
      (values[Math.floor(mid)] + values[Math.ceil(mid) - 1]) /
      2
    ).toFixed(3),
    p95Ms: +values[Math.ceil(values.length * 0.95) - 1].toFixed(3),
  }
}

const bench = it.runIf(process.env.CODEG_SESSION_BENCH === "1")

// Locate an abrupt loss of reuse without assuming that a wall-clock slowdown
// came from the store, the message adapter or the activity model.
bench("checks reuse across simultaneous streams", () => {
  for (const streams of [5, 8, 9, 10]) {
    const ids = Array.from({ length: streams }, (_, i) => i + 1)
    const frame = workload(ids)
    const adapters = ids.map(() => createTimelineAdapter())
    const read = (id: number, i: number) => {
      const turns = selectTimelineView(
        useConversationRuntimeStore.getState(),
        id
      )
      const [message] = adapters[i].adapt(turns[0], {
        text: MOCKUP_ADAPTER_TEXT,
      })
      return {
        block: turns[0].items[0],
        activity: buildActivity(message.content, { isStreaming: true }),
      }
    }
    const elapsed: number[] = []
    let reusedBlocks = 0
    let reusedSteps = 0
    try {
      frame(0)
      let last = ids.map(read)
      for (let index = 0; index < 24; index++) {
        const start = performance.now()
        frame(1 + (index % 3))
        const current = ids.map(read)
        const ms = performance.now() - start
        if (index >= 4) {
          elapsed.push(ms)
          current.forEach(({ block, activity }, i) => {
            expect(activity.steps).toHaveLength(16)
            if (block === last[i].block) reusedBlocks++
            if (activity.steps[0] === last[i].activity.steps[0]) reusedSteps++
          })
        }
        last = current
      }
      console.log(
        "STREAM_REUSE",
        JSON.stringify({
          streams,
          ...summarize(elapsed),
          checks: streams * elapsed.length,
          reusedBlocks,
          reusedSteps,
        })
      )
    } finally {
      resetConversationRuntimeStore()
    }
  }
})

bench(
  "measures user actions sharing a render batch with active streams",
  async () => {
    const { CanvasConversationSurface } =
      await import("@/components/canvas/canvas-conversation-surface")
    const { PhoneAskDock } = await import("./ask-conversation-panel")
    const { AskPanelSlot } = await import("./ask-panel-slot")
    function OpenTab() {
      const tab = useTabStore((s) => s.rawTabs[0])
      if (!tab) return null
      return (
        <CanvasConversationSurface
          contextKey={tab.id}
          conversationId={null}
          agentType={tab.agentType}
          isActive
          draftTarget={{
            kind: "folder",
            folderId: tab.folderId,
            workingDir: workDir,
          }}
          onConversationCreated={(id) =>
            useTabStore
              .getState()
              .bindConversationTab(tab.id, id, tab.agentType, draft.displayText)
          }
        />
      )
    }

    async function sample(agentType: AgentType, streams: number, ask: boolean) {
      trace = {
        opened: 0,
        ready: 0,
        connected: [],
        rows: [],
        mounted: new Map(),
        calls: [],
        dispatch: [],
      }
      const ids = Array.from({ length: streams }, (_, i) => i + 1)
      const frame = workload(ids)
      frame(0)
      render(
        <>
          {ids.map((id) => (
            <Timeline key={id} conversationId={id} />
          ))}
          <button
            data-testid="open"
            onClick={() => {
              if (ask) {
                useAskConversationStore.getState().openNew({
                  parentConversationId: parent,
                  agentType,
                  folderId: folder,
                  workingDir: workDir,
                  initialSend: { draft, modeId: null },
                })
              } else {
                useTabStore.getState().openNewConversationTab(folder, workDir, {
                  forceAgent: agentType,
                })
              }
            }}
          >
            New
          </button>
          {ask ? (
            <PhoneAskDock parentId={parent} onReveal={noop}>
              <AskPanelSlot />
            </PhoneAskDock>
          ) : (
            <OpenTab />
          )}
        </>
      )
      let sequence = 0
      const click = async (name: string) => {
        const button = screen.getByTestId(name)
        let start = 0
        await act(async () => {
          frame(++sequence)
          // Time the actual click, sharing the render batch with the pending
          // updates. Preparing the live messages is outside this interval.
          start = performance.now()
          fireEvent.click(button)
        })
        return start
      }
      try {
        const open = await click("open")
        // Opening an ask consumes the selection composer's pending draft;
        // a fresh regular conversation waits for a separate send click.
        const first = ask ? open : await click("send")
        const second = await click("send")
        expect(trace.connected).toEqual([agentType])
        expect(trace.rows).toHaveLength(1)
        expect(trace.rows[0].slice(0, ask ? 3 : 2)).toEqual(
          ask ? [parent, folder, agentType] : [folder, agentType]
        )
        expect(trace.calls).toHaveLength(2)
        const ids = [...trace.mounted.keys()]
        expect(ids).toHaveLength(2)
        expect(trace.calls).toEqual(
          [draft, followUp].map((prompt, i) => ({
            id: ids[i],
            text: prompt.blocks,
            row: created,
            folder,
          }))
        )
        expect(
          [...document.querySelectorAll("[data-turn]")]
            .filter((node) => ids.includes(node.getAttribute("data-turn")!))
            .map((node) => node.textContent)
        ).toEqual([draft.displayText, followUp.displayText])
        expect(document.querySelectorAll('[data-tools="16"]')).toHaveLength(
          streams
        )
        for (let i = 1; i <= streams; i++) {
          const views = selectTimelineView(
            useConversationRuntimeStore.getState(),
            i
          )
          const items = views[views.length - 1].items
          expect(items[items.length - 1]).toMatchObject({
            type: "assistant_text",
            text: expect.stringContaining(`end-${sequence}`),
          })
        }
        const times = {
          open: trace.opened - open,
          ready: trace.ready - open,
          firstEcho: trace.mounted.get(ids[0])! - first,
          firstDispatch: trace.dispatch[0] - first,
          nextEcho: trace.mounted.get(ids[1])! - second,
          nextDispatch: trace.dispatch[1] - second,
        }
        for (const t of Object.values(times))
          expect(t).toBeGreaterThanOrEqual(0)
        return times
      } finally {
        cleanup()
        useAskConversationStore.getState().reset()
        resetTabStore()
        resetAppWorkspaceStore()
        resetConversationRuntimeStore()
      }
    }
    for (const agent of agents) {
      for (const streams of [1, 5, 10]) {
        for (const ask of [false, true]) {
          const samples: Awaited<ReturnType<typeof sample>>[] = []
          for (let i = 0; i < 22; i++) {
            const times = await sample(agent, streams, ask)
            if (i >= 2) samples.push(times)
          }
          const metrics = Object.fromEntries(
            Object.keys(samples[0]).map((key) => [
              key,
              summarize(samples.map((s) => s[key as keyof typeof s])),
            ])
          )
          console.log(
            "SESSION_BENCH",
            JSON.stringify({ agent, streams, ask, metrics })
          )
        }
      }
    }
  },
  120000
)
