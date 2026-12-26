import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { readKeyboardInset, useKeyboardInset } from "./use-keyboard-inset"

function win(extra: Record<string, unknown>): Window {
  return {
    innerHeight: 800,
    visualViewport: null,
    ...extra,
  } as unknown as Window
}

describe("readKeyboardInset", () => {
  it("is what the visual viewport leaves of the layout one", () => {
    expect(
      readKeyboardInset(win({ visualViewport: { height: 500, offsetTop: 0 } }))
    ).toBe(300)
    // Scrolled while the keyboard is up.
    expect(
      readKeyboardInset(win({ visualViewport: { height: 500, offsetTop: 40 } }))
    ).toBe(260)
  })

  it("is never negative, and 0 with no visual viewport", () => {
    expect(
      readKeyboardInset(win({ visualViewport: { height: 820, offsetTop: 0 } }))
    ).toBe(0)
    expect(readKeyboardInset(win({}))).toBe(0)
  })

  it("takes a native wrapper's figure first", () => {
    expect(
      readKeyboardInset(
        win({
          __codegShell: { keyboardInset: 291.6 },
          visualViewport: { height: 500, offsetTop: 0 },
        })
      )
    ).toBe(292)
  })
})

describe("useKeyboardInset", () => {
  it("resets stray window scroll on focusout once no editable field holds focus", () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb)
      return frames.length
    })
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {})
    Object.defineProperty(window, "scrollY", { value: 48, configurable: true })

    const input = document.createElement("input")
    document.body.appendChild(input)
    const { unmount } = renderHook(() => useKeyboardInset())
    try {
      input.focus()
      input.blur()
      document.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
      act(() => {
        for (const cb of frames.splice(0)) cb(16)
      })
      expect(scrollTo).toHaveBeenCalledWith(0, 0)
    } finally {
      unmount()
      input.remove()
      Object.defineProperty(window, "scrollY", { value: 0, configurable: true })
      vi.restoreAllMocks()
    }
  })
})
