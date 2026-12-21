import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CanvasNode, DbConversationSummary } from "@/lib/types"
import { useCanvasStore } from "@/stores/canvas-store"

const surface = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => null,
}))

vi.mock("@/components/conversations/conversation-status-dot", () => ({
  ConversationStatusDot: () => null,
}))

vi.mock("@/lib/conversation-unchecked-attendance", () => ({
  observeCanvasSurfaceViewport: () => () => {},
}))

vi.mock("../canvas-conversation-surface", () => ({
  CanvasConversationSurface: (props: Record<string, unknown>) => {
    surface.props = props
    return null
  },
}))

vi.mock("./card-frame", () => ({
  CARD_HEADER_BUTTON_CLASS: "",
  CardFrame: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))

vi.mock("../canvas-view-context", () => ({
  useCanvasView: () => ({
    setCardDetail: vi.fn(),
    endNodeResize: vi.fn(),
    contextKeyForPin: (pinDbId: number) => `canvas-node-${pinDbId}`,
    liveSurfaces: new Set(["canvas-node-17"]),
    activateSurface: vi.fn(),
    saveSelectionAsNote: vi.fn(),
  }),
}))

import {
  ConversationDetailNode,
  type ConversationDetailFlowNode,
} from "./conversation-detail-node"

function pinnedNode(id: number): CanvasNode {
  return {
    id,
    board_id: 1,
    kind: "conversation",
    conversation_id: 99,
    title: "Pinned chat",
    text: null,
    path: null,
    color: null,
    x: 0,
    y: 0,
    width: 480,
    height: 360,
    z_index: 0,
    collapsed: false,
    grid_cols: null,
    grid_rows: null,
    members: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  } as unknown as CanvasNode
}

const conversation = {
  id: 99,
  folder_id: 1,
  agent_type: "codex",
  title: "Pinned chat",
  status: "completed",
} as unknown as DbConversationSummary

describe("ConversationDetailNode queue retention", () => {
  beforeEach(() => {
    surface.props = null
    useCanvasStore.setState({ nodes: new Map([[17, pinnedNode(17)]]) })
  })

  afterEach(() => {
    cleanup()
    useCanvasStore.getState().reset()
  })

  it("retains queued messages while the pinned card remains in the canvas store", () => {
    render(
      <ConversationDetailNode
        {...({
          id: "conv-17",
          type: "conversationDetail",
          selected: false,
          data: { pinDbId: 17, conversation, color: null },
        } as unknown as Parameters<typeof ConversationDetailNode>[0] & {
          data: ConversationDetailFlowNode["data"]
        })}
      />
    )

    const retain = surface.props?.retainQueueOnUnmount as () => boolean
    expect(typeof retain).toBe("function")
    expect(retain()).toBe(true)

    const next = new Map(useCanvasStore.getState().nodes)
    next.delete(17)
    useCanvasStore.setState({ nodes: next })
    expect(retain()).toBe(false)
  })
})
