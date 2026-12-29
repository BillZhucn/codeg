/**
 * Optional, real-clock jsdom probe. The tab action, Canvas draft, ask drawer,
 * connection lifecycle, message queue and timeline are production code. The
 * editor and transcript are reduced to buttons and text, and the agent and
 * database answer in memory. No network, model, layout or paint is timed.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useLayoutEffect, useMemo, useState, type ReactNode } from "react"
import { expect, it, vi } from "vitest"
import type { LiveMessage } from "@/contexts/acp-connections-context"
import type { AgentType, PromptDraft } from "@/lib/types"
import { createMessageTurnAdapter } from "@/lib/adapters/ai-elements-adapter"
import { buildActivity } from "@/lib/activity/build-activity"
import { MOCKUP_ADAPTER_TEXT } from "@/lib/activity/__fixtures__/mockup-turn"
import {
  getTimelineTurns,
  resetConversationRuntimeStore,
  selectTimelineTurns,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { resetAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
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
  getCachedSelectors: () => null,
  useConnectionStore: () => ({ getConnection: () => null }),
  useAcpActions: () => ({
    setActiveKey: noop,
    releaseActiveKey: noop,
    registerLiveSurfaceKeys: noop,
    registerLiveMessageSink: () => noop,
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
  listConversationSummaries: async () => [],
  listAllConversations: async () => [],
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async () => noop,
  onTransportReconnect: () => noop,
}))
vi.mock("@/hooks/use-feedback-enabled", () => ({
  useFeedbackEnabled: () => false,
}))
vi.mock("@/lib/extensions/experimental", () => ({
  useExtensionsEnabled: () => false,
}))
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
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
    selectTimelineTurns(s, conversationId)
  )
  const [adapter] = useState(createMessageTurnAdapter)
  const live = new Set<number>()
  turns.forEach((item, i) => {
    if (item.phase === "streaming") live.add(i)
  })
  const messages = adapter.adapt(
    turns.map((item) => item.turn),
    MOCKUP_ADAPTER_TEXT,
    live
  )
  return (
    <section>
      {messages.map((turn, i) => (
        <p
          key={turn.id}
          data-turn={turn.id}
          data-tools={
            turn.role === "assistant"
              ? buildActivity(turn.content, { isStreaming: live.has(i) }).steps
                  .length
              : undefined
          }
          ref={(node) => {
            if (node && turn.role === "user" && !trace.mounted.has(turn.id)) {
              trace.mounted.set(turn.id, performance.now())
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
  const tools = ids.map((id) =>
    Array.from({ length: 16 }, (_, n): LiveMessage["content"][number] => ({
      type: "tool_call",
      info: {
        tool_call_id: `call-${id}-${n}`,
        title: "Test",
        kind: "execute",
        status: "completed",
        content: "passed\n".repeat(256),
        raw_input: '{"command":"pnpm test"}',
        raw_output_chunks: [],
        raw_output_total_bytes: 0,
        locations: null,
        meta: { claudeCode: { toolName: "Bash" } },
        images: [],
      },
    }))
  )
  const frames = Array.from({ length: 4 }, (_, sequence) =>
    ids.map(
      (id, i): LiveMessage => ({
        id: `stream-${id}`,
        role: "assistant",
        startedAt: 1700000000000,
        content: [...tools[i], { type: "text", text: `end-${sequence}` }],
      })
    )
  )
  const { setLiveMessage } = useConversationRuntimeStore.getState().actions
  return (sequence: number) =>
    ids.forEach((id, i) => setLiveMessage(id, frames[sequence][i], true))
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
    const adapters = ids.map(() => createMessageTurnAdapter())
    const read = (id: number, i: number) => {
      const turns = getTimelineTurns(id).map((item) => item.turn)
      const [message] = adapters[i].adapt(
        turns,
        MOCKUP_ADAPTER_TEXT,
        new Set([0])
      )
      return {
        block: turns[0].blocks[0],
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
    const { AskConversationDrawer } = await import("./ask-conversation-drawer")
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
                useAskConversationDrawerStore.getState().openNew({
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
          {ask ? <AskConversationDrawer /> : <OpenTab />}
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
          expect(getTimelineTurns(i).at(-1)?.turn.blocks.at(-1)).toMatchObject({
            type: "text",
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
        useAskConversationDrawerStore.getState().close()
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
