import { act, fireEvent, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, it, expect, vi } from "vitest"
import type {
  ConnectionState,
  LiveContentBlock,
} from "@/contexts/acp-connections-context"
import type { DbConversationSummary } from "@/lib/types"
import messages from "@/i18n/messages/en.json"
import { SessionMatrixRow } from "./session-matrix-row"
import { connectionPhase, sessionPhase } from "./session-matrix-phase"
import { createMatrixMotion } from "./session-matrix-icon"
import { markers, tracks } from "./session-matrix-frames"

const store = vi.hoisted(() => ({
  getConnection: vi.fn<(key: string) => ConnectionState | undefined>(),
  subscribeKey: vi.fn<(key: string, listener: () => void) => () => void>(
    () => () => {}
  ),
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useOptionalConnectionStore: () => store,
}))
vi.mock("@/contexts/delegation-context", () => ({
  useOptionalDelegation: () => ({
    findByChildConversationId: (id: number) =>
      id === 8 ? { childConnectionId: "child" } : undefined,
  }),
}))

function live(content: LiveContentBlock[] = []): ConnectionState {
  return {
    status: "prompting",
    delegatedChildren: [],
    backgroundTasks: [],
    liveMessage: { content, id: "turn", startedAt: 1, role: "assistant" },
  } as unknown as ConnectionState
}
const tool = (status: string) =>
  ({ type: "tool_call", info: { status } }) as LiveContentBlock
const writing: LiveContentBlock = { type: "text", text: "response" }
const thinking: LiveContentBlock = { type: "thinking", text: "reasoning" }
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("session matrix", () => {
  it("keeps static marks and every sampled frame on exactly 49 cells without a grey floor", () => {
    const frames = [
      ...Object.values(markers),
      ...Object.values(tracks).flatMap((t) => [t.poster, ...t.frames]),
    ]
    for (const mask of Object.values(markers)) expect(mask).toContain("0")
    // A moving scan can briefly illuminate all cells. A zero stays transparent.
    for (const frame of frames) {
      expect(frame).toMatch(/^[0-9a-f]{49}$/)
      expect(frame).not.toMatch(/^0+$/)
    }
  })

  it("never mistakes unchecked, cancelled, or blocked sessions for active phases", () => {
    expect(sessionPhase("in_progress", true, true)).toBe("wait")
    expect(sessionPhase("in_progress", false, true)).toBe("running")
    expect(sessionPhase("pending_review", false, true)).toBe("unread")
    expect(sessionPhase("pending_review", false, false)).toBe("review")
    expect(sessionPhase("completed", false, false)).toBe("done")
    expect(sessionPhase("cancelled", false, true)).toBe("failed")
    expect(sessionPhase("cancelled", false, false)).toBe("cancel")
  })

  it("reads the current ACP phase, including background work, without reusing old tokens", () => {
    expect(connectionPhase(live([thinking]))).toBe("think")
    expect(connectionPhase(live([thinking, writing]))).toBe("write")
    expect(connectionPhase(live([writing, tool("completed")]))).toBeNull()
    expect(connectionPhase(live([tool("pending"), tool("failed")]))).toBe(
      "tool"
    )
    expect(
      connectionPhase(
        live([{ type: "text", text: "child", parentToolUseId: "call" }])
      )
    ).toBe("team")
    expect(
      connectionPhase({ ...live([writing]), delegatedChildren: ["worker"] })
    ).toBe("team")
    expect(
      connectionPhase({ ...live([writing]), status: "connected" })
    ).toBeNull()
    expect(
      connectionPhase({
        ...live(),
        status: "connected",
        backgroundTasks: [{ kind: "shell", task_id: "sh", started_at_ms: 1 }],
      })
    ).toBe("tool")
    expect(
      connectionPhase({
        ...live(),
        backgroundTasks: [{ kind: "agent", task_id: "a", started_at_ms: 1 }],
      })
    ).toBe("team")
    expect(
      connectionPhase({ ...live([thinking]), status: "disconnected" })
    ).toBeNull()
    expect(connectionPhase()).toBeNull()
  })

  const select = vi.fn()
  const expand = vi.fn()
  const motion = createMatrixMotion()
  function view(child = false, blocked = false) {
    const conversation = {
      id: child ? 8 : 7,
      parent_id: child ? 7 : null,
      title: "Matrix",
      agent_type: "codex",
      status: "in_progress",
      child_count: 3,
    } as DbConversationSummary
    return (
      <NextIntlClientProvider locale="en" messages={messages}>
        <SessionMatrixRow
          conversation={conversation}
          isSelected={false}
          unchecked={false}
          expanded={false}
          depth={child ? 2 : 0}
          previousDepth={0}
          nextDepth={1}
          waitingChildren={1}
          runningChildren={0}
          unreadChildren={2}
          connectionKey={child ? undefined : "draft-key"}
          motion={motion}
          awaiting={blocked ? "permission" : null}
          onToggleExpand={expand}
          onClick={select}
          onDoubleClick={vi.fn()}
          time="2m"
          tags={null}
          source={null}
          actions={null}
        />
      </NextIntlClientProvider>
    )
  }

  it("uses the tab key and changes a running icon in place, releasing the subscription when blocked", () => {
    const off = vi.fn()
    store.subscribeKey.mockReturnValue(off)
    store.getConnection.mockReturnValue(live([thinking]))
    const ui = render(view())
    const phase = () =>
      ui.container
        .querySelector("[data-matrix-icon]")
        ?.getAttribute("data-matrix-icon")
    expect(phase()).toBe("think")
    expect(store.subscribeKey).toHaveBeenCalledWith(
      "draft-key",
      expect.any(Function)
    )
    store.getConnection.mockReturnValue(live([writing]))
    act(() => store.subscribeKey.mock.calls[0][1]())
    expect(phase()).toBe("write")
    const button = ui.container.querySelector<HTMLButtonElement>(
      "[data-conversation-id]"
    )!
    button.focus()
    ui.rerender(view(false, true))
    expect(document.activeElement).toBe(button)
    expect(phase()).toBe("wait")
    expect(button.querySelectorAll("circle")).toHaveLength(
      [...markers.wait].filter((x) => x !== "0").length
    )
    expect(button.querySelectorAll('circle[opacity="0"]')).toHaveLength(0)
    expect(off).toHaveBeenCalled()
  })

  it("keeps every child guide and exposes a collapsed alert separately from the row action", () => {
    store.getConnection.mockImplementation((key) =>
      key === "child" ? live([tool("in_progress")]) : undefined
    )
    const ui = render(view(true))
    expect(
      ui.container.querySelector('[data-matrix-icon="tool"]')
    ).not.toBeNull()
    expect(
      ui.container.querySelectorAll("[data-subsession-rail]")
    ).toHaveLength(2)
    expect(ui.container.querySelector('[data-notice="wait"]')).not.toBeNull()
    fireEvent.click(ui.container.querySelector("[aria-expanded]")!)
    expect(expand).toHaveBeenCalledWith(8)
    expect(select).not.toHaveBeenCalled()
    fireEvent.click(ui.container.querySelector("[data-conversation-id]")!)
    expect(select).toHaveBeenCalledOnce()
  })
})
