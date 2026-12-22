import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { StrictMode } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  claimDraftConnection,
  startDraftConnection,
} from "@/stores/draft-connection"

const acpActions = vi.hoisted(() => ({
  setActiveKey: vi.fn(),
  releaseActiveKey: vi.fn(),
  touchActivity: vi.fn(),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => acpActions,
}))

vi.mock("@/contexts/task-context", () => {
  const ctx = {
    addTask: vi.fn(),
    updateTask: vi.fn(),
    removeTask: vi.fn(),
  }
  return { useTaskContext: () => ctx }
})

const connState = vi.hoisted(() => ({
  status: null as
    | "connecting"
    | "connected"
    | "prompting"
    | "disconnected"
    | "error"
    | null,
  connect: vi.fn<() => Promise<void>>(),
  disconnect: vi.fn(async () => {}),
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    status: connState.status,
    agentType: "codex",
    selectorsReady: connState.status === "connected",
    hasCachedSelectors: false,
    connect: connState.connect,
    disconnect: connState.disconnect,
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    setMode: vi.fn().mockResolvedValue(undefined),
    setConfigOption: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    respondPermission: vi.fn().mockResolvedValue(undefined),
    modes: null,
    configOptions: null,
    isViewer: false,
    backgroundOutstanding: 0,
    asyncTasks: [],
    remoteControl: null,
    delegatedChildren: [],
  }),
}))

import {
  PREVIEW_TAB_CONNECT_DEBOUNCE_MS,
  useConnectionLifecycle,
} from "@/hooks/use-connection-lifecycle"

