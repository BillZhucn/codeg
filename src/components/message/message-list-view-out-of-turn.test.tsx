import { act, cleanup, render } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  fixtureTranscript,
  userItem,
  replyItem,
  runtimeSession,
  seedRuntimeSessions,
  applyFixtureEvents,
} from "./__fixtures__/runtime-session"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import type { ThreadRenderItem } from "./message-list-view"

const { stableT, rendered } = vi.hoisted(() => ({
  stableT: (key: string) => key,
  rendered: {
    rows: [] as { key: string; item: ThreadRenderItem }[],
  },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => stableT,
  useLocale: () => "en",
}))
vi.mock("@/stores/personal-agent-roster-store", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/stores/personal-agent-roster-store")
  >()),
  useRoster: () => null,
}))
vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
  getFolderConversationOutline: vi.fn(() => new Promise(() => {})),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
}))
vi.mock("@/components/message/virtualized-message-thread", () => ({
  VirtualizedMessageThread: ({
    items,
    getItemKey,
  }: {
    items: ThreadRenderItem[]
    getItemKey: (item: ThreadRenderItem, index: number) => string
  }) => {
    rendered.rows = items.map((item, index) => ({
      key: getItemKey(item, index),
      item,
    }))
    return null
  },
}))
vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageThreadScrollButton: () => null,
}))
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollToBottom: () => {} }),
}))
vi.mock("@/components/chat/agent-plan-overlay", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/chat/agent-plan-overlay")
  >()),
  AgentPlanOverlay: () => null,
}))
vi.mock("@/components/chat/sub-agent-overlay", () => ({
  SubAgentOverlay: () => null,
}))
vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/message/selection-action-bubble", () => ({
  SelectionActionBubble: () => null,
}))
vi.mock("@/components/message/use-transcript-known-invocations", () => ({
  useTranscriptKnownInvocations: () => null,
}))
vi.mock("@/hooks/use-model-labels", () => ({
  useModelLabels: () => (id: string | null | undefined) => id ?? null,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useChatAnimationsEnabled: () => false,
}))
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))

import { MessageListView } from "./message-list-view"
function renderedTurnIds(): string[] {
  return rendered.rows.flatMap((row) =>
    row.item.kind === "turn" ? row.item.sourceTurns.map((t) => t.id) : []
  )
}
function renderedText(): string[] {
  return rendered.rows.flatMap(({ item }) =>
    item.kind === "turn"
      ? item.group.parts.flatMap((part) =>
          part.type === "text" ? [part.text] : []
        )
      : []
  )
}
const CID = 41
const first = [
  userItem("u1", "t1", "First"),
  replyItem("a1", "t1", "Done", "completed"),
]
const initial = [
  { turn_id: "t1", attempt: 1, stop_reason: "end_turn" as const },
]
beforeEach(() => {
  resetConversationRuntimeStore()
  rendered.rows = []
  seedRuntimeSessions(
    runtimeSession(CID, { transcript: fixtureTranscript(initial, first) })
  )
})
afterEach(() => {
  cleanup()
  resetConversationRuntimeStore()
})
function showThread() {
  render(
    <MessageListView
      conversationId={CID}
      agentType="antigravity"
      imageRoot={null}
      availableCommands={[]}
      connStatus="connected"
    />
  )
}
describe("out-of-turn background activity on the shared transcript", () => {
  it("shows a background answer only once after refreshing a snapshot", () => {
    showThread()
    const background = replyItem("bg", "t1", "Workflow done", "completed")
    act(() =>
      applyFixtureEvents(CID, { type: "item.upsert", item: background })
    )
    expect(renderedTurnIds()).toEqual(["u1", "a1"])
    expect(renderedText()).toEqual(["First", "Done", "Workflow done"])
    act(() =>
      useConversationRuntimeStore
        .getState()
        .actions.setTranscript(
          CID,
          fixtureTranscript(initial, [...first, background])
        )
    )
    expect(renderedTurnIds()).toEqual(["u1", "a1"])
    expect(renderedText()).toEqual(["First", "Done", "Workflow done"])
  })
  it("keeps the newer reply streaming after a previous workflow is updated", () => {
    const background = replyItem("bg", "t1", "Workflow starting", "in_progress")
    seedRuntimeSessions(
      runtimeSession(CID, {
        transcript: fixtureTranscript(
          [...initial, { turn_id: "t2", attempt: 1 }],
          [
            ...first,
            background,
            userItem("u2", "t2", "New message"),
            replyItem("a2", "t2", "Streaming"),
          ]
        ),
      })
    )
    showThread()
    act(() =>
      applyFixtureEvents(CID, {
        type: "item.upsert",
        item: replyItem("bg", "t1", "Workflow finished", "completed"),
      })
    )
    expect(renderedTurnIds()).toEqual(["u1", "a1", "u2", "a2"])
    expect(renderedText()).toEqual([
      "First",
      "Done",
      "Workflow finished",
      "New message",
      "Streaming",
    ])
    expect(rendered.rows[rendered.rows.length - 1]?.item).toMatchObject({
      kind: "turn",
      phase: "streaming",
    })
  })
})
