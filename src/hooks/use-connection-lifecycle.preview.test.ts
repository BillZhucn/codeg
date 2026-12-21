import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    status: connState.status,
    agentType: "codex",
    selectorsReady: connState.status === "connected",
    hasCachedSelectors: false,
    connect: connState.connect,
    disconnect: vi.fn().mockResolvedValue(undefined),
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
    acpActions.setActiveKey.mockClear()
    acpActions.releaseActiveKey.mockClear()
    acpActions.touchActivity.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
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
