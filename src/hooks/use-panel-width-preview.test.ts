import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { usePanelWidthPreview } from "./use-panel-width-preview"

describe("usePanelWidthPreview", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("previews the latest width once per frame and only saves on release", () => {
    const save = vi.fn()
    const { result } = renderHook(() => usePanelWidthPreview(320, save))
    act(() => {
      result.current.onDragging(true)
      result.current.setWidth(340)
      result.current.setWidth(370)
    })
    expect(result.current.width).toBe(320)
    act(() => {
      vi.advanceTimersToNextFrame()
    })
    expect(result.current.width).toBe(370)
    expect(save).not.toHaveBeenCalled()

    // A fast release must keep the final, not-yet-painted sample.
    act(() => {
      result.current.setWidth(410)
      result.current.onDragging(false)
    })
    expect(save).toHaveBeenCalledExactlyOnceWith(410)
    act(() => {
      vi.advanceTimersToNextFrame()
    })
    expect(result.current.width).toBe(320)
  })

  it("does not save a round trip, and keyboard changes still apply immediately", () => {
    const save = vi.fn()
    const { result } = renderHook(() => usePanelWidthPreview(320, save))
    act(() => {
      result.current.onDragging(true)
      result.current.setWidth(360)
      result.current.setWidth(320)
      result.current.onDragging(false)
      result.current.onDragging(false)
      result.current.setWidth(320.4)
    })
    expect(save).not.toHaveBeenCalled()
    act(() => result.current.setWidth(380))
    expect(save).toHaveBeenCalledExactlyOnceWith(380)
  })

  it("drops a pending frame when the shell unmounts", () => {
    const save = vi.fn()
    const { result, unmount } = renderHook(() =>
      usePanelWidthPreview(320, save)
    )
    act(() => {
      result.current.onDragging(true)
      result.current.setWidth(420)
    })
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(save).not.toHaveBeenCalled()
  })
})
