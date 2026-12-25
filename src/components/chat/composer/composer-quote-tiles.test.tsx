import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { ComposerQuoteTiles } from "./composer-quote-tiles"

function renderTiles(
  quotes: { id: string; text: string }[],
  onRemove = vi.fn(),
  disabled = false
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComposerQuoteTiles
        quotes={quotes}
        onRemove={onRemove}
        disabled={disabled}
      />
    </NextIntlClientProvider>
  )
}

describe("ComposerQuoteTiles", () => {
  it("renders nothing when there are no quotes", () => {
    const { container } = renderTiles([])
    expect(container.firstChild).toBeNull()
  })

  it("renders a short quote tile without an expand toggle and folds reference links", () => {
    const onRemove = vi.fn()
    renderTiles(
      [
        {
          id: "q1",
          text: "check [app.ts](file:///repo/src/app.ts) carefully",
        },
      ],
      onRemove
    )
    expect(screen.getByTestId("composer-quote-tile")).toHaveTextContent(
      "check app.ts carefully"
    )
    expect(screen.queryByTestId("composer-quote-toggle")).toBeNull()
    fireEvent.click(screen.getByTestId("composer-quote-remove"))
    expect(onRemove).toHaveBeenCalledWith("q1")
  })

  it("shows line count and expand toggle for long multi-line quotes", () => {
    renderTiles([
      {
        id: "q2",
        text: "line 1\nline 2\nline 3\nline 4",
      },
    ])
    const toggle = screen.getByTestId("composer-quote-toggle")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle).toHaveAttribute("aria-label", "Expand quote")
    expect(toggle).toHaveTextContent("4 lines")

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(toggle).toHaveAttribute("aria-label", "Collapse quote")
  })
})
