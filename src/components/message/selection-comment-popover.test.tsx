import { useRef, useState } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { ComposerQuoteTiles } from "@/components/chat/composer/composer-quote-tiles"
import enMessages from "@/i18n/messages/en.json"
import {
  captureQuoteSelectionAnchor,
  QUOTE_TURN_ATTR,
} from "@/lib/selection-quote-anchor"
import {
  TranscriptQuoteAnnotations,
  type TranscriptQuoteAnnotationItem,
} from "./selection-comment-popover"

const CONTAINER_RECT = {
  left: 0,
  top: 0,
  right: 640,
  bottom: 480,
  width: 640,
  height: 480,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect

const RANGE_RECT = {
  left: 80,
  top: 180,
  right: 360,
  bottom: 202,
  width: 280,
  height: 22,
  x: 80,
  y: 180,
  toJSON: () => ({}),
} as DOMRect

function Harness({
  quotes,
  activeQuoteId,
  onActiveQuoteChange = vi.fn(),
  onSaveComment = vi.fn(),
  onRemoveQuote = vi.fn(),
}: {
  quotes: TranscriptQuoteAnnotationItem[]
  activeQuoteId: string | null
  onActiveQuoteChange?: (id: string | null) => void
  onSaveComment?: (id: string, comment: string) => void
  onRemoveQuote?: (id: string) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <div ref={containerRef} data-testid="transcript-box">
        <div {...{ [QUOTE_TURN_ATTR]: "turn-1" }}>
          <p data-testid="p1">
            First paragraph about keeping the fork and customizations.
          </p>
          <p data-testid="p2">
            Second paragraph about 86 merge conflicts across ACP and parsers.
          </p>
        </div>
        <TranscriptQuoteAnnotations
          containerRef={containerRef}
          quotes={quotes}
          activeQuoteId={activeQuoteId}
          onActiveQuoteChange={onActiveQuoteChange}
          onSaveComment={onSaveComment}
          onRemoveQuote={onRemoveQuote}
        />
      </div>
    </NextIntlClientProvider>
  )
}

describe("TranscriptQuoteAnnotations", () => {
  it("preserves a comment saved from a composer chip without a transcript anchor", () => {
    const saved = vi.fn()
    function UnanchoredQuote() {
      const [active, setActive] = useState<string | null>(null)
      const [comment, setComment] = useState("old note")
      const quotes = [{ id: "q1", text: "recalled quote", comment }]
      const save = (id: string, text: string) => {
        saved(id, text)
        setComment(text)
      }
      return (
        <>
          <Harness
            quotes={quotes}
            activeQuoteId={active}
            onActiveQuoteChange={setActive}
            onSaveComment={save}
          />
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <ComposerQuoteTiles
              quotes={quotes}
              activeQuoteId={active}
              onActiveQuoteChange={setActive}
              onSaveComment={save}
              onRemove={vi.fn()}
            />
          </NextIntlClientProvider>
        </>
      )
    }

    render(<UnanchoredQuote />)
    const chip = screen.getByTestId("composer-quote-chip-button")
    fireEvent.click(chip)
    const input = screen.getByTestId("selection-comment-input")
    expect(input).toHaveValue("old note")
    fireEvent.change(input, { target: { value: "new note" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(saved).toHaveBeenCalledExactlyOnceWith("q1", "new note")
    expect(chip.title).toContain("new note")
  })

  it("paints inline highlights, numbered pins (1, 2), and saves or deletes via the floating comment popover", async () => {
    const origGetClientRects = Range.prototype.getClientRects
    const origGetBoundingClientRect = Range.prototype.getBoundingClientRect
    Range.prototype.getClientRects = () =>
      [RANGE_RECT] as unknown as DOMRectList
    Range.prototype.getBoundingClientRect = () => RANGE_RECT

    try {
      const onActiveQuoteChange = vi.fn()
      const onSaveComment = vi.fn()
      const onRemoveQuote = vi.fn()

      const view = render(
        <Harness
          quotes={[]}
          activeQuoteId={null}
          onActiveQuoteChange={onActiveQuoteChange}
          onSaveComment={onSaveComment}
          onRemoveQuote={onRemoveQuote}
        />
      )
      const box = screen.getByTestId("transcript-box")
      box.getBoundingClientRect = () => CONTAINER_RECT
      const p1Text = screen.getByTestId("p1").firstChild as Text
      const p2Text = screen.getByTestId("p2").firstChild as Text

      const r1 = document.createRange()
      r1.setStart(p1Text, 22)
      r1.setEnd(p1Text, 38)
      const anchor1 = captureQuoteSelectionAnchor(r1, box)!

      const r2 = document.createRange()
      r2.setStart(p2Text, 23)
      r2.setEnd(p2Text, 41)
      const anchor2 = captureQuoteSelectionAnchor(r2, box)!

      const items: TranscriptQuoteAnnotationItem[] = [
        { id: "q1", text: anchor1.exact, anchor: anchor1 },
        { id: "q2", text: anchor2.exact, anchor: anchor2 },
      ]

      view.rerender(
        <Harness
          quotes={items}
          activeQuoteId="q2"
          onActiveQuoteChange={onActiveQuoteChange}
          onSaveComment={onSaveComment}
          onRemoveQuote={onRemoveQuote}
        />
      )

      const pins = screen.getAllByTestId("transcript-quote-pin")
      expect(pins).toHaveLength(2)
      expect(pins[0]).toHaveTextContent("1")
      expect(pins[1]).toHaveTextContent("2")
      expect(screen.getAllByTestId("transcript-quote-highlight")).toHaveLength(
        2
      )

      // Floating comment popover is open for q2: Enter saves and closes.
      const input = screen.getByTestId("selection-comment-input")
      fireEvent.change(input, { target: { value: "split into modules" } })
      fireEvent.keyDown(input, { key: "Enter", shiftKey: false })
      expect(onSaveComment).toHaveBeenCalledWith("q2", "split into modules")
      expect(onActiveQuoteChange).toHaveBeenCalledWith(null)

      // Trash deletes the quote annotation altogether.
      fireEvent.click(screen.getByTestId("selection-comment-delete"))
      expect(onRemoveQuote).toHaveBeenCalledWith("q2")

      // Typing a draft in q2 and clicking pin 1 directly preserves q2's pending draft before switching.
      onSaveComment.mockClear()
      view.rerender(
        <Harness
          quotes={items}
          activeQuoteId="q2"
          onActiveQuoteChange={onActiveQuoteChange}
          onSaveComment={onSaveComment}
          onRemoveQuote={onRemoveQuote}
        />
      )
      fireEvent.change(screen.getByTestId("selection-comment-input"), {
        target: { value: "unsaved comment before switching pins" },
      })
      view.rerender(
        <Harness
          quotes={items}
          activeQuoteId="q1"
          onActiveQuoteChange={onActiveQuoteChange}
          onSaveComment={onSaveComment}
          onRemoveQuote={onRemoveQuote}
        />
      )
      expect(onSaveComment).toHaveBeenCalledWith(
        "q2",
        "unsaved comment before switching pins",
        { focusComposer: false }
      )

      // Wheel-scrolling the active selection out of view commits the pending draft so remounting retains it.
      onSaveComment.mockClear()
      fireEvent.change(screen.getByTestId("selection-comment-input"), {
        target: { value: "draft typed before scrolling offscreen" },
      })
      const offscreenRect = {
        ...RANGE_RECT,
        top: -60,
        bottom: -38,
        y: -60,
      } as DOMRect
      Range.prototype.getClientRects = () =>
        [offscreenRect] as unknown as DOMRectList
      Range.prototype.getBoundingClientRect = () => offscreenRect
      fireEvent.scroll(box)
      await waitFor(() =>
        expect(onSaveComment).toHaveBeenCalledWith(
          "q1",
          "draft typed before scrolling offscreen",
          { focusComposer: false }
        )
      )
    } finally {
      Range.prototype.getClientRects = origGetClientRects
      Range.prototype.getBoundingClientRect = origGetBoundingClientRect
    }
  })
})
