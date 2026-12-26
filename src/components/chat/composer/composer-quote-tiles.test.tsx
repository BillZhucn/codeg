import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  ComposerQuoteTiles,
  type ComposerQuoteItem,
} from "./composer-quote-tiles"

function renderTiles(
  quotes: ComposerQuoteItem[],
  opts: {
    onRemove?: (id: string) => void
    onSaveComment?: (id: string, comment: string) => void
    disabled?: boolean
  } = {}
) {
  const onRemove = opts.onRemove ?? vi.fn()
  const onSaveComment = opts.onSaveComment ?? vi.fn()
  return {
    onRemove,
    onSaveComment,
    ...render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ComposerQuoteTiles
          quotes={quotes}
          onRemove={onRemove}
          onSaveComment={onSaveComment}
          disabled={opts.disabled}
        />
      </NextIntlClientProvider>
    ),
  }
}

describe("ComposerQuoteTiles", () => {
  it("renders nothing when there are no quotes", () => {
    const { container } = renderTiles([])
    expect(container.firstChild).toBeNull()
  })

  it("renders compact single-line chips, folds reference links, and marks commented items", () => {
    const { onRemove } = renderTiles([
      {
        id: "q1",
        text: "check [app.ts](file:///repo/src/app.ts)\ncarefully",
      },
      {
        id: "q2",
        text: "second selection",
        comment: "split by module",
      },
    ])
    const chips = screen.getAllByTestId("composer-quote-tile")
    expect(chips).toHaveLength(2)
    expect(chips[0]).toHaveTextContent("check app.ts carefully")
    expect(chips[0]).not.toHaveAttribute("data-has-comment")
    expect(chips[1]).toHaveAttribute("data-has-comment", "true")

    fireEvent.click(screen.getAllByTestId("composer-quote-remove")[0])
    expect(onRemove).toHaveBeenCalledWith("q1")
  })

  it("collapses beyond two chips behind an overflow toggle and expands on click", () => {
    renderTiles([
      { id: "q1", text: "quote one" },
      { id: "q2", text: "quote two" },
      { id: "q3", text: "quote three" },
      { id: "q4", text: "quote four" },
    ])
    expect(screen.getAllByTestId("composer-quote-tile")).toHaveLength(2)
    const overflow = screen.getByTestId("composer-quote-overflow")
    expect(overflow).toHaveAttribute("aria-expanded", "false")
    expect(overflow).toHaveTextContent("+2")

    fireEvent.click(overflow)
    expect(screen.getAllByTestId("composer-quote-tile")).toHaveLength(4)
    expect(overflow).toHaveAttribute("aria-expanded", "true")
  })

  it("opens the fallback inline comment editor above a chip and saves or deletes", () => {
    const { onSaveComment, onRemove } = renderTiles([
      { id: "q1", text: "fork, no reason to rebuild from scratch" },
    ])

    fireEvent.click(screen.getByTestId("composer-quote-chip-button"))
    const input = screen.getByTestId("selection-comment-input")
    fireEvent.change(input, { target: { value: "keep this fork" } })
    fireEvent.click(screen.getByTestId("selection-comment-save"))
    expect(onSaveComment).toHaveBeenCalledWith("q1", "keep this fork")

    fireEvent.click(screen.getByTestId("composer-quote-chip-button"))
    fireEvent.click(screen.getByTestId("selection-comment-delete"))
    expect(onRemove).toHaveBeenCalledWith("q1")
  })
})
