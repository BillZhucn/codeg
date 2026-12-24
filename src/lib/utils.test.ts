import type { MouseEvent } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { copyTextToClipboard, handleMiddleClickClose } from "./utils"

function mouseEventWithButton(button: number) {
  const preventDefault = vi.fn()
  const event = { button, preventDefault } as unknown as MouseEvent
  return { event, preventDefault }
}

/** Dispatch a real, cancelable mouse event; returns whether it was prevented. */
function dispatchMouse(type: "mousedown" | "mouseup", button: number) {
  const event = new window.MouseEvent(type, {
    button,
    bubbles: true,
    cancelable: true,
  })
  document.body.dispatchEvent(event)
  return event.defaultPrevented
}

describe("handleMiddleClickClose", () => {
  // Any guard a test left armed ends at the next press.
  afterEach(() => {
    dispatchMouse("mousedown", 0)
  })

  it("closes and prevents default on middle-click (button 1)", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(1)

    handleMiddleClickClose(event, onClose)

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("ignores left-click (button 0)", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(0)

    handleMiddleClickClose(event, onClose)

    expect(onClose).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(dispatchMouse("mouseup", 1)).toBe(false)
  })

  it("ignores right-click (button 2) so the context menu still opens", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(2)

    handleMiddleClickClose(event, onClose)

    expect(onClose).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  // Linux pastes the primary selection on the middle *release*, into the
  // composer that took focus when the tab closed (issue #1527).
  it("prevents the release of the press that closed the tab, once", () => {
    handleMiddleClickClose(mouseEventWithButton(1).event, vi.fn())

    expect(dispatchMouse("mouseup", 1)).toBe(true)
    // A later, deliberate middle-click paste goes through.
    expect(dispatchMouse("mousedown", 1)).toBe(false)
    expect(dispatchMouse("mouseup", 1)).toBe(false)
  })

  it("leaves other buttons' releases alone while waiting", () => {
    handleMiddleClickClose(mouseEventWithButton(1).event, vi.fn())

    expect(dispatchMouse("mouseup", 0)).toBe(false)
    expect(dispatchMouse("mouseup", 1)).toBe(true)
  })

  it("stops waiting at the next press when the release was missed", () => {
    handleMiddleClickClose(mouseEventWithButton(1).event, vi.fn())

    // Button released outside the window: no mouseup reached the page.
    dispatchMouse("mousedown", 1)
    expect(dispatchMouse("mouseup", 1)).toBe(false)
  })

  it("re-arms for each close without stacking listeners", () => {
    handleMiddleClickClose(mouseEventWithButton(1).event, vi.fn())
    handleMiddleClickClose(mouseEventWithButton(1).event, vi.fn())

    expect(dispatchMouse("mouseup", 1)).toBe(true)
    expect(dispatchMouse("mouseup", 1)).toBe(false)
  })
})

describe("copyTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("falls back to execCommand when navigator.clipboard is unavailable", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0)" })
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    })

    await expect(copyTextToClipboard("| a |\n| --- |")).resolves.toBe(true)
    expect(execCommand).toHaveBeenCalledWith("copy")
  })

  it("retries with contentEditable range selection on iOS WebKit when readonly copy returns false", async () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      platform: "iPhone",
      maxTouchPoints: 5,
    })
    const execCommand = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    })

    await expect(copyTextToClipboard("hello ios")).resolves.toBe(true)
    expect(execCommand).toHaveBeenCalledTimes(2)
  })
})
