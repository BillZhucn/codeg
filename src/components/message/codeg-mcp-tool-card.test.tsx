import { type ReactElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { CodegMcpToolCard } from "./codeg-mcp-tool-card"
import enMessages from "@/i18n/messages/en.json"

vi.mock("./session-info-preview-panel", () => ({
  SessionInfoPreviewPanel: ({
    conversationId,
    rawOutput,
    isError,
  }: {
    conversationId: number
    rawOutput?: string | null
    isError?: boolean
  }) => (
    <div
      data-testid="session-info-preview-panel"
      data-conversation-id={String(conversationId)}
      data-raw-output={rawOutput ?? ""}
      data-is-error={String(Boolean(isError))}
    />
  ),
}))

// MessageResponse (Streamdown) drags in the link-safety hook and async Shiki
// highlighting — too heavy for a unit test. Stub it so we can still assert the
// result goes THROUGH the Markdown renderer and arrives intact.
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-testid="markdown-response">{children}</div>
  ),
}))

function renderWithIntl(ui: ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

/** The MCP CallToolResult envelope the companion's `render_*` helpers emit. */
function envelope(text: string, structured: Record<string, unknown>): string {
  return JSON.stringify({
    content: [{ type: "text", text }],
    isError: false,
    structuredContent: structured,
  })
}

describe("CodegMcpToolCard", () => {
  it("states which session a get_session_info call is reading", () => {
    const { container, rerender } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 2122, max_messages: 20 })}
        state="input-available"
      />
    )
    expect(screen.getByText("Reading session #2122")).toBeInTheDocument()
    // In flight with a known numeric id → spinner, and previewable inline.
    expect(container.querySelector(".animate-spin")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("session-info-preview-panel")).toHaveAttribute(
      "data-conversation-id",
      "2122"
    )

    // In flight with no session id and no result → nothing to expand.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CodegMcpToolCard tool="get_session_info" state="input-available" />
      </NextIntlClientProvider>
    )
    expect(screen.getByText("Reading a session")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("accepts the stringified session id some hosts send", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: "2122" })}
        state="output-available"
      />
    )
    expect(screen.getByText("Reading session #2122")).toBeInTheDocument()
  })

  it("puts the progress message itself in the row", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "tests passing, starting cleanup" })}
        output={envelope("Recorded.", { recorded: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Progress: tests passing, starting cleanup")
    ).toBeInTheDocument()
  })

  it("leads a task_complete row with the verdict, then the summary", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({
          verdict: "needs_review",
          summary: "works, but check the migration",
        })}
        output={envelope("Recorded.", { recorded: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText(
        "Task finished · needs review: works, but check the migration"
      )
    ).toBeInTheDocument()
  })

  it("falls back to an unknown verdict rather than dropping the row", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "sorta-done" })}
        state="output-available"
      />
    )
    expect(screen.getByText("Task finished · unknown")).toBeInTheDocument()
  })

  it("names the automation and the work task being created", () => {
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep", cron: "7 3 * * *" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating automation nightly sweep")
    ).toBeInTheDocument()
    unmount()

    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({ title: "fix the flaky test", prompt: "…" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating work task fix the flaky test")
    ).toBeInTheDocument()
  })

  it("looks past a JSON-RPC {name, arguments} relay envelope", () => {
    // `create_automation`'s own `name` argument collides with the `name` of the
    // `{name, arguments}` envelope some MCP relays wrap a call in, so accepting
    // the outer object would label the card with the TOOL's name. The walker
    // takes the deepest match for exactly this reason.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({
          name: "mcp__codeg-mcp__create_automation",
          arguments: { name: "nightly sweep", prompt: "sweep the logs" },
        })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating automation nightly sweep")
    ).toBeInTheDocument()
  })

  it("still reads flat arguments, which is what every known host sends", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary: "shipped" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Task finished \u00b7 success: shipped")
    ).toBeInTheDocument()
  })

  it("exposes the untruncated label on hover", () => {
    // The row is CSS-truncated; `title` gives a long message back without
    // opening the panel.
    const message = "a".repeat(200)
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message })}
        state="output-available"
      />
    )
    expect(screen.getByText(`Progress: ${message}`)).toHaveAttribute(
      "title",
      `Progress: ${message}`
    )
  })

  it("surfaces the prompt an authoring call will actually run", () => {
    // `create_automation` / `create_work_task` create something persistent, and
    // the companion's result echoes id/title/folder/schedule but never the
    // prompt — so the panel is the only place it can be audited. The generic
    // shell this card replaced dumped every argument; this keeps parity.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({
          title: "fix the flaky test",
          prompt: "Investigate why auth.spec.ts retries, then fix it.",
        })}
        state="input-available"
      />
    )
    // Expandable from frame 1 — the prompt arrives with the arguments, long
    // before any result.
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText("Investigate why auth.spec.ts retries, then fix it.")
    ).toBeInTheDocument()
  })

  it("lists the files handed to a work task", () => {
    // The result only says how many were attached; the panel names them.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({
          title: "fix the layout",
          prompt: "Match the mockup.",
          attachments: ["/tmp/mockup.png", "/repo/app/run.log"],
        })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Attachments")).toBeInTheDocument()
    expect(screen.getByText("/tmp/mockup.png")).toBeInTheDocument()
    expect(screen.getByText("/repo/app/run.log")).toBeInTheDocument()
  })

  it("shows the prompt above the result once both exist", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep", prompt: "sweep logs" })}
        output={envelope("Created automation #12.", {
          created: true,
          kind: "automation",
          id: 12,
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("sweep logs")).toBeInTheDocument()
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "Created automation #12."
    )
  })

  it("does not show a prompt block for the non-authoring tools", () => {
    // `task_progress` has no `prompt` argument; a stray one must not leak into
    // the panel, which carries the report instead.
    const { container, unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway", prompt: "not mine" })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("halfway")
    expect(screen.queryByText("Prompt")).not.toBeInTheDocument()
    expect(container.textContent).not.toContain("not mine")
    unmount()

    // Nor may a stray `prompt` make an in-flight non-authoring call with no
    // preview/result expandable, or leak into the expanded panel.
    const { container: secondContainer, unmount: unmountSecond } =
      renderWithIntl(
        <CodegMcpToolCard
          tool="get_session_info"
          input={JSON.stringify({ session_id: 7, prompt: "not mine" })}
          state="input-available"
        />
      )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.queryByText("Prompt")).not.toBeInTheDocument()
    expect(secondContainer.textContent).not.toContain("not mine")
    unmountSecond()

    renderWithIntl(
      <CodegMcpToolCard
        tool="resume_delegation"
        input={JSON.stringify({ task_id: "task-1", prompt: "not mine" })}
        state="input-available"
      />
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("expands a progress report to the whole message and what became of it", () => {
    // Claude Code and Codex persist only the structured half of the result, so
    // `{"recorded":true}` is all the transcript holds — it must not be the
    // panel's text.
    const message =
      "Located it: the card showed the ack as its result. " + "x".repeat(200)
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message })}
        output='{"recorded":true}'
        state="output-available"
      />
    )
    // The report is readable in full from the arguments alone; the panel stays
    // out of the tree until it is opened.
    expect(screen.queryByTestId("markdown-response")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(message)
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain('{"recorded"')
  })

  it("reads a progress report in full while the call is still in flight", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "tests passing" })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "tests passing"
    )
    expect(
      screen.queryByText("Recorded on the work task")
    ).not.toBeInTheDocument()
  })

  it("says when a report was not recorded, and why", () => {
    const { container, unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output={JSON.stringify({
          recorded: false,
          note: "this session is not executing a work task",
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText(
        "Not recorded on the work task: this session is not executing a work task"
      )
    ).toBeInTheDocument()
    // A refusal is not a failed call: it keeps the ordinary frame.
    expect(container.querySelector(".border-destructive\\/30")).toBeNull()
    unmount()

    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="Not recorded."
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText("Not recorded on the work task")
    ).toBeInTheDocument()
  })

  it("expands a completion to the whole summary", () => {
    const summary =
      "Bumped both pins.\n\n- Cursor `e3cb207`\n- Antigravity 1.4.1"
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary })}
        output='{"recorded":true}'
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    // Through the Markdown renderer, like the drawer's result summary.
    expect(screen.getByTestId("markdown-response").textContent).toBe(summary)
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
  })

  it("keeps the report above a failed call's error", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        errorText="socket closed"
        state="output-error"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    const blocks = screen.getAllByTestId("markdown-response")
    expect(blocks.map((block) => block.textContent)).toEqual([
      "halfway",
      "socket closed",
    ])
    expect(
      screen.queryByText("Recorded on the work task")
    ).not.toBeInTheDocument()
  })

  it("expands get_session_info inline into SessionInfoPreviewPanel (card and timeline)", () => {
    const rawText = "Session #209 (antigravity)\n> quoted\n=\nTitle: Mesh Study"
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 209 })}
        output={envelope(rawText, {
          found: true,
          session_id: 209,
        })}
        state="output-available"
      />
    )

    const cardButton = screen.getByRole("button")
    expect(cardButton).toHaveAttribute("aria-expanded", "false")
    expect(
      screen.queryByTestId("session-info-preview-panel")
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId("plain-tool-output")).not.toBeInTheDocument()

    fireEvent.click(cardButton)

    expect(cardButton).toHaveAttribute("aria-expanded", "true")
    const cardPanel = screen.getByTestId("session-info-preview-panel")
    expect(cardPanel).toHaveAttribute("data-conversation-id", "209")
    expect(cardPanel).toHaveAttribute("data-raw-output", rawText)
    expect(cardPanel).toHaveAttribute("data-is-error", "false")
    expect(screen.queryByTestId("plain-tool-output")).not.toBeInTheDocument()
    expect(screen.queryByTestId("markdown-response")).not.toBeInTheDocument()

    unmount()
    renderWithIntl(
      <CodegMcpToolCard
        layout="timeline"
        tool="get_session_info"
        input={JSON.stringify({ session_id: 209 })}
        state="input-available"
      />
    )

    const timelineButton = screen.getByRole("button")
    expect(timelineButton).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(timelineButton)

    expect(timelineButton).toHaveAttribute("aria-expanded", "true")
    const timelinePanel = screen.getByTestId("session-info-preview-panel")
    expect(timelinePanel).toHaveAttribute("data-conversation-id", "209")
    expect(timelinePanel).toHaveAttribute("data-raw-output", "")
    expect(timelinePanel).toHaveAttribute("data-is-error", "false")
  })

  it("passes isError and errorText to inline SessionInfoPreviewPanel when failed", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 209 })}
        errorText="socket closed"
        state="output-error"
      />
    )

    fireEvent.click(screen.getByRole("button"))
    const panel = screen.getByTestId("session-info-preview-panel")
    expect(panel).toHaveAttribute("data-conversation-id", "209")
    expect(panel).toHaveAttribute("data-raw-output", "socket closed")
    expect(panel).toHaveAttribute("data-is-error", "true")
  })

  it("falls back to inline plain output for get_session_info without a valid positive numeric session_id", () => {
    const { rerender } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: "abc" })}
        output="invalid id"
        state="output-available"
      />
    )

    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.queryByTestId("session-info-preview-panel")
    ).not.toBeInTheDocument()
    const pre = screen.getByTestId("plain-tool-output")
    expect(pre.tagName).toBe("PRE")
    expect(pre.textContent).toBe("invalid id")
    expect(screen.queryByTestId("markdown-response")).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CodegMcpToolCard
          tool="get_session_info"
          input={JSON.stringify({ session_id: "0" })}
          output="zero id"
          state="output-available"
        />
      </NextIntlClientProvider>
    )
    expect(
      screen.queryByTestId("session-info-preview-panel")
    ).not.toBeInTheDocument()
    expect(screen.getByTestId("plain-tool-output")).toHaveTextContent("zero id")
  })

  it("peels codex-acp's live {result, error} envelope", () => {
    // codex-acp forwards every MCP outcome as `{result: <CallToolResult>,
    // error: null}`; without the peel the whole envelope lands in the card.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output={JSON.stringify({
          result: {
            content: [{ type: "text", text: "Recorded." }],
            isError: false,
            structuredContent: { recorded: true },
          },
          error: null,
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("halfway")
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Recorded.")
  })

  it("reads Codex's Wall time / Output wrap", () => {
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary: "shipped" })}
        output={
          "Wall time: 0.0031 seconds\nOutput:\n" +
          envelope("Recorded.", { recorded: true })
        }
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("shipped")
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Wall time")
  })

  it("reads the companion's ack text from hosts that keep only content", () => {
    // OpenCode drops `structuredContent` and keeps the companion's text.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="Recorded."
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Recorded.")
  })

  it("shows a result it cannot identify as an ack verbatim", () => {
    // OpenCode's half of a refusal is the bare reason, which no reader can tell
    // from any other text — so it is shown as-is, not relabelled.
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="the task moved on to a new run"
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    const blocks = screen.getAllByTestId("markdown-response")
    expect(blocks.map((block) => block.textContent)).toEqual([
      "halfway",
      "the task moved on to a new run",
    ])
    expect(screen.queryByText(/work task/)).not.toBeInTheDocument()
  })

  it("surfaces a real tool error and tints the card", () => {
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: "invalid" })}
        errorText="socket closed"
        state="output-error"
      />
    )
    expect(container.querySelector(".border-destructive\\/30")).not.toBeNull()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("plain-tool-output")).toHaveTextContent(
      "socket closed"
    )
  })

  it("keeps a soft refusal out of the error state", () => {
    // These tools report "couldn't do it, here's why" as ordinary isError:false
    // text — an err badge must mean the CALL failed, not that it was refused.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep" })}
        output={envelope("Automation creation from chat is turned off.", {
          created: false,
          kind: "automation",
        })}
        state="output-available"
      />
    )
    expect(container.querySelector(".border-destructive\\/30")).toBeNull()
  })

  it("still renders a row when the arguments never arrived", () => {
    renderWithIntl(
      <CodegMcpToolCard tool="task_progress" state="input-streaming" />
    )
    expect(screen.getByText("Reporting task progress")).toBeInTheDocument()
  })

  it("renders list_sessions and send_session_message cards", () => {
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({ agent_type: "codex", active_only: true })}
        output={envelope("#2 [codex] Auth (live/idle, codeg)", { ok: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Listing sessions (codex · active)")
    ).toBeInTheDocument()
    unmount()

    const openSession = vi.fn()
    renderWithIntl(
      <SessionLinkOpenerContext.Provider value={openSession}>
        <CodegMcpToolCard
          tool="send_session_message"
          input={JSON.stringify({ session_id: 214, message: "check build" })}
          output={envelope("Message delivered to session #214.", { ok: true })}
          state="output-available"
        />
      </SessionLinkOpenerContext.Provider>
    )
    expect(
      screen.getByText("Messaging session #214: check build")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { expanded: false }))
    expect(screen.getAllByTestId("markdown-response")).toHaveLength(2)
    const links = document.querySelectorAll("[data-session-link='214']")
    expect(links).toHaveLength(2)
    fireEvent.click(links[1]!)
    expect(openSession).toHaveBeenCalledWith(214)
  })

  it("renders a clickable target session button for send_session_message in card and timeline layouts without toggling expansion", () => {
    const open = vi.fn()
    const { unmount } = renderWithIntl(
      <SessionLinkOpenerContext.Provider value={open}>
        <CodegMcpToolCard
          tool="send_session_message"
          input={JSON.stringify({ session_id: 214, message: "check build" })}
          output={envelope("Message delivered to session #214.", { ok: true })}
          state="output-available"
        />
      </SessionLinkOpenerContext.Provider>
    )
    const cardLink = screen.getByRole("button", { name: "Open session #214" })
    expect(cardLink).toHaveAttribute("data-session-link", "214")
    fireEvent.click(cardLink)
    expect(open).toHaveBeenCalledWith(214)
    expect(screen.queryByTestId("markdown-response")).toBeNull()
    unmount()

    open.mockClear()
    renderWithIntl(
      <SessionLinkOpenerContext.Provider value={open}>
        <CodegMcpToolCard
          tool="send_session_message"
          layout="timeline"
          input={JSON.stringify({ session_id: 214, message: "check build" })}
          output={envelope("Message delivered to session #214.", { ok: true })}
          state="output-available"
        />
      </SessionLinkOpenerContext.Provider>
    )
    const timelineLink = screen.getByRole("button", {
      name: "Open session #214",
    })
    expect(timelineLink).toHaveAttribute("data-session-link", "214")
    fireEvent.click(timelineLink)
    expect(open).toHaveBeenCalledWith(214)
    expect(screen.queryByTestId("markdown-response")).toBeNull()
  })

  it("renders get_agent_options with PlainOutputBlock", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_agent_options"
        input={JSON.stringify({ agent_type: "codex", model: "gpt-5.4" })}
        output={envelope("Options for codex\n  model: gpt-5.4", { ok: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Checking options for codex · gpt-5.4")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("plain-tool-output")).toHaveTextContent(
      "Options for codex"
    )
  })

  it("renders watch_pull_request and unwatch_pull_request cards with reminder note", () => {
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="watch_pull_request"
        input={JSON.stringify({
          repository: "BillZhucn/codeg",
          number: 103,
          note: "Trigger Codex review once CI passes",
        })}
        output={envelope(
          "PR BillZhucn/codeg#103 (watch_id=fw_1)\nWatch is active.",
          { ok: true }
        )}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Watching PR BillZhucn/codeg#103")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Reminder note")).toBeInTheDocument()
    expect(
      screen.getByText("Trigger Codex review once CI passes")
    ).toBeInTheDocument()
    unmount()

    renderWithIntl(
      <CodegMcpToolCard
        tool="unwatch_pull_request"
        input={JSON.stringify({ all: true })}
        output={envelope("Stopped 1 watch(es); 0 active watch(es) remain.", {
          ok: true,
        })}
        state="output-available"
      />
    )
    expect(screen.getByText("Stopping all PR watches")).toBeInTheDocument()
  })
})
