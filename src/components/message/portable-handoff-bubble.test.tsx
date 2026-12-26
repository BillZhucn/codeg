import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import enMessages from "@/i18n/messages/en.json"
import { parsePortableHandoffEnvelope } from "@/lib/portable-handoff-envelope"

import { PortableHandoffBubble } from "./portable-handoff-bubble"

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({
    children,
    className,
  }: {
    children: string
    className?: string
  }) => (
    <div data-testid="markdown-response" className={className}>
      {children}
    </div>
  ),
}))

describe("PortableHandoffBubble", () => {
  it("renders clickable source session jump link, collapses context by default, and toggles context preview", () => {
    const openSession = vi.fn()
    const envelope = parsePortableHandoffEnvelope(
      [
        "[Handoff from codeg://session/512 (claude_code · Fix selective commit)]",
        '<codeg-portable-handoff source_session="512" source_agent="claude_code">',
        "## Original Request",
        "Isolate git index during selective commits.",
        "</codeg-portable-handoff>",
        "",
        "Please continue with the frontend tests.",
      ].join("\n")
    )!

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionLinkOpenerContext.Provider value={openSession}>
          <PortableHandoffBubble envelope={envelope} />
        </SessionLinkOpenerContext.Provider>
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId("portable-handoff-bubble")).toBeTruthy()
    expect(
      screen.getByText("Please continue with the frontend tests.")
    ).toBeTruthy()
    expect(screen.queryByTestId("portable-handoff-context-body")).toBeNull()

    const sessionBtn = screen.getByRole("button", {
      name: /#512 · Fix selective commit/,
    })
    fireEvent.click(sessionBtn)
    expect(openSession).toHaveBeenCalledWith(512)

    const toggleBtn = screen.getByTestId("portable-handoff-context-toggle")
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("portable-handoff-context-body")).toBeTruthy()
    expect(
      screen.getByText(/Isolate git index during selective commits\./)
    ).toBeTruthy()
  })
})
