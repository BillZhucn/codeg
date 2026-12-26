import { act, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  BlockingPromptScrollArea,
  keepFocusedFieldVisibleInScroller,
  revealElementInNearestScroller,
} from "./blocking-prompt-scroll-area"

function mockRect(
  el: HTMLElement,
  rect: { top: number; height: number; left?: number; width?: number }
) {
  const left = rect.left ?? 0
  const width = rect.width ?? 320
  vi.spyOn(el, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        top: rect.top,
        bottom: rect.top + rect.height,
        left,
        right: left + width,
        width,
        height: rect.height,
        x: left,
        y: rect.top,
        toJSON: () => ({}),
      }) as DOMRect
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("keepFocusedFieldVisibleInScroller", () => {
  it("scrolls scrollTop without calling scrollIntoView when a focused input sits below the visible band", () => {
    const scroller = document.createElement("div")
    const input = document.createElement("input")
    scroller.appendChild(input)
    document.body.appendChild(scroller)

    try {
      scroller.scrollTop = 10
      mockRect(scroller, { top: 100, height: 240 })
      // Input sits at y=360..396 (56px below scroller bottom 340).
      mockRect(input, { top: 360, height: 36 })
      const scrollIntoView = vi.fn()
      input.scrollIntoView = scrollIntoView
      input.focus()

      expect(keepFocusedFieldVisibleInScroller(scroller)).toBe(true)
      // Safe bottom = 340 - 56 = 284; delta = 396 - 284 = 112.
      expect(scroller.scrollTop).toBe(122)
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      scroller.remove()
    }
  })

  it("scrolls up when a focused field sits above the scroller's top edge", () => {
    const scroller = document.createElement("div")
    const textarea = document.createElement("textarea")
    scroller.appendChild(textarea)
    document.body.appendChild(scroller)

    try {
      scroller.scrollTop = 120
      mockRect(scroller, { top: 100, height: 240 })
      mockRect(textarea, { top: 70, height: 48 })
      textarea.focus()

      expect(keepFocusedFieldVisibleInScroller(scroller)).toBe(true)
      // Safe top = 112; delta up = 112 - 70 = 42 -> 120 - 42 = 78.
      expect(scroller.scrollTop).toBe(78)
    } finally {
      scroller.remove()
    }
  })
})

describe("revealElementInNearestScroller", () => {
  it("reveals a newly opened drawer inside its nearest BlockingPromptScrollArea", () => {
    const { container } = render(
      <BlockingPromptScrollArea>
        <div data-testid="drawer">drawer</div>
      </BlockingPromptScrollArea>
    )
    const scroller = container.firstElementChild as HTMLElement
    const drawer = scroller.firstElementChild as HTMLElement
    scroller.scrollTop = 0
    mockRect(scroller, { top: 100, height: 220 })
    mockRect(drawer, { top: 260, height: 140 })

    expect(revealElementInNearestScroller(drawer)).toBe(true)
    // Safe bottom = 320 - 12 = 308; drawer bottom = 400 -> +92.
    expect(scroller.scrollTop).toBe(92)
  })
})

describe("BlockingPromptScrollArea", () => {
  it("keeps the focused input in view when the keyboard shrinks the scroller", () => {
    let resizeCallback: ResizeObserverCallback | null = null
    const OrigResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const { container, getByLabelText } = render(
        <BlockingPromptScrollArea>
          <input aria-label="Rule" />
        </BlockingPromptScrollArea>
      )
      const scroller = container.firstElementChild as HTMLElement
      const input = getByLabelText("Rule") as HTMLInputElement

      // Initially tall enough before the keyboard opens.
      mockRect(scroller, { top: 100, height: 500 })
      mockRect(input, { top: 380, height: 36 })
      input.focus()
      fireEvent.focusIn(input)

      // Keyboard slides up and shrinks the scroller to 240px.
      mockRect(scroller, { top: 100, height: 240 })
      act(() => {
        resizeCallback?.([], {} as ResizeObserver)
      })
      expect(scroller.scrollTop).toBeGreaterThan(0)
    } finally {
      globalThis.ResizeObserver = OrigResizeObserver
    }
  })
})
