import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const viewport = vi.hoisted(() => ({ mobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => viewport.mobile }))
vi.mock("@/components/layout/status-bar-stats", () => ({
  StatusBarStats: () => <span data-testid="stats" />,
}))
vi.mock("@/components/layout/status-bar-tasks", () => ({
  StatusBarTasks: () => null,
}))
vi.mock("@/components/layout/status-bar-alerts", () => ({
  StatusBarAlerts: () => null,
}))
vi.mock("@/components/layout/status-bar-mcp", () => ({
  StatusBarMcp: () => <span data-testid="mcp-service" />,
}))
vi.mock("@/components/layout/status-bar-computer", () => ({
  StatusBarComputer: () => null,
}))
vi.mock("@/components/layout/status-bar-update", () => ({
  StatusBarUpdate: () => <span data-testid="app-update" />,
}))
vi.mock("@/components/layout/status-bar-agent-updates", () => ({
  StatusBarAgentUpdates: () => <span data-testid="agent-updates" />,
}))
vi.mock("@/components/layout/command-dropdown", () => ({
  CommandDropdown: () => null,
}))
vi.mock("@/components/layout/status-bar-quick-actions", () => ({
  StatusBarQuickActions: ({ compact }: { compact?: boolean }) => (
    <span
      data-testid="quick-actions"
      data-compact={compact ? "true" : "false"}
    />
  ),
}))
vi.mock("@/components/layout/status-bar-remote-access", () => ({
  StatusBarRemoteAccess: () => <span data-testid="remote-access" />,
}))

import { StatusBar } from "./status-bar"

beforeEach(() => {
  viewport.mobile = false
})

describe("StatusBar", () => {
  /** "Narrow" is a viewport width, and a desktop window can be shrunk below
   *  it: the remote-access signal must not vanish with it. (The item itself
   *  renders nothing where remote access is not this window's.) */
  it.each([
    ["wide", false],
    ["narrow", true],
  ])("orders service items in the %s layout", (_label, mobile) => {
    viewport.mobile = mobile
    render(<StatusBar />)
    expect(screen.getByTestId("remote-access")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-service")).toBeInTheDocument()
    expect(
      screen
        .getAllByTestId(/^(mcp-service|remote-access)$/)
        .map((element) => element.dataset.testid)
    ).toEqual(["mcp-service", "remote-access"])
  })

  /** The quick actions entry holds the bar's leading corner — the sidebar's
   *  icon rail — alone. The workspace stats follow it. On phones it passes
   *  compact=true. */
  it.each([
    ["wide", false],
    ["narrow", true],
  ])(
    "leads with the quick actions entry in the %s layout",
    (_label, mobile) => {
      viewport.mobile = mobile
      const { container } = render(<StatusBar />)
      const quickActions = screen.getByTestId("quick-actions")
      const leading = container.firstElementChild?.firstElementChild
      expect(leading?.firstElementChild).toBe(quickActions)
      expect(quickActions.nextElementSibling).toBe(screen.getByTestId("stats"))
      expect(quickActions).toHaveAttribute(
        "data-compact",
        mobile ? "true" : "false"
      )
    }
  )
})
