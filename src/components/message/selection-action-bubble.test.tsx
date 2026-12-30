import { useRef, useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import katex from "katex"
import { NextIntlClientProvider } from "next-intl"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
  },
}))

import { SelectionActionBubble } from "./selection-action-bubble"
import { SelectionActionDockProvider } from "./selection-action-dock-context"
import { MobileUiProvider } from "@/contexts/mobile-ui-context"
import enMessages from "@/i18n/messages/en.json"
import { decorPartOf } from "@/lib/theme-decor/test-parts"

// The container's box. jsdom does no layout, so every rect the component reads
// is stubbed: the container via Element.prototype, the selection via the fake
// Range below.
const BOX = {
  top: 100,
  bottom: 600,
  left: 0,
  right: 400,
  width: 400,
  height: 500,
  x: 0,
  y: 100,
} as DOMRect

/** A selection rect 100px down from the container top — room for the bubble above. */
const SELECTION_RECT = {
  top: 200,
  bottom: 220,
  left: 100,
  right: 180,
  width: 80,
  height: 20,
  x: 100,
  y: 200,
} as DOMRect

const removeAllRanges = vi.fn()
const addRange = vi.fn()

/**
 * A stateful stand-in for the page selection, spied onto BOTH `window` and
 * `document` (the clipboard fallback in `lib/utils` reaches for
 * `document.getSelection`).
 *
 * Statefulness matters: `removeAllRanges` really empties it and `addRange`
 * really refills it, which is what lets a test tell "cleared and left cleared"
 * apart from "cleared, then handed back by the clipboard fallback's restore".
 */
function mockSelection(
  container: Node | null,
  text: string,
  rect: DOMRect = SELECTION_RECT,
  ends?: { start: Node; end: Node }
) {
  let cleared = false
  const getBoundingClientRect = vi.fn(() => rect)
  const range = {
    commonAncestorContainer: container,
    startContainer: ends?.start,
    endContainer: ends?.end,
    getBoundingClientRect,
    cloneRange: () => range,
  }
  const selection = {
    get isCollapsed() {
      return cleared || text.length === 0
    },
    get rangeCount() {
      return cleared || !container ? 0 : 1
    },
    getRangeAt: () => range,
    toString: () => (cleared ? "" : text),
    removeAllRanges: () => {
      cleared = true
      removeAllRanges()
    },
    addRange: () => {
      cleared = false
      addRange()
    },
  } as unknown as Selection
  vi.spyOn(window, "getSelection").mockReturnValue(selection)
  vi.spyOn(document, "getSelection").mockReturnValue(selection)
  return getBoundingClientRect
}

/** Fire the browser event the component listens on, inside `act`. */
function selectionChanged() {
  act(() => {
    fireEvent(document, new Event("selectionchange"))
  })
}

/**
 * Dispatch a pointer event carrying a real `button`. jsdom has no
 * `PointerEvent`, so RTL's `fireEvent.pointerDown` falls back to a bare `Event`
 * with no `button` property at all — which can't distinguish a left-click from
 * a right-click. `MouseEvent` implements `button` properly, and Blink dispatches
 * pointer events as a `PointerEvent` (a `MouseEvent` subclass), so this is the
 * faithful shape for the button-sensitive cases.
 */
function firePointer(
  type: "pointerdown" | "pointerup" | "pointercancel",
  target: Element,
  init: MouseEventInit & { pointerType?: string } = {}
) {
  const { pointerType, ...rest } = init
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    ...rest,
  })
  if (pointerType) {
    Object.defineProperty(event, "pointerType", { value: pointerType })
  }
  act(() => {
    target.dispatchEvent(event)
  })
}

/**
 * Stand-in for the host's ask composer: a question field and a send button
 * that hand the selection + question to `onAsk`, then close the bubble — the
 * contract `renderAskComposer` gives the real composer.
 */
function StubAskComposer({
  selection,
  close,
  onAsk,
}: {
  selection: string
  close: () => void
  onAsk: (selection: string, question: string) => void
}) {
  const [question, setQuestion] = useState("")
  return (
    <>
      <input
        aria-label="Question"
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
      />
      <button
        type="button"
        onClick={() => {
          onAsk(selection, question)
          close()
        }}
      >
        Send question
      </button>
    </>
  )
}

function Harness({
  onQuote,
  onAsk,
  isVisible = true,
}: {
  onQuote?: (text: string) => void
  onAsk?: (selection: string, question: string) => void
  isVisible?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const renderAskComposer = onAsk
    ? (selection: string, close: () => void) => (
        <StubAskComposer selection={selection} close={close} onAsk={onAsk} />
      )
    : undefined
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <div
        ref={ref}
        data-testid="box"
        style={isVisible ? undefined : { visibility: "hidden" }}
      >
        <p data-testid="para">hello world</p>
        <SelectionActionBubble
          containerRef={ref}
          isVisible={isVisible}
          onQuote={onQuote}
          renderAskComposer={renderAskComposer}
        />
      </div>
    </NextIntlClientProvider>
  )
}

/** Select `text`, open the ask composer, and hand back its input. */
function openAskComposer(container: HTMLElement, text = "hello") {
  mockSelection(container.querySelector("[data-testid=para]"), text)
  selectionChanged()
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Ask" }))
  })
  return screen.getByRole("textbox", { name: "Question" })
}

let rectSpy: MockInstance

/**
 * jsdom lays nothing out, so the toolbar's own width — which the edge clamp
 * depends on — reads 0. Stub it, and return a restore fn.
 */
function mockToolbarWidth(width: number) {
  const original = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetWidth"
  )
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get: () => width,
  })
  return () => {
    if (original) {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", original)
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)
        .offsetWidth
    }
  }
}