describe("useConnectionLifecycle preview tab immediate connect", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    connState.status = null
    connState.connect = vi.fn(() => Promise.resolve())
    connState.disconnect.mockClear()
    acpActions.setActiveKey.mockClear()
    acpActions.releaseActiveKey.mockClear()
    acpActions.touchActivity.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("claims a project launch after picker readiness and retries on user focus after an early failure", async () => {
    const unwatch = vi.fn()
    const disconnect = vi.fn(async () => {})
    const failure = Object.assign(new Error("cannot start"), { alerted: true })
    startDraftConnection(
      {
        tabId: "draft",
        agentType: "codex",
        workingDir: "/repo",
        promise: Promise.reject(failure),
      },
      unwatch,
      disconnect
    )
    const view = renderHook(
      (isActive) =>
        useConnectionLifecycle({
          contextKey: "draft",
          agentType: "codex",
          workingDir: "/repo",
          isActive,
        }),
      { initialProps: false }
    )
    expect(unwatch).not.toHaveBeenCalled()
    await act(async () => {
      view.rerender(true)
    })
    expect(unwatch).toHaveBeenCalledOnce()
    expect(connState.connect).not.toHaveBeenCalled()
    expect(view.result.current.autoConnectError).toBe("cannot start")
    await act(async () => {
      view.result.current.handleFocus("user")
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(connState.connect).toHaveBeenCalledOnce()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it.each([
    { agentType: "claude_code", workingDir: "/repo" },
    { agentType: "codex", workingDir: "/other" },
    { agentType: "codex", workingDir: "/repo", conversationId: 7 },
  ] as const)(
    "does not adopt a launch for a changed target $agentType $workingDir",
    async (target) => {
      startDraftConnection(
        {
          tabId: "draft",
          agentType: "codex",
          workingDir: "/repo",
          promise: Promise.resolve(),
        },
        vi.fn(),
        vi.fn()
      )
      renderHook(() =>
        useConnectionLifecycle({
          contextKey: "draft",
          isActive: true,
          ...target,
        })
      )
      await act(async () => {})
      expect(connState.connect).toHaveBeenCalledOnce()
    }
  )

  it("hands off only once across the Strict Mode effect replay", async () => {
    const unwatch = vi.fn()
    const disconnect = vi.fn(async () => {})
    startDraftConnection(
      {
        tabId: "draft",
        agentType: "codex",
        workingDir: "/repo",
        promise: Promise.resolve(),
      },
      unwatch,
      disconnect
    )
    const view = renderHook(
      () =>
        useConnectionLifecycle({
          contextKey: "draft",
          agentType: "codex",
          workingDir: "/repo",
          isActive: true,
        }),
      { wrapper: StrictMode }
    )
    await act(async () => {})
    expect(unwatch).toHaveBeenCalledOnce()
    expect(connState.connect).not.toHaveBeenCalled()
    expect(connState.disconnect).not.toHaveBeenCalled()
    view.unmount()
    expect(connState.disconnect).toHaveBeenCalledOnce()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it("drops a launch when the agent never becomes selectable", () => {
    const unwatch = vi.fn()
    const disconnect = vi.fn(async () => {})
    startDraftConnection(
      {
        tabId: "draft",
        agentType: "antigravity",
        workingDir: "/repo",
        promise: new Promise(() => {}),
      },
      unwatch,
      disconnect
    )
    renderHook(() =>
      useConnectionLifecycle({
        contextKey: "draft",
        agentType: "antigravity",
        workingDir: "/repo",
        isActive: false,
      })
    )
    vi.advanceTimersByTime(20_000)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(unwatch).toHaveBeenCalledOnce()
    expect(claimDraftConnection("draft")).toBeNull()
  })

  it("connects cold preview tabs immediately with zero debounce gap", () => {
    expect(PREVIEW_TAB_CONNECT_DEBOUNCE_MS).toBe(0)
    renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-preview-immediate",
        agentType: "codex",
        isActive: true,
        isPreviewTab: true,
        workingDir: "/repo",
      })
    )

    expect(connState.connect).toHaveBeenCalledTimes(1)
  })

  it("connects pinned tabs immediately at 0ms and keeps warm tabs non-debounced", () => {
    renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-pinned",
        agentType: "codex",
        isActive: true,
        isPreviewTab: false,
        workingDir: "/repo",
      })
    )
    expect(connState.connect).toHaveBeenCalledTimes(1)

    connState.connect.mockClear()
    connState.status = "connected"
    renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-warm",
        agentType: "codex",
        isActive: true,
        isPreviewTab: true,
        workingDir: "/repo",
      })
    )
    expect(connState.connect).toHaveBeenCalledTimes(1)
  })

  it("does not fire duplicate connects on pinTab when already connecting or connected", () => {
    const cold = renderHook(
      (props: { isPreviewTab: boolean }) =>
        useConnectionLifecycle({
          contextKey: "tab-pin-cold",
          agentType: "codex",
          isActive: true,
          isPreviewTab: props.isPreviewTab,
          workingDir: "/repo",
        }),
      { initialProps: { isPreviewTab: true } }
    )
    expect(connState.connect).toHaveBeenCalledTimes(1)
    cold.rerender({ isPreviewTab: false })
    expect(connState.connect).toHaveBeenCalledTimes(1)

    connState.status = "connecting"
    const connecting = renderHook(
      (props: { isPreviewTab: boolean }) =>
        useConnectionLifecycle({
          contextKey: "tab-pin-connecting",
          agentType: "codex",
          isActive: true,
          isPreviewTab: props.isPreviewTab,
          workingDir: "/repo",
        }),
      { initialProps: { isPreviewTab: true } }
    )
    connState.connect.mockClear()
    connecting.rerender({ isPreviewTab: false })
    expect(connState.connect).not.toHaveBeenCalled()

    connState.status = "connected"
    const connected = renderHook(
      (props: { isPreviewTab: boolean }) =>
        useConnectionLifecycle({
          contextKey: "tab-pin-connected",
          agentType: "codex",
          isActive: true,
          isPreviewTab: props.isPreviewTab,
          workingDir: "/repo",
        }),
      { initialProps: { isPreviewTab: true } }
    )
    connState.connect.mockClear()
    connected.rerender({ isPreviewTab: false })
    expect(connState.connect).not.toHaveBeenCalled()
  })

  it("ignores programmatic focus after disconnect and connects on user focus", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-interact",
        agentType: "codex",
        isActive: true,
        isPreviewTab: true,
        workingDir: "/repo",
      })
    )
    expect(connState.connect).toHaveBeenCalledTimes(1)
    await act(async () => {})
    connState.connect.mockClear()

    act(() => {
      result.current.handleFocus("programmatic")
    })
    expect(acpActions.touchActivity).toHaveBeenCalledWith("tab-interact")
    expect(connState.connect).not.toHaveBeenCalled()

    act(() => {
      result.current.handleUserInteraction()
    })
    expect(connState.connect).not.toHaveBeenCalled()

    act(() => {
      result.current.handleFocus("user")
    })
    expect(connState.connect).toHaveBeenCalledTimes(1)
  })

  it("waits until workingDir resolves before connecting immediately", () => {
    const { rerender } = renderHook(
      (props: { workingDir?: string }) =>
        useConnectionLifecycle({
          contextKey: "tab-dir",
          agentType: "codex",
          isActive: true,
          isPreviewTab: true,
          workingDir: props.workingDir,
        }),
      { initialProps: { workingDir: undefined as string | undefined } }
    )

    expect(connState.connect).not.toHaveBeenCalled()
    rerender({ workingDir: "/repo" })
    expect(connState.connect).toHaveBeenCalledTimes(1)
  })

  it("wires isPreviewTab, onFocus, and onUserInteraction cleanly on both ConversationDetailPanel paths", () => {
    const panel = readFileSync(
      resolve(
        process.cwd(),
        "src/components/conversations/conversation-detail-panel.tsx"
      ),
      "utf8"
    )
    expect(panel).toContain("isActive: isActive && canAutoConnect,")
    expect(panel).toContain("isPreviewTab,")
    expect(panel).not.toContain("allowOfflineCompose")
    expect(
      panel.match(/onUserInteraction=\{handleUserInteraction\}/g)
    ).toHaveLength(2)
  })
})
