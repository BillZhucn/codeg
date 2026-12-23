import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { SubAgentOverlay } from "./sub-agent-overlay"
import {
  SessionViewerHostContext,
  type SessionViewerRequest,
} from "@/components/message/session-viewer-host-context"
import enMessages from "@/i18n/messages/en.json"
import type { SessionSubAgentItem } from "@/lib/session-subagents"

function renderOverlay(
  ui: React.ReactElement,
  onOpen: (req: SessionViewerRequest) => void = vi.fn()
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionViewerHostContext.Provider value={{ open: onOpen }}>
        {ui}
      </SessionViewerHostContext.Provider>
    </NextIntlClientProvider>
  )
}

function agentSession(
  over: Partial<Extract<SessionSubAgentItem, { kind: "agentSession" }>> = {}
): SessionSubAgentItem {
  return {
    kind: "agentSession",
    key: "sp-1:session:019f07aa-f57b-72a1-9980-4e3a2c11bb44",
    parentToolUseId: "sp-1",
    agentType: "codex",
    sessionId: "019f07aa-f57b-72a1-9980-4e3a2c11bb44",
    subagentType: "explorer",
    description: "Inspect auth module",
    prompt: "Find token refresh callers",
    status: "running",
    live: true,
    ...over,
  }
}

function inlineAgent(
  over: Partial<Extract<SessionSubAgentItem, { kind: "inlineAgent" }>> = {}
): SessionSubAgentItem {
  return {
    kind: "inlineAgent",
    key: "cl-1:inline",
    parentToolUseId: "cl-1",
    agentType: "claude_code",
    subagentType: "Explore",
    description: "Scan parser files",
    prompt: "Audit parsers",
    status: "completed",
    part: {
      type: "tool-call",
      toolCallId: "cl-1",
      toolName: "Agent",
      input: "{}",
      state: "output-available",
      output: "Done",
    },
    ...over,
  }
}

describe("SubAgentOverlay", () => {
  it("renders nothing when there are no native sub-agents", () => {
    const { container } = renderOverlay(
      <SubAgentOverlay subAgents={[]} overlayKey="k-empty" />
    )
    expect(container.firstChild).toBeNull()
  })

  it("collapses to a pill summarizing the count by default", () => {
    renderOverlay(
      <SubAgentOverlay
        subAgents={[agentSession(), inlineAgent()]}
        overlayKey="k-1"
      />
    )
    expect(screen.getByText("Sub-agents 2")).toBeInTheDocument()
    expect(
      screen.queryByText("explorer: Inspect auth module")
    ).not.toBeInTheDocument()
  })

  it("expands to list native ACP sub-agents and opens their viewers on click", () => {
    const opened: SessionViewerRequest[] = []
    const sessionItem = agentSession()
    const inlineItem = inlineAgent()
    renderOverlay(
      <SubAgentOverlay
        subAgents={[sessionItem, inlineItem]}
        overlayKey="k-2"
      />,
      (req) => opened.push(req)
    )

    fireEvent.click(screen.getByText("Sub-agents 2").closest("button")!)

    expect(screen.getByText("Sub-agents")).toBeInTheDocument()
    expect(screen.getAllByTestId("nav-sub-agent")).toHaveLength(2)
    fireEvent.click(screen.getByText("explorer: Inspect auth module"))
    expect(opened[0]).toEqual({
      kind: "agentSession",
      sessionId: "019f07aa-f57b-72a1-9980-4e3a2c11bb44",
      agentType: "codex",
      subagentType: "explorer",
      description: "Inspect auth module",
      live: true,
    })

    fireEvent.click(screen.getByText("Explore: Scan parser files"))
    expect(opened[1]).toEqual({
      kind: "inlineAgent",
      part: inlineItem.kind === "inlineAgent" ? inlineItem.part : null,
      agentType: "claude_code",
    })
  })
})
