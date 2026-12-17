/**
 * The send gate must open once the session behind a `connected` connection is
 * actually set up — which the session's own modes / config options prove as
 * well as `selectors_ready` does. A lost `selectors_ready` (a buffered
 * handshake event evicted, a snapshot that failed to load) used to leave a
 * composer that read Connected and silently ignored Enter for good.
 */

import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    setActiveKey: vi.fn(),
    releaseActiveKey: vi.fn(),
    touchActivity: vi.fn(),
  }),
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => ({
    addTask: vi.fn(),
    updateTask: vi.fn(),
    removeTask: vi.fn(),
  }),
}))

const connection = {
  status: "connected" as string | null,
  selectorsReady: false,
  modes: null as unknown,
  configOptions: null as unknown,
}

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    ...connection,
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    sendPrompt: vi.fn().mockResolvedValue(true),
    setMode: vi.fn().mockResolvedValue(undefined),
    setConfigOption: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    respondPermission: vi.fn().mockResolvedValue(undefined),
    hasCachedSelectors: false,
    isViewer: false,
    backgroundOutstanding: 0,
    asyncTasks: [],
    remoteControl: null,
    delegatedChildren: [],
  }),
}))

import { useConnectionLifecycle } from "@/hooks/use-connection-lifecycle"

function renderLifecycle() {
  return renderHook(() =>
    useConnectionLifecycle({
      contextKey: "ctx-selectors",
      agentType: "claude_code",
      isActive: false,
    })
  )
}

describe("useConnectionLifecycle selectorsLoading", () => {
  beforeEach(() => {
    connection.status = "connected"
    connection.selectorsReady = false
    connection.modes = null
    connection.configOptions = null
  })

  it("holds the send gate while connected with no sign of a set-up session", () => {
    const { result } = renderLifecycle()
    expect(result.current.selectorsLoading).toBe(true)
  })

  it("opens once the session's modes arrived, even without selectors_ready", () => {
    connection.modes = { current_mode_id: "default", available_modes: [] }
    const { result } = renderLifecycle()
    expect(result.current.selectorsLoading).toBe(false)
  })

  it("opens once the session's config options arrived", () => {
    connection.configOptions = []
    const { result } = renderLifecycle()
    expect(result.current.selectorsLoading).toBe(false)
  })

  it("opens on selectors_ready", () => {
    connection.selectorsReady = true
    const { result } = renderLifecycle()
    expect(result.current.selectorsLoading).toBe(false)
  })

  it("is not loading without an interactive connection", () => {
    connection.status = "connecting"
    const { result } = renderLifecycle()
    expect(result.current.selectorsLoading).toBe(false)
  })
})