/**
 * Like {@link mockToolbarWidth}, but the toolbar reports a DIFFERENT width once
 * the ask composer replaces the button row — which is the whole reason the
 * clamp has to be recomputed when it opens. The mode is read off the element's
 * own content, so no test has to sequence the two widths by hand.
 */
function mockToolbarWidthByMode(buttonsWidth: number, askWidth: number) {
  const original = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetWidth"
  )
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.querySelector("input") ? askWidth : buttonsWidth
    },
  })
  return () => {
    if (original) {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", original)
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)
        .offsetWidth
    }
  }
}

beforeEach(() => {
  removeAllRanges.mockClear()
  addRange.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  rectSpy = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue(BOX)
})

afterEach(() => {
  rectSpy.mockRestore()
  vi.restoreAllMocks()
})

describe("SelectionActionBubble", () => {
  it("pauses per-frame layout reads while its mounted tab is hidden", () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(<Harness />)
      const readRect = mockSelection(
        container.querySelector("[data-testid=para]"),
        "hello"
      )
      selectionChanged()
      const toolbar = screen.getByRole("toolbar")
      expect(decorPartOf(toolbar, "menu")).toBe(toolbar)
      const initialTop = toolbar.style.top
      rerender(<Harness isVisible={false} />)
      readRect.mockClear()
      readRect.mockReturnValue({ ...SELECTION_RECT, top: 240, bottom: 260 })

      act(() => vi.advanceTimersByTime(80))
      expect(readRect).not.toHaveBeenCalled()

      rerender(<Harness />)
      act(() => vi.advanceTimersByTime(80))
      expect(readRect).toHaveBeenCalled()
      expect(screen.getByRole("toolbar").style.top).not.toBe(initialTop)
    } finally {
      vi.useRealTimers()
    }
  })

  it("goes idle once settled instead of polling layout every frame, and wakes on scroll or layout transition", () => {
    vi.useFakeTimers()
    try {
      const requestFrame = vi.spyOn(window, "requestAnimationFrame")
      const { container } = render(<Harness />)
      const readRect = mockSelection(
        container.querySelector("[data-testid=para]"),
        "hello"
      )
      selectionChanged()
      // Let the post-mount clamp frame settle.
      act(() => vi.advanceTimersByTime(80))
      requestFrame.mockClear()
      readRect.mockClear()

      // Staying idle with a selection must not schedule further frames.
      act(() => vi.advanceTimersByTime(500))
      expect(requestFrame).not.toHaveBeenCalled()
      expect(readRect).not.toHaveBeenCalled()

      // A scroll wakes the coalescer, repositions the bubble, then settles idle.
      readRect.mockReturnValue({ ...SELECTION_RECT, top: 250, bottom: 270 })
      act(() => {
        fireEvent(document, new Event("scroll"))
        vi.advanceTimersByTime(80)
      })
      expect(screen.getByRole("toolbar").style.top).toBe("142px")
      requestFrame.mockClear()
      act(() => vi.advanceTimersByTime(500))
      expect(requestFrame).not.toHaveBeenCalled()

      // Paint-only transitions (such as button hover color) must not wake rAF.
      const paintTransition = new Event("transitionrun", { bubbles: true })
      Object.defineProperty(paintTransition, "propertyName", { value: "color" })
      act(() => {
        document.body.dispatchEvent(paintTransition)
        vi.advanceTimersByTime(80)
      })
      expect(requestFrame).not.toHaveBeenCalled()

      // Layout transitions (such as a sliding sidebar) track per frame until end.
      const layoutStart = new Event("transitionrun", { bubbles: true })
      Object.defineProperty(layoutStart, "propertyName", { value: "width" })
      const layoutEnd = new Event("transitionend", { bubbles: true })
      Object.defineProperty(layoutEnd, "propertyName", { value: "width" })
      readRect.mockReturnValue({ ...SELECTION_RECT, top: 280, bottom: 300 })
      act(() => {
        document.body.dispatchEvent(layoutStart)
        vi.advanceTimersByTime(40)
      })
      expect(screen.getByRole("toolbar").style.top).toBe("172px")
      act(() => {
        document.body.dispatchEvent(layoutEnd)
        vi.advanceTimersByTime(80)
      })
      requestFrame.mockClear()
      act(() => vi.advanceTimersByTime(500))
      expect(requestFrame).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops scheduling frames while the ask composer owns the selection", () => {
    vi.useFakeTimers()
    try {
      const requestFrame = vi.spyOn(window, "requestAnimationFrame")
      const { container } = render(<Harness onAsk={vi.fn()} />)
      const input = openAskComposer(container)
      fireEvent.change(input, { target: { value: "What does this mean?" } })
      requestFrame.mockClear()

      act(() => vi.advanceTimersByTime(80))
      expect(requestFrame).not.toHaveBeenCalled()
      expect(input).toHaveValue("What does this mean?")
    } finally {
      vi.useRealTimers()
    }
  })

  it("renders nothing without a selection", () => {
    mockSelection(null, "")
    render(<Harness onQuote={vi.fn()} />)
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("renders nothing for a whitespace-only selection", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "  \n ")
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("ignores a selection made outside the container", () => {
    const outside = document.createElement("div")
    document.body.appendChild(outside)
    render(<Harness onQuote={vi.fn()} />)
    mockSelection(outside, "elsewhere")
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
    outside.remove()
  })

  it("shows copy and quote above the selection", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello")
    selectionChanged()

    const toolbar = screen.getByRole("toolbar")
    expect(screen.getByRole("button", { name: "Copy Text" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Quote" })).toBeTruthy()
    // Centred on the selection (140 = 100 + 80/2), pinned 8px above its top
    // (92 = 200 - 100 - 8) and pulled fully above by the transform.
    expect(toolbar.style.left).toBe("140px")
    expect(toolbar.style.top).toBe("92px")
    expect(toolbar.style.transform).toBe("translate(-50%, -100%)")
  })

  it("flips below a selection with no room above it", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello", {
      ...SELECTION_RECT,
      top: 110,
      bottom: 130,
      y: 110,
    } as DOMRect)
    selectionChanged()

    const toolbar = screen.getByRole("toolbar")
    expect(toolbar.style.top).toBe("38px") // 130 - 100 + 8
    expect(toolbar.style.transform).toBe("translate(-50%, 0)")
  })

  it("hides while the selection is scrolled out of the message area", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello", {
      ...SELECTION_RECT,
      top: 20,
      bottom: 40,
      y: 20,
    } as DOMRect)
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("omits the quote action when no quote handler is given", () => {
    const { container } = render(<Harness />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello")
    selectionChanged()

    expect(screen.getByRole("button", { name: "Copy Text" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Quote" })).toBeNull()
  })

  it("quotes the raw selected text, then clears the selection and hides", () => {
    const onQuote = vi.fn()
    const { container } = render(<Harness onQuote={onQuote} />)
    mockSelection(
      container.querySelector("[data-testid=para]"),
      "first line\nsecond line"
    )
    selectionChanged()

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    // The bubble hands over the selection verbatim — turning it into Markdown is
    // the host's job (buildQuotedMarkdown).
    expect(onQuote).toHaveBeenCalledWith("first line\nsecond line")
    expect(removeAllRanges).toHaveBeenCalled()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("copies the selected text, then clears the selection, hides and toasts", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello world")
    selectionChanged()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Text" }))
    })

    expect(writeText).toHaveBeenCalledWith("hello world")
    // The toolbar is gone, so the confirmation has to be a toast — there is no
    // button left to turn into a checkmark.
    expect(removeAllRanges).toHaveBeenCalled()
    expect(screen.queryByRole("toolbar")).toBeNull()
    expect(toastSuccess).toHaveBeenCalledWith("Copied")
    expect(toastError).not.toHaveBeenCalled()
  })

  it("toasts an error when the clipboard write fails", async () => {
    // Non-secure contexts (the web build over plain HTTP) have no
    // navigator.clipboard, and the legacy execCommand path can refuse too.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    })
    const execCommand = vi.fn().mockReturnValue(false)
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    })
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello world")
    selectionChanged()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Text" }))
    })

    expect(toastError).toHaveBeenCalledWith("Copy failed")
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.queryByRole("toolbar")).toBeNull()

    // This write went down the legacy path, which snapshots the page selection
    // around its hidden textarea and restores it afterwards. Because the bubble
    // clears the selection BEFORE starting the write, that snapshot is empty and
    // no restore is attempted at all — so nothing can hand the selection, and
    // with it the bubble, back.
    expect(execCommand).toHaveBeenCalledWith("copy")
    expect(addRange).not.toHaveBeenCalled()
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("survives a tap that clears the selection before the click lands", () => {
    // The touch path: no mousedown to preventDefault, so the tap itself drops
    // the selection. Tearing the bubble down on that selectionchange would
    // unmount the button before its click is dispatched.
    const onQuote = vi.fn()
    const { container } = render(<Harness onQuote={onQuote} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello")
    selectionChanged()

    const quote = screen.getByRole("button", { name: "Quote" })
    act(() => {
      fireEvent.pointerDown(quote)
    })
    mockSelection(null, "")
    selectionChanged()
    expect(screen.queryByRole("toolbar")).not.toBeNull()

    act(() => {
      fireEvent.pointerUp(quote)
      fireEvent.click(quote)
    })
    expect(onQuote).toHaveBeenCalledWith("hello")
  })

  it("keeps its whole box inside the container near the edges", () => {
    // The toolbar is centred on `x` by a -50% transform, so clamping the anchor
    // alone lets half of it hang past the edge, where the panel's
    // overflow-hidden shears it off (measured in Chrome: 35px of a button gone
    // in a 300px-wide tiled column).
    const restore = mockToolbarWidth(160) // half = 80, so x must stay in [88, 312]
    try {
      const { container } = render(<Harness onQuote={vi.fn()} />)
      const para = container.querySelector("[data-testid=para]")

      // Hard against the left edge of the 400px-wide container.
      mockSelection(para, "hello", {
        ...SELECTION_RECT,
        left: 0,
        right: 40,
        width: 40,
        x: 0,
      } as DOMRect)
      selectionChanged()
      // The first measure runs before the toolbar exists (offsetWidth 0), so it
      // takes a second pass — the frame loop's — to settle on the clamped value.
      selectionChanged()
      expect(screen.getByRole("toolbar").style.left).toBe("88px")

      // ...and against the right edge.
      mockSelection(para, "hello", {
        ...SELECTION_RECT,
        left: 360,
        right: 400,
        width: 40,
        x: 360,
      } as DOMRect)
      selectionChanged()
      expect(screen.getByRole("toolbar").style.left).toBe("312px")
    } finally {
      restore()
    }
  })

  it("centres a toolbar too wide to fit rather than clamping it off-screen", () => {
    const restore = mockToolbarWidth(900) // wider than the 400px container
    try {
      const { container } = render(<Harness onQuote={vi.fn()} />)
      mockSelection(container.querySelector("[data-testid=para]"), "hello")
      selectionChanged()
      selectionChanged()
      expect(screen.getByRole("toolbar").style.left).toBe("200px")
    } finally {
      restore()
    }
  })

  it.each([
    ["a cancelled press", "pointerCancel" as const, 0],
    ["a right-click", "pointerDown" as const, 2],
  ])("does not freeze tracking after %s inside it", (_label, kind, button) => {
    // Neither a pointercancel nor a right-click is followed by a `click`, so the
    // press-inside guard has nothing to release it unless these paths clear it
    // themselves — the bubble would stay stuck at its old coordinates.
    const { container } = render(<Harness onQuote={vi.fn()} />)
    const para = container.querySelector("[data-testid=para]")
    mockSelection(para, "hello")
    selectionChanged()
    const quote = screen.getByRole("button", { name: "Quote" })
    expect(screen.getByRole("toolbar").style.top).toBe("92px")

    if (kind === "pointerCancel") {
      firePointer("pointerdown", quote)
      firePointer("pointercancel", quote)
    } else {
      firePointer("pointerdown", quote, { button })
      firePointer("pointerup", quote, { button })
    }

    // Same selection, new geometry — as after a scroll.
    mockSelection(para, "hello", {
      ...SELECTION_RECT,
      top: 260,
      bottom: 280,
      y: 260,
    } as DOMRect)
    selectionChanged()
    expect(screen.getByRole("toolbar").style.top).toBe("152px")
  })

  it("keeps tracking the selection after a press on its chrome", async () => {
    // Regression (caught in a real browser): the tap guard above stayed armed
    // once the click had landed, so the bubble stopped following the text —
    // scrolling the thread left it stranded at its original coordinates.
    //
    // Pressing the toolbar's own padding rather than a button is what still
    // exercises this: both actions dismiss the bubble and clear the guard
    // themselves, so the shared `click` release only matters for a press that
    // runs no action at all.
    const { container } = render(<Harness onQuote={vi.fn()} />)
    const para = container.querySelector("[data-testid=para]")
    mockSelection(para, "hello")
    selectionChanged()
    expect(screen.getByRole("toolbar").style.top).toBe("92px")

    const toolbar = screen.getByRole("toolbar")
    await act(async () => {
      fireEvent.pointerDown(toolbar)
      fireEvent.pointerUp(toolbar)
      fireEvent.click(toolbar)
    })

    // Same selection, new geometry — as after a scroll.
    mockSelection(para, "hello", {
      ...SELECTION_RECT,
      top: 260,
      bottom: 280,
      y: 260,
    } as DOMRect)
    selectionChanged()
    expect(screen.getByRole("toolbar").style.top).toBe("152px") // 260 - 100 - 8
  })

  it("omits the ask action when no ask handler is given", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    mockSelection(container.querySelector("[data-testid=para]"), "hello")
    selectionChanged()

    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull()
  })

  it("swaps the buttons for the host's composer, holding the selection", () => {
    const onAsk = vi.fn()
    const { container } = render(<Harness onQuote={vi.fn()} onAsk={onAsk} />)
    const input = openAskComposer(container, "first line\nsecond line")

    // The composer replaces the actions — the toolbar can't do both at once.
    expect(screen.queryByRole("button", { name: "Copy Text" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Quote" })).toBeNull()
    expect(screen.getByRole("dialog", { name: "Ask" })).toBeTruthy()

    act(() => {
      fireEvent.change(input, { target: { value: "what does this mean?" } })
      fireEvent.click(screen.getByRole("button", { name: "Send question" }))
    })

    // The selection goes over verbatim — quoting it is the composer's job —
    // and the composer's `close` takes the bubble and the selection down.
    expect(onAsk).toHaveBeenCalledWith(
      "first line\nsecond line",
      "what does this mean?"
    )
    expect(removeAllRanges).toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("keeps the composer up after focusing it drops the page selection", () => {
    // Focusing the composer collapses the page selection, and the frame loop /
    // selectionchange tracker would measure nothing and unmount the composer
    // the user is typing into. Opening it freezes both.
    const onAsk = vi.fn()
    const { container } = render(<Harness onAsk={onAsk} />)
    const input = openAskComposer(container)

    mockSelection(null, "")
    selectionChanged()
    expect(screen.queryByRole("textbox")).not.toBeNull()
    expect(screen.getByRole("dialog").style.top).toBe("92px")

    act(() => {
      fireEvent.change(input, { target: { value: "still here?" } })
      fireEvent.click(screen.getByRole("button", { name: "Send question" }))
    })
    // The text was captured when the composer opened, so it survives the
    // selection going away underneath.
    expect(onAsk).toHaveBeenCalledWith("hello", "still here?")
  })

  it.each([
    [
      "Escape",
      (input: HTMLElement) => {
        act(() => {
          fireEvent.keyDown(input, { key: "Escape" })
        })
      },
    ],
    [
      "a press elsewhere in the page",
      (_input: HTMLElement, container: HTMLElement) => {
        act(() => {
          fireEvent.pointerDown(
            container.querySelector("[data-testid=para]") as Element
          )
        })
      },
    ],
  ])("abandons the question on %s", (_label, cancel) => {
    const onAsk = vi.fn()
    const { container } = render(<Harness onAsk={onAsk} />)
    const input = openAskComposer(container)
    act(() => {
      fireEvent.change(input, { target: { value: "never mind" } })
    })

    cancel(input, container)

    expect(onAsk).not.toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("stays open for a press in an overlay portalled out of the composer", () => {
    // The composer's `@` panel, mode menu and tooltips hang off <body>, outside
    // the bubble; picking from one is working in the composer, not leaving it.
    const { container } = render(<Harness onAsk={vi.fn()} />)
    openAskComposer(container)
    const portal = document.createElement("div")
    document.body.appendChild(portal)
    try {
      act(() => {
        fireEvent.pointerDown(portal)
      })
      expect(screen.queryByRole("dialog")).not.toBeNull()
    } finally {
      portal.remove()
    }
  })

  it("leaves an Escape the composer already handled alone", () => {
    // Escape closing the composer's own `@` / `/` panel must not also throw
    // the whole question away.
    const { container } = render(<Harness onAsk={vi.fn()} />)
    const input = openAskComposer(container)
    input.addEventListener("keydown", (event) => event.preventDefault())

    act(() => {
      fireEvent.keyDown(input, { key: "Escape" })
    })

    expect(screen.queryByRole("dialog")).not.toBeNull()
  })

  it("opens a fresh composer after one was abandoned", () => {
    // The abandoned text must not come back with the next selection — the
    // composer is per-question, not a persistent draft.
    const { container } = render(<Harness onAsk={vi.fn()} />)
    const input = openAskComposer(container)
    act(() => {
      fireEvent.change(input, { target: { value: "never mind" } })
      fireEvent.keyDown(input, { key: "Escape" })
    })

    expect(openAskComposer(container)).toHaveProperty("value", "")
  })

  it("re-clamps for the wider question box before it freezes", () => {
    // The composer is much wider than the button row, and the frame loop is
    // frozen from the moment it opens — so opening it is the last chance to keep
    // it off the container edge, where overflow-hidden would shear it.
    //
    // 160 wide → half 80 → x clamped into [88, 312];
    // 300 wide → half 150 → x clamped into [158, 242].
    const restore = mockToolbarWidthByMode(160, 300)
    try {
      const { container } = render(<Harness onAsk={vi.fn()} />)
      // Hard against the container's left edge, so both clamps actually bite.
      mockSelection(container.querySelector("[data-testid=para]"), "hello", {
        ...SELECTION_RECT,
        left: 0,
        right: 40,
        width: 40,
        x: 0,
      } as DOMRect)
      selectionChanged()
      // The first measure runs before the toolbar exists (offsetWidth 0), so the
      // clamped value settles on the second pass.
      selectionChanged()
      expect(screen.getByRole("toolbar").style.left).toBe("88px")

      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Ask" }))
      })
      expect(screen.getByRole("dialog").style.left).toBe("158px")
    } finally {
      restore()
    }
  })

  it("stays hidden while a drag is in flight and appears on release", () => {
    const { container } = render(<Harness onQuote={vi.fn()} />)
    const para = container.querySelector("[data-testid=para]")

    act(() => {
      fireEvent.pointerDown(document)
    })
    mockSelection(para, "hello")
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()

    // pointerup re-reads the finalised selection on the next task.
    vi.useFakeTimers()
    try {
      act(() => {
        fireEvent.pointerUp(document)
        vi.runAllTimers()
      })
    } finally {
      vi.useRealTimers()
    }
    expect(screen.getByRole("toolbar")).toBeTruthy()
  })
})

describe("a selection made by finger or pen", () => {
  const touch = { pointerType: "touch" }

  /** What a long press on a word comes to: the press, then the selection. */
  function selectByFinger(para: Element, text = "hello") {
    firePointer("pointerdown", para, touch)
    mockSelection(para, text)
    selectionChanged()
  }

  it("docks at the foot of the messages, keeping Copy for formatted selections", () => {
    render(<Harness onQuote={vi.fn()} onAsk={vi.fn()} />)
    selectByFinger(screen.getByTestId("para"))
    const bar = screen.getByRole("toolbar")
    // Nowhere near the selection, where the system's own bubble is.
    expect(bar).toHaveAttribute("data-selection-docked", "container")
    expect(screen.getByRole("button", { name: "Copy Text" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Quote" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Ask" })).toBeTruthy()
  })

  it("keeps the bar while a finger scrolls, and drops it with the selection", () => {
    render(<Harness onQuote={vi.fn()} />)
    const para = screen.getByTestId("para")
    selectByFinger(para)
    const bar = screen.getByRole("toolbar")
    firePointer("pointerdown", para, touch)
    expect(screen.getByRole("toolbar")).toBe(bar)
    // Out of the message area it is still what the bar is about.
    mockSelection(para, "hello", {
      ...SELECTION_RECT,
      top: 0,
      bottom: 20,
      y: 0,
    } as DOMRect)
    selectionChanged()
    expect(screen.getByRole("toolbar")).toBe(bar)
    mockSelection(null, "")
    selectionChanged()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("quotes what is selected by the time the bar is pressed", () => {
    const onQuote = vi.fn()
    render(<Harness onQuote={onQuote} />)
    const para = screen.getByTestId("para")
    selectByFinger(para)
    // A handle dragged further: no press reaches the page.
    mockSelection(para, "hello world")
    selectionChanged()
    const quote = screen.getByRole("button", { name: "Quote" })
    firePointer("pointerdown", quote, touch)
    mockSelection(null, "")
    selectionChanged()
    act(() => {
      fireEvent.click(quote)
    })
    expect(onQuote).toHaveBeenCalledWith("hello world")
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("opens the question where the bar was", () => {
    render(<Harness onAsk={vi.fn()} />)
    selectByFinger(screen.getByTestId("para"))
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Ask" }))
    })
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAttribute("data-selection-docked", "container")
    expect(dialog.style.top).toBe("")
  })

  it("keeps copy available to pen users", () => {
    render(<Harness />)
    const para = screen.getByTestId("para")
    firePointer("pointerdown", para, { pointerType: "pen" })
    mockSelection(para, "hello")
    selectionChanged()
    expect(screen.getByRole("toolbar")).toHaveAttribute(
      "data-selection-docked",
      "container"
    )
    expect(screen.getByRole("button", { name: "Copy Text" })).toBeTruthy()
  })

  it("is back at the selection for the mouse", () => {
    render(<Harness onQuote={vi.fn()} />)
    const para = screen.getByTestId("para")
    selectByFinger(para)
    firePointer("pointerdown", para, { pointerType: "mouse" })
    expect(screen.queryByRole("toolbar")).toBeNull()
    vi.useFakeTimers()
    try {
      firePointer("pointerup", para, { pointerType: "mouse" })
      act(() => {
        vi.runAllTimers()
      })
    } finally {
      vi.useRealTimers()
    }
    expect(screen.getByRole("toolbar").style.top).toBe("92px")
    expect(screen.getByRole("button", { name: "Copy Text" })).toBeTruthy()
  })
})

describe("checking a selected sentence (10.3)", () => {
  function CheckHarness({
    onCheck,
  }: {
    onCheck?: (text: string, from: Element) => void
  }) {
    const ref = useRef<HTMLDivElement>(null)
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <div ref={ref} data-testid="box">
          <div data-check-key="reply-1" data-testid="reply">
            <p data-testid="one">The build passes.</p>
            <p data-testid="two">The tests pass.</p>
          </div>
          <div data-check-key="reply-2" data-testid="other">
            <p data-testid="three">Another reply.</p>
          </div>
          <p data-testid="outside">Not a reply.</p>
          <SelectionActionBubble containerRef={ref} onCheck={onCheck} />
        </div>
      </NextIntlClientProvider>
    )
  }

  function select(start: string, end: string, text: string) {
    const a = screen.getByTestId(start).firstChild as Node
    const b = screen.getByTestId(end).firstChild as Node
    mockSelection(screen.getByTestId("box"), text, SELECTION_RECT, {
      start: a,
      end: b,
    })
    selectionChanged()
  }

  it("is offered for a selection within one reply, and hands over that reply", () => {
    const onCheck = vi.fn()
    render(<CheckHarness onCheck={onCheck} />)
    select("one", "two", "passes. The tests")
    const button = screen.getByRole("button", { name: "Check" })
    act(() => {
      fireEvent.click(button)
    })
    expect(onCheck).toHaveBeenCalledTimes(1)
    expect(onCheck.mock.calls[0][0]).toBe("passes. The tests")
    expect(onCheck.mock.calls[0][1]).toBe(screen.getByTestId("reply"))
    // The bubble is gone and the selection dropped, as for every action.
    expect(screen.queryByRole("toolbar")).toBeNull()
    expect(removeAllRanges).toHaveBeenCalled()
  })

  it("re-clamps against the edge when the Check action widens the row", async () => {
    // Moving the selection without a press (Shift+arrow) re-measures with the
    // row as it was; the Check button that then appears widens it, and nothing
    // but the row's own content changing says so.
    vi.useFakeTimers()
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth"
    )
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.querySelectorAll("button").length * 60
      },
    })
    try {
      render(<CheckHarness onCheck={vi.fn()} />)
      const nearRight = {
        ...SELECTION_RECT,
        left: 360,
        right: 400,
        width: 40,
        x: 360,
      } as DOMRect
      const pick = (start: string, end: string) =>
        mockSelection(screen.getByTestId("box"), "text", nearRight, {
          start: screen.getByTestId(start).firstChild as Node,
          end: screen.getByTestId(end).firstChild as Node,
        })
      // Across two replies: Copy alone (60px wide, half = 30).
      pick("two", "three")
      selectionChanged()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80)
      })
      expect(screen.getByRole("toolbar").style.left).toBe("362px")

      // Within one reply: Copy + Check (120px wide, half = 60).
      pick("one", "two")
      selectionChanged()
      expect(screen.getByRole("button", { name: "Check" })).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80)
      })
      expect(screen.getByRole("toolbar").style.left).toBe("332px")
    } finally {
      vi.useRealTimers()
      if (original) {
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", original)
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)
          .offsetWidth
      }
    }
  })

  it("is not offered across two replies, outside one, or where it is not wanted", () => {
    const onCheck = vi.fn()
    const { unmount } = render(<CheckHarness onCheck={onCheck} />)
    select("two", "three", "pass. Another")
    expect(screen.getByRole("toolbar")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull()
    select("outside", "outside", "Not a")
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull()
    unmount()
    render(<CheckHarness />)
    select("one", "one", "The build")
    expect(screen.getByRole("toolbar")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull()
  })

  it("extracts clean KaTeX TeX for Ask, Quote, and Copy", async () => {
    const onQuote = vi.fn()
    const onAsk = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const mathHtml = katex.renderToString("\\alpha^*", { throwOnError: false })

    function KatexHarness() {
      const ref = useRef<HTMLDivElement>(null)
      return (
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <div ref={ref} data-testid="box">
            <p
              data-testid="math-para"
              dangerouslySetInnerHTML={{
                __html: `全局复标量漂移（${mathHtml} 拟合）`,
              }}
            />
            <SelectionActionBubble
              containerRef={ref}
              onQuote={onQuote}
              renderAskComposer={(selection, close) => (
                <StubAskComposer
                  selection={selection}
                  close={close}
                  onAsk={onAsk}
                />
              )}
            />
          </div>
        </NextIntlClientProvider>
      )
    }

    const { container } = render(<KatexHarness />)
    const box = container.querySelector<HTMLElement>("[data-testid=box]")!
    const para = container.querySelector<HTMLElement>(
      "[data-testid=math-para]"
    )!
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue(BOX)

    const range = document.createRange()
    range.selectNodeContents(para)
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue(SELECTION_RECT)

    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => "全局复标量漂移（α\n*\n*\n* 拟合）",
      removeAllRanges,
      addRange,
    } as unknown as Selection
    vi.spyOn(window, "getSelection").mockReturnValue(selection)
    vi.spyOn(document, "getSelection").mockReturnValue(selection)

    selectionChanged()

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Ask" }))
    })
    fireEvent.change(screen.getByLabelText("Question"), {
      target: { value: "explain" },
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Send question" }))
    })
    expect(onAsk).toHaveBeenCalledWith(
      "全局复标量漂移（$\\alpha^*$ 拟合）",
      "explain"
    )

    selectionChanged()
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })
    expect(onQuote).toHaveBeenCalledWith("全局复标量漂移（$\\alpha^*$ 拟合）")

    selectionChanged()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Text" }))
    })
    expect(writeText).toHaveBeenCalledWith("全局复标量漂移（$\\alpha^*$ 拟合）")
  })

  it("passes the captured turn selection anchor to onQuote when selecting inside a data-quote-turn-id turn", () => {
    const onQuote = vi.fn()
    function TurnHarness() {
      const ref = useRef<HTMLDivElement>(null)
      return (
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <div ref={ref} data-testid="turn-box">
            <div data-quote-turn-id="turn-99">
              <p data-testid="turn-para">
                Keep this fork and split 86 conflicts
              </p>
            </div>
            <SelectionActionBubble containerRef={ref} onQuote={onQuote} />
          </div>
        </NextIntlClientProvider>
      )
    }

    render(<TurnHarness />)
    const paraText = screen.getByTestId("turn-para").firstChild as Text
    const range = document.createRange()
    range.setStart(paraText, 5)
    range.setEnd(paraText, 14)
    range.getBoundingClientRect = () => SELECTION_RECT
    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => "this fork",
      removeAllRanges,
    } as unknown as Selection
    vi.spyOn(window, "getSelection").mockReturnValue(selection)

    selectionChanged()
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    expect(onQuote).toHaveBeenCalledWith(
      "this fork",
      expect.objectContaining({
        turnId: "turn-99",
        startOffset: 5,
        endOffset: 14,
        exact: "this fork",
      })
    )
  })
})

