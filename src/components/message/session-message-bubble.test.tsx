import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import enMessages from "@/i18n/messages/en.json"
import { parseSessionMessageEnvelope } from "@/lib/session-message-envelope"

import { SessionMessageBubble } from "./session-message-bubble"

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({
    children,
    mode,
    parseIncompleteMarkdown,
    className,
  }: {
    children: string
    mode?: string
    parseIncompleteMarkdown?: boolean
    className?: string
  }) => (
    <div
      data-testid="markdown-response"
      data-mode={mode ?? ""}
      data-parse-incomplete={String(parseIncompleteMarkdown)}
      className={className}
    >
      {children}
    </div>
  ),
}))

describe("SessionMessageBubble", () => {
  it("renders a clickable session link, agent badge, and static Markdown body without machine boilerplate", () => {
    const openSession = vi.fn()
    const envelope = parseSessionMessageEnvelope(
      [
        "[Message from codeg://session/271 (codex · 深入审查并完善学术文档)]",
        "Check **details** in [Ref](codeg://session/99) and codeg://session/88",
        "",
        "(Reply to session #271 via send_session_message if a response is needed.)",
      ].join("\n")
    )!

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionLinkOpenerContext.Provider value={openSession}>
          <SessionMessageBubble envelope={envelope} />
        </SessionLinkOpenerContext.Provider>
      </NextIntlClientProvider>
    )

    expect(screen.getByText("From session")).toBeInTheDocument()
    const linkButton = screen.getByRole("button")
    expect(linkButton).toHaveAttribute("data-session-link", "271")
    expect(linkButton).toHaveTextContent("#271 · 深入审查并完善学术文档")
    fireEvent.click(linkButton)
    expect(openSession).toHaveBeenCalledWith(271)

    expect(screen.getByText("Codex", { selector: "span" })).toBeInTheDocument()

    const body = screen.getByTestId("markdown-response")
    expect(body).toHaveAttribute("data-mode", "static")
    expect(body).toHaveAttribute("data-parse-incomplete", "false")
    expect(body.textContent).toBe(
      "Check **details** in [Ref](codeg://session/99) and [#88](codeg://session/88)"
    )
    expect(screen.queryByText(/Message from codeg:\/\//)).toBeNull()
    expect(screen.queryByText(/Reply to session #271/)).toBeNull()
  })

  it("falls back to an inert badge without an opener and handles unknown senders", () => {
    const known = parseSessionMessageEnvelope(
      "[Message from codeg://session/42]\nhello"
    )!
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionMessageBubble envelope={known} />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button")).toBeNull()
    expect(
      document.querySelector("[data-reference-badge][data-ref-type='session']")
    ).toBeInTheDocument()

    const unknown = parseSessionMessageEnvelope(
      "[Message from codeg://session/unknown]\nanon body"
    )!
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionMessageBubble envelope={unknown} />
      </NextIntlClientProvider>
    )
    expect(screen.getByText("From another session")).toBeInTheDocument()
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "anon body"
    )
  })
})