describe("mobile & touch docked selection bar and iOS selection recovery", () => {
  function fireTouchPointer(
    type: "pointerdown" | "pointerup" | "pointercancel",
    target: Element,
    pointerType: "touch" | "mouse" = "touch"
  ) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, "pointerType", { value: pointerType })
    act(() => {
      target.dispatchEvent(event)
    })
  }

  function MobileDockHarness({
    mobile = true,
    withComposerDock = true,
    onQuote,
    onAsk,
  }: {
    mobile?: boolean
    withComposerDock?: boolean
    onQuote?: (text: string) => void
    onAsk?: (selection: string, question: string) => void
  }) {
    const boxRef = useRef<HTMLDivElement>(null)
    const [dockEl, setDockEl] = useState<HTMLDivElement | null>(null)
    const renderAskComposer = onAsk
      ? (selection: string, close: () => void) => (
          <StubAskComposer selection={selection} close={close} onAsk={onAsk} />
        )
      : undefined
    const content = (
      <SelectionActionDockProvider value={withComposerDock ? dockEl : null}>
        <div ref={boxRef} data-testid="box">
          <p data-testid="para">hello mobile selection</p>
          <SelectionActionBubble
            containerRef={boxRef}
            onQuote={onQuote}
            renderAskComposer={renderAskComposer}
          />
        </div>
        {withComposerDock && (
          <div data-testid="composer-host">
            <div data-testid="composer-input">composer</div>
            <div ref={setDockEl} data-testid="composer-dock-slot" />
          </div>
        )}
      </SelectionActionDockProvider>
    )
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {mobile ? <MobileUiProvider>{content}</MobileUiProvider> : content}
      </NextIntlClientProvider>
    )
  }

  it("portals into the composer dock overlay on mobile and dismisses cleanly via Close", () => {
    const onQuote = vi.fn()
    render(<MobileDockHarness onQuote={onQuote} />)
    mockSelection(screen.getByTestId("para"), "hello mobile")
    selectionChanged()

    const toolbar = screen.getByRole("toolbar")
    expect(toolbar).toHaveAttribute("data-selection-docked", "composer")
    expect(screen.getByTestId("composer-dock-slot")).toContainElement(toolbar)
    expect(screen.getByTestId("box")).not.toContainElement(toolbar)

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Close" }))
    })
    expect(removeAllRanges).toHaveBeenCalled()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("falls back to bottom-docking inside the transcript container when no composer dock exists", () => {
    render(<MobileDockHarness withComposerDock={false} onQuote={vi.fn()} />)
    mockSelection(screen.getByTestId("para"), "hello mobile")
    selectionChanged()

    const toolbar = screen.getByRole("toolbar")
    expect(toolbar).toHaveAttribute("data-selection-docked", "container")
    expect(screen.getByTestId("box")).toContainElement(toolbar)
    expect(toolbar.style.bottom).toBe("12px")
    expect(toolbar.style.left).toBe("50%")
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
  })

  it("opens the Ask composer docked inside the transcript container rather than inside the composer slot", () => {
    const onAsk = vi.fn()
    render(<MobileDockHarness onAsk={onAsk} />)
    mockSelection(screen.getByTestId("para"), "hello mobile")
    selectionChanged()

    const askButton = screen.getByRole("button", { name: "Ask" })
    fireTouchPointer("pointerdown", askButton, "touch")
    // Touch tap clears selection before click lands.
    mockSelection(null, "")
    selectionChanged()
    act(() => {
      fireTouchPointer("pointerup", askButton, "touch")
      fireEvent.click(askButton)
    })

    const dialog = screen.getByRole("dialog", { name: "Ask" })
    expect(dialog).toHaveAttribute("data-selection-docked", "container")
    expect(screen.getByTestId("box")).toContainElement(dialog)
    expect(screen.getByTestId("composer-dock-slot")).not.toContainElement(
      dialog
    )
    expect(dialog.style.bottom).toBe("8px")

    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "explain?" },
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Send question" }))
    })
    expect(onAsk).toHaveBeenCalledWith("hello mobile", "explain?")
  })

  it("shows immediately on iOS long-press selection even when WKWebView swallows pointerup and pointercancel", () => {
    render(<MobileDockHarness onQuote={vi.fn()} />)
    const para = screen.getByTestId("para")

    // Long-press starts with touch pointerdown; iOS UIKit then claims the
    // gesture for native text selection and omits pointerup/pointercancel.
    fireTouchPointer("pointerdown", para, "touch")
    mockSelection(para, "hello mobile")
    selectionChanged()

    const toolbar = screen.getByRole("toolbar")
    expect(toolbar).toHaveAttribute("data-selection-docked", "composer")

    // Grabbing a native selection handle can dispatch another touch pointerdown
    // without pointerup; the bar must stay up and track the updated selection.
    fireTouchPointer("pointerdown", para, "touch")
    mockSelection(para, "hello mobile selection")
    selectionChanged()

    const quote = screen.getByRole("button", { name: "Quote" })
    expect(quote).toBeTruthy()
  })

  it("recovers if a touch press starts inside the toolbar and lifts without a click", () => {
    vi.useFakeTimers()
    try {
      render(<MobileDockHarness onQuote={vi.fn()} />)
      const para = screen.getByTestId("para")
      mockSelection(para, "hello")
      selectionChanged()

      const quote = screen.getByRole("button", { name: "Quote" })
      fireTouchPointer("pointerdown", quote, "touch")
      // Finger slides off and lifts without dispatching `click`.
      fireTouchPointer("pointerup", para, "touch")

      act(() => {
        vi.advanceTimersByTime(150)
      })

      mockSelection(para, "")
      selectionChanged()
      expect(screen.queryByRole("toolbar")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("falls back to getClientRects when WebKit reports an all-zero bounding rect", () => {
    render(<MobileDockHarness onQuote={vi.fn()} />)
    const para = screen.getByTestId("para")
    const zeroRect = {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
    } as DOMRect
    const range = {
      commonAncestorContainer: para,
      getBoundingClientRect: () => zeroRect,
      getClientRects: () => [SELECTION_RECT],
      cloneRange: () => range,
    }
    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => "hello",
      removeAllRanges,
    } as unknown as Selection
    vi.spyOn(window, "getSelection").mockReturnValue(selection)

    selectionChanged()
    expect(screen.getByRole("toolbar")).toBeTruthy()
  })

  it("switches to docked bar on touch input and back to floating bubble on mouse input", () => {
    render(<MobileDockHarness mobile={false} onQuote={vi.fn()} />)
    const para = screen.getByTestId("para")

    // Touch input switches to composer-docked mode.
    fireTouchPointer("pointerdown", para, "touch")
    mockSelection(para, "hello")
    selectionChanged()
    expect(screen.getByRole("toolbar")).toHaveAttribute(
      "data-selection-docked",
      "composer"
    )

    // Subsequent mouse drag-select returns to desktop floating bubble.
    vi.useFakeTimers()
    try {
      fireTouchPointer("pointerdown", para, "mouse")
      mockSelection(para, "hello")
      fireTouchPointer("pointerup", para, "mouse")
      act(() => {
        vi.runAllTimers()
      })
    } finally {
      vi.useRealTimers()
    }
    const toolbar = screen.getByRole("toolbar")
    expect(toolbar).not.toHaveAttribute("data-selection-docked")
    expect(toolbar.style.top).toBe("92px")
  })

  it("preserves toolbar mode across hybrid mouse-select/touch-tap and touch-select/mouse-click presses", () => {
    const onQuote = vi.fn()
    render(<MobileDockHarness mobile={false} onQuote={onQuote} />)
    const para = screen.getByTestId("para")

    // 1) Select with mouse (floating toolbar), then tap Quote with touch:
    //    must NOT remount into the composer dock before click lands.
    mockSelection(para, "mouse picked")
    selectionChanged()
    const floatingToolbar = screen.getByRole("toolbar")
    expect(floatingToolbar).not.toHaveAttribute("data-selection-docked")
    const floatingQuote = screen.getByRole("button", { name: "Quote" })

    act(() => {
      floatingQuote.dispatchEvent(new Event("touchstart", { bubbles: true }))
    })
    fireTouchPointer("pointerdown", floatingQuote, "touch")
    expect(screen.getByRole("toolbar")).toBe(floatingToolbar)
    expect(floatingQuote.isConnected).toBe(true)

    fireTouchPointer("pointerup", floatingQuote, "touch")
    act(() => {
      fireEvent.click(floatingQuote)
    })
    expect(onQuote).toHaveBeenLastCalledWith("mouse picked")

    // 2) Select with touch (composer-docked toolbar), then click Quote with mouse:
    //    must NOT switch back to floating bubble before click lands.
    fireTouchPointer("pointerdown", para, "touch")
    mockSelection(para, "touch picked")
    selectionChanged()
    const dockedToolbar = screen.getByRole("toolbar")
    expect(dockedToolbar).toHaveAttribute("data-selection-docked", "composer")
    const dockedQuote = screen.getByRole("button", { name: "Quote" })

    fireTouchPointer("pointerdown", dockedQuote, "mouse")
    expect(screen.getByRole("toolbar")).toBe(dockedToolbar)
    expect(dockedQuote.isConnected).toBe(true)

    fireTouchPointer("pointerup", dockedQuote, "mouse")
    act(() => {
      fireEvent.click(dockedQuote)
    })
    expect(onQuote).toHaveBeenLastCalledWith("touch picked")
  })
})
