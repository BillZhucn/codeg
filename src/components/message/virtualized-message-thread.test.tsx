import type { ReactNode, Ref, RefObject } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { MessageScrollContextValue } from "@/components/message/message-scroll-context"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"

const testState = vi.hoisted(() => ({
  scrollRef: { current: null as HTMLDivElement | null },
  stopScroll: vi.fn(),
  scrollToBottom: vi.fn(),
  stickState: {
    isAtBottom: true,
    escapedFromLock: false,
    resizeDifference: 0,
  },
  virtuaScrollToIndex: vi.fn(),
  // The virtua handle's geometry: where the view is, where each row starts.
  scrollOffset: 0,
  viewportSize: 500,
  scrollSize: 5_000,
  itemOffset: (index: number) => index * 100,
  findItemIndex: vi.fn((offset: number) => Math.floor(offset / 100)),
  // The last `onScroll` / `onScrollEnd` virtua was handed.
  onScroll: undefined as undefined | ((offset: number) => void),
  onScrollEnd: undefined as undefined | (() => void),
  // The virtua cache snapshot exposed by handle.cache and received via prop.
  virtualizerCache: null as unknown,
  receivedCache: undefined as unknown,
  // The rows virtua was last told to keep mounted.
  keepMounted: undefined as readonly number[] | undefined,
  shift: false,
}))

vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({
    scrollRef: testState.scrollRef,
    stopScroll: testState.stopScroll,
    scrollToBottom: testState.scrollToBottom,
    isAtBottom: testState.stickState.isAtBottom,
    state: testState.stickState,
  }),
}))

vi.mock("virtua", async () => {
  const { useImperativeHandle } =
    await vi.importActual<typeof import("react")>("react")
  return {
    Virtualizer: ({
      children,
      data,
      ref,
      onScroll,
      onScrollEnd,
      cache,
      keepMounted,
      shift,
    }: {
      children: ReactNode | ((row: unknown, index: number) => ReactNode)
      data?: readonly unknown[]
      ref?: Ref<unknown>
      onScroll?: (offset: number) => void
      onScrollEnd?: () => void
      cache?: unknown
      keepMounted?: readonly number[]
      shift?: boolean
    }) => {
      testState.onScroll = onScroll
      testState.onScrollEnd = onScrollEnd
      testState.receivedCache = cache
      testState.keepMounted = keepMounted
      testState.shift = shift ?? false
      useImperativeHandle(ref, () => ({
        scrollToIndex: testState.virtuaScrollToIndex,
        getItemOffset: (index: number) => testState.itemOffset(index),
        findItemIndex: (offset: number) => testState.findItemIndex(offset),
        get cache() {
          return testState.virtualizerCache
        },
        get scrollOffset() {
          return testState.scrollOffset
        },
        get viewportSize() {
          return testState.viewportSize
        },
        get scrollSize() {
          return testState.scrollSize
        },
      }))
      // Every row, as virtua draws the rows in view.
      return (
        <>
          {typeof children === "function"
            ? (data ?? []).map((row, index) => children(row, index))
            : children}
        </>
      )
    },
  }
})

vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThreadContent: ({
    children,
    scrollClassName,
  }: {
    children: ReactNode
    scrollClassName?: string
  }) => (
    <div
      ref={(element) => {
        testState.scrollRef.current = element
      }}
      className={scrollClassName}
      data-testid="viewport"
    >
      {children}
    </div>
  ),
}))

import {
  clearTabScrollCache,
  rowsKeptNearEnd,
  VirtualizedMessageThread,
} from "@/components/message/virtualized-message-thread"

function renderThread(
  content: ReactNode = <div data-testid="content">text</div>
) {
  return render(
    <VirtualizedMessageThread
      items={[{ id: "message-1" }]}
      getItemKey={(item) => item.id}
      renderItem={() => content}
    />
  )
}

function pointerDown(
  element: HTMLElement,
  button: number,
  pointerType?: "mouse" | "touch" | "pen"
) {
  const event = new MouseEvent("pointerdown", { bubbles: true, button })
  if (pointerType !== undefined) {
    Object.defineProperty(event, "pointerType", { value: pointerType })
  }
  fireEvent(element, event)
}

function keyDown(
  element: HTMLElement,
  key: string,
  modifiers: Omit<KeyboardEventInit, "key"> = {}
) {
  fireEvent.keyDown(element, { key, ...modifiers })
}

beforeEach(() => {
  clearTabScrollCache()
  testState.scrollRef.current = null
  testState.stopScroll.mockReset()
  testState.scrollToBottom.mockReset()
  testState.stickState.isAtBottom = true
  testState.stickState.escapedFromLock = false
  testState.stickState.resizeDifference = 0
  testState.virtuaScrollToIndex.mockReset()
  testState.scrollOffset = 0
  testState.viewportSize = 500
  testState.scrollSize = 5_000
  testState.itemOffset = (index: number) => index * 100
  testState.findItemIndex.mockReset()
  testState.findItemIndex.mockImplementation((offset: number) =>
    Math.floor(offset / 100)
  )
  testState.onScroll = undefined
  testState.onScrollEnd = undefined
  testState.virtualizerCache = null
  testState.receivedCache = undefined
  testState.keepMounted = undefined
  testState.shift = false
})

describe("VirtualizedMessageThread scroll API", () => {
  function renderWithScrollApi() {
    const scrollApiRef = {
      current: null,
    } as RefObject<MessageScrollContextValue | null>
    render(
      <VirtualizedMessageThread
        items={[{ id: "a" }, { id: "b" }]}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollApiRef={scrollApiRef}
        hasOlder
      />
    )
    return scrollApiRef
  }

  it("releases the stick-to-bottom lock before jumping up, past the loader row", () => {
    // Pinned at the bottom of a long thread; the target row starts far above.
    testState.scrollOffset = 5_000
    const scrollApiRef = renderWithScrollApi()
    scrollApiRef.current?.scrollToIndex(1, { align: "start", smooth: true })
    expect(testState.stopScroll).toHaveBeenCalledTimes(1)
    // Item 1 is virtua row 2: the loader row sits above the items.
    expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(2, {
      align: "start",
      smooth: true,
    })
    expect(testState.stopScroll.mock.invocationCallOrder[0]).toBeLessThan(
      testState.virtuaScrollToIndex.mock.invocationCallOrder[0]
    )
  })

  it.each([
    // The target row (virtua row 2, at 200px) starts inside the view…
    ["below the top of the view", 150],
    // …or exactly at its top.
    ["at the top of the view", 200],
  ])(
    "keeps the lock for a jump to a row starting %s",
    (_label, scrollOffset) => {
      // The jump can't move up, and a reply streaming in below must stay
      // followed.
      testState.scrollOffset = scrollOffset
      const scrollApiRef = renderWithScrollApi()
      scrollApiRef.current?.scrollToIndex(1, { align: "start", smooth: true })
      expect(testState.stopScroll).not.toHaveBeenCalled()
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(2, {
        align: "start",
        smooth: true,
      })
    }
  )
})

describe("VirtualizedMessageThread alignRow", () => {
  it.each([
    ["on the row", 5_000, 0, 5_000],
    ["below what covers the edge", 4_956, 44, 4_956],
    ["short of the row", 4_720, 0, 5_000],
    ["past it", 5_280, 0, 5_000],
    ["short of it, and at the end", 19_500, 0, 19_500, 19_800],
    ["on the first row, which can't come lower", 0, 44, 0, 16],
    ["on its way to the first row", 700, 44, 0, 16],
  ])(
    "puts the row in its place once: %s",
    (_label, from, covered, to, row = 5_000) => {
      const scrollApiRef = {
        current: null,
      } as RefObject<MessageScrollContextValue | null>
      render(
        <VirtualizedMessageThread
          items={[{ id: "a" }]}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          scrollApiRef={scrollApiRef}
        />
      )
      testState.itemOffset = () => row
      const port = testState.scrollRef.current!
      Object.defineProperties(port, {
        scrollHeight: { value: 20_000 },
        clientHeight: { value: 500 },
      })
      port.scrollTop = from
      expect(scrollApiRef.current!.alignRow(0, covered)).toBe(from === to)
      expect(port.scrollTop).toBe(to)
      expect(scrollApiRef.current!.alignRow(0, covered)).toBe(true)
      expect(testState.virtuaScrollToIndex).not.toHaveBeenCalled()
    }
  )
})

describe("VirtualizedMessageThread revealFromAbove", () => {
  function renderWithScrollApi() {
    const scrollApiRef = {
      current: null,
    } as RefObject<MessageScrollContextValue | null>
    render(
      <VirtualizedMessageThread
        items={[{ id: "a" }]}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollApiRef={scrollApiRef}
      />
    )
    return scrollApiRef
  }
  /** An element `top` px below the top of the view (negative: above it). */
  function at(top: number) {
    const port = testState.scrollRef.current!
    port.getBoundingClientRect = () => ({ top: 50 }) as DOMRect
    const element = document.createElement("div")
    element.getBoundingClientRect = () => ({ top: 50 + top }) as DOMRect
    return element
  }

  it("scrolls up to a part above the view, a rem of room above it, letting go of the lock", () => {
    // The header of a reply folding from its foot, 900px above the view.
    const scrollApiRef = renderWithScrollApi()
    const port = testState.scrollRef.current!
    port.scrollTop = 4_000
    document.documentElement.style.fontSize = "20px"
    try {
      scrollApiRef.current!.revealFromAbove(at(-900))
    } finally {
      document.documentElement.style.fontSize = ""
    }
    expect(testState.stopScroll).toHaveBeenCalledTimes(1)
    expect(port.scrollTop).toBe(4_000 - 900 - 20)
  })

  it("leaves a part already in view where it is, however close to the edge", () => {
    const scrollApiRef = renderWithScrollApi()
    const port = testState.scrollRef.current!
    port.scrollTop = 4_000
    for (const top of [240, 8, 0]) {
      scrollApiRef.current!.revealFromAbove(at(top))
    }
    expect(testState.stopScroll).not.toHaveBeenCalled()
    expect(port.scrollTop).toBe(4_000)
  })
})

describe("VirtualizedMessageThread viewport top", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}` }))

  function renderWatched(
    onViewportTopChange?: (top: { index: number; atEnd: boolean }) => void
  ) {
    return render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        hasOlder
        onViewportTopChange={onViewportTopChange}
      />
    )
  }

  it("tells a new listener where the view is", async () => {
    // Row 3 (virtua row 4, past the loader row) is at the top.
    testState.scrollOffset = 400
    const listener = vi.fn()
    renderWatched(listener)
    await waitFor(() =>
      expect(listener).toHaveBeenCalledWith({ index: 3, atEnd: false })
    )
  })

  it("reports the row a scroll brings to the top, once per change", async () => {
    const listener = vi.fn()
    renderWatched(listener)
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))

    testState.scrollOffset = 1_000
    testState.onScroll?.(1_000)
    await waitFor(() =>
      expect(listener).toHaveBeenLastCalledWith({ index: 9, atEnd: false })
    )
    // A scroll within the same row says nothing new.
    testState.scrollOffset = 1_050
    testState.onScroll?.(1_050)
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("says when the view rests at the end", async () => {
    testState.scrollOffset = 4_500
    const listener = vi.fn()
    renderWatched(listener)
    await waitFor(() =>
      expect(listener).toHaveBeenCalledWith({ index: 44, atEnd: true })
    )
  })

  it("measures nothing for no listener", async () => {
    renderWatched()
    testState.onScroll?.(300)
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(testState.findItemIndex).not.toHaveBeenCalled()
  })
})

describe("VirtualizedMessageThread near the end", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}` }))
  const props = {
    getItemKey: (item: { id: string }) => item.id,
    renderItem: () => null,
    bufferSize: 800,
  }

  it.each(["settled", "wheel"])(
    "positions the first page before keeping buffer rows or fetching history (%s)",
    (release) => {
      const onLoadOlder = vi.fn()
      const list = (rows: typeof items, preparing = false) => (
        <VirtualizedMessageThread
          {...props}
          items={rows}
          preparing={preparing}
          hasOlder={!preparing}
          onLoadOlder={onLoadOlder}
          prependScopeKey={7}
        />
      )
      const view = render(list([], true))
      expect(testState.shift).toBe(false)
      view.rerender(list(items))
      expect(testState.shift).toBe(true)
      act(() => testState.onScroll?.(4500))
      expect(testState.keepMounted).toBeUndefined()
      act(() => testState.onScroll?.(30))
      expect(onLoadOlder).not.toHaveBeenCalled()
      if (release === "wheel") {
        fireEvent.wheel(screen.getByTestId("viewport"))
      } else {
        act(() => testState.onScrollEnd?.())
      }
      act(() => testState.onScroll?.(4500))
      expect(testState.keepMounted).toContain(items.length)
      act(() => testState.onScroll?.(30))
      expect(onLoadOlder).toHaveBeenCalledTimes(1)

      view.rerender(list([...items, { id: "next" }]))
      expect(testState.shift).toBe(false)
    }
  )

  it("keeps the rows from the buffer above the view to the end mounted", async () => {
    const view = render(<VirtualizedMessageThread items={items} {...props} />)
    expect(testState.keepMounted).toBeUndefined()

    // 4500 of 5000 with a 500 viewport: the end is in view. The buffer above
    // reaches back to 3700, row 37.
    testState.scrollOffset = 4_500
    testState.onScroll?.(4_500)
    await waitFor(() =>
      expect(testState.keepMounted).toEqual(
        Array.from({ length: 13 }, (_, i) => 37 + i)
      )
    )

    // History paged in above: the same items stay kept, at their new rows.
    view.rerender(
      <VirtualizedMessageThread
        items={[{ id: "older-0" }, { id: "older-1" }, ...items]}
        {...props}
      />
    )
    expect(testState.keepMounted).toEqual(
      Array.from({ length: 13 }, (_, i) => 39 + i)
    )

    // Back up the list, nothing is held.
    testState.scrollOffset = 1_000
    testState.onScroll?.(1_000)
    await waitFor(() => expect(testState.keepMounted).toBeUndefined())
  })

  it("lets go once rows appended under a still view move the end away", async () => {
    testState.scrollOffset = 4_500
    const view = render(<VirtualizedMessageThread items={items} {...props} />)
    await waitFor(() => expect(testState.keepMounted).toHaveLength(13))

    // A reply streams in below; nobody scrolls.
    testState.scrollSize = 9_000
    view.rerender(
      <VirtualizedMessageThread
        items={[...items, { id: "item-50" }, { id: "item-51" }]}
        {...props}
      />
    )
    await waitFor(() => expect(testState.keepMounted).toBeUndefined())
  })

  it("keeps the last item mounted wherever the view is, when asked to", async () => {
    const view = render(
      <VirtualizedMessageThread items={items} {...props} keepLastMounted />
    )
    // Far from the end: only the last item.
    expect(testState.keepMounted).toEqual([49])

    // Near the end: the rows kept there, which run to the last item.
    testState.scrollOffset = 4_500
    testState.onScroll?.(4_500)
    await waitFor(() =>
      expect(testState.keepMounted).toEqual(
        Array.from({ length: 13 }, (_, i) => 37 + i)
      )
    )

    // Back up the list: the last item still, behind the loader row now.
    testState.scrollOffset = 1_000
    testState.onScroll?.(1_000)
    view.rerender(
      <VirtualizedMessageThread
        items={items}
        {...props}
        keepLastMounted
        hasOlder
      />
    )
    await waitFor(() => expect(testState.keepMounted).toEqual([50]))
  })

  it("holds rows only while the end is within a viewport of the view", () => {
    const view = {
      viewportSize: 500,
      scrollSize: 5_000,
      bufferSize: 800,
      findItemIndex: (offset: number) => Math.floor(offset / 100),
    }
    expect(rowsKeptNearEnd({ ...view, offset: 3_900 })).toBeNull()
    expect(rowsKeptNearEnd({ ...view, offset: 4_000 })).toBe(32)
    expect(rowsKeptNearEnd({ ...view, offset: 400, scrollSize: 900 })).toBe(0)
  })

  it("applies hysteresis before advancing or dropping kept rows and guards unmeasured sizes", () => {
    const findItemIndex = vi.fn((offset: number) => Math.floor(offset / 100))
    const view = {
      viewportSize: 500,
      scrollSize: 5_000,
      bufferSize: 800,
      findItemIndex,
    }

    // Unmeasured viewport/scroll dimensions return null without probing items.
    expect(
      rowsKeptNearEnd({ ...view, viewportSize: 0, offset: 4_500 })
    ).toBeNull()
    expect(
      rowsKeptNearEnd({ ...view, scrollSize: 0, offset: 4_500 })
    ).toBeNull()
    expect(findItemIndex).not.toHaveBeenCalled()

    // Small forward jitter (+110px -> raw index 38) stays anchored on row 37.
    expect(rowsKeptNearEnd({ ...view, offset: 4_610, currentRow: 37 })).toBe(37)
    // Advancing past the 160px hysteresis band advances to keepStart (37 -> 38 at +260px).
    expect(rowsKeptNearEnd({ ...view, offset: 4_760, currentRow: 37 })).toBe(38)

    // Small upward wobble (-100px past 4_000) keeps rows held; >160px lets go.
    expect(rowsKeptNearEnd({ ...view, offset: 3_900, currentRow: 32 })).toBe(31)
    expect(
      rowsKeptNearEnd({ ...view, offset: 3_800, currentRow: 32 })
    ).toBeNull()
  })

  it("keeps boundary rows mounted across small scroll jitter near the bottom", async () => {
    const view = render(<VirtualizedMessageThread items={items} {...props} />)
    expect(testState.keepMounted).toBeUndefined()

    await act(async () => {
      testState.scrollOffset = 4_550
      testState.onScroll?.(4_550)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(testState.keepMounted?.[0]).toBe(37)

    // Small jitter across row 37/38 boundary stays on row 37.
    await act(async () => {
      testState.scrollOffset = 4_610
      testState.onScroll?.(4_610)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(testState.keepMounted).toEqual(
      Array.from({ length: 13 }, (_, i) => 37 + i)
    )

    // Leaving the bottom releases kept rows cleanly.
    await act(async () => {
      testState.scrollOffset = 1_000
      testState.onScroll?.(1_000)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(testState.keepMounted).toBeUndefined()
    view.unmount()
  })
})

describe("VirtualizedMessageThread focus origin", () => {
  it("marks pointer-origin focus and clears it once focus moves away", () => {
    vi.useFakeTimers()
    try {
      renderThread()
      const viewport = screen.getByTestId("viewport")
      const other = document.createElement("button")
      document.body.appendChild(other)

      pointerDown(screen.getByTestId("content"), 0)

      expect(document.activeElement).toBe(viewport)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")
      expect(viewport.className).toContain(
        "data-[focus-origin=pointer]:focus-visible:ring-0"
      )

      other.focus()
      vi.runAllTimers()
      expect(viewport).not.toHaveAttribute("data-focus-origin")
      other.remove()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the pointer marker when only the window loses focus", () => {
    vi.useFakeTimers()
    try {
      renderThread()
      const viewport = screen.getByTestId("viewport")

      pointerDown(screen.getByTestId("content"), 0)

      // Switching apps blurs the viewport but leaves it the active element;
      // the browser re-focuses it when the window comes back (e.g. on a
      // resize), and without the marker the ring would show then.
      fireEvent.blur(viewport)
      vi.runAllTimers()
      expect(document.activeElement).toBe(viewport)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")

      fireEvent.focus(window)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")
    } finally {
      vi.useRealTimers()
    }
  })

  it("drops the pointer marker when focus moved on while the window was away", () => {
    vi.useFakeTimers()
    const other = document.createElement("button")
    document.body.appendChild(other)
    try {
      renderThread()
      const viewport = screen.getByTestId("viewport")

      pointerDown(screen.getByTestId("content"), 0)
      // The window loses focus: the viewport blurs but stays active.
      fireEvent.blur(viewport)
      vi.runAllTimers()
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")

      // A script focuses another control while the window is in the
      // background: the active element changes, but the viewport sees no
      // second blur (its blur went out with the window's). Only the window
      // coming back can notice.
      const activeElement = vi
        .spyOn(document, "activeElement", "get")
        .mockReturnValue(other)
      try {
        fireEvent.focus(window)
      } finally {
        activeElement.mockRestore()
      }
      expect(viewport).not.toHaveAttribute("data-focus-origin")
    } finally {
      other.remove()
      vi.useRealTimers()
    }
  })

  it.each([
    ["ArrowDown", "ArrowDown", {}],
    ["ArrowUp", "ArrowUp", {}],
    ["PageDown", "PageDown", {}],
    ["PageUp", "PageUp", {}],
    ["Space", " ", {}],
    ["Shift+Space", " ", { shiftKey: true }],
    ["Home", "Home", {}],
    ["Ctrl+End", "End", { ctrlKey: true }],
    ["Cmd+ArrowDown", "ArrowDown", { metaKey: true }],
  ])(
    "clears the pointer marker on %s, a scroll key, so the ring can return",
    (_label, key, modifiers) => {
      renderThread()
      const viewport = screen.getByTestId("viewport")

      pointerDown(screen.getByTestId("content"), 0)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")

      keyDown(viewport, key, modifiers)
      expect(viewport).not.toHaveAttribute("data-focus-origin")
      expect(document.activeElement).toBe(viewport)
    }
  )

  it.each([
    ["Escape", "Escape", {}],
    ["Ctrl+C", "c", { ctrlKey: true }],
    ["Cmd+C", "c", { metaKey: true }],
    ["Shift", "Shift", { shiftKey: true }],
  ])(
    "keeps the pointer marker through %s, which doesn't scroll",
    (_label, key, modifiers) => {
      renderThread()
      const viewport = screen.getByTestId("viewport")

      pointerDown(screen.getByTestId("content"), 0)

      // In Chromium the click's script focus already matches :focus-visible,
      // so only the marker keeps the whole transcript from being ringed here.
      keyDown(viewport, key, modifiers)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")
      expect(document.activeElement).toBe(viewport)
    }
  )

  it("keeps keyboard-origin focus distinguishable", () => {
    renderThread()
    const viewport = screen.getByTestId("viewport")

    viewport.focus()

    expect(document.activeElement).toBe(viewport)
    expect(viewport).not.toHaveAttribute("data-focus-origin")
    expect(viewport.className).toContain("focus-visible:ring-2")
  })

  it("does not mark focus when an interactive control is clicked", () => {
    renderThread(<button data-testid="action">Action</button>)
    const viewport = screen.getByTestId("viewport")

    pointerDown(screen.getByTestId("action"), 0)

    expect(viewport).not.toHaveAttribute("data-focus-origin")
    expect(document.activeElement).not.toBe(viewport)
  })

  it("does not mark focus for a right click", () => {
    renderThread()
    const viewport = screen.getByTestId("viewport")

    pointerDown(screen.getByTestId("content"), 2)

    expect(viewport).not.toHaveAttribute("data-focus-origin")
    expect(document.activeElement).not.toBe(viewport)
  })

  it.each(["touch", "pen"] as const)(
    "does not steal focus from a focused composer on %s pointerdown",
    (pointerType) => {
      renderThread()
      const viewport = screen.getByTestId("viewport")
      const composer = document.createElement("textarea")
      document.body.appendChild(composer)
      try {
        composer.focus()
        expect(document.activeElement).toBe(composer)

        pointerDown(screen.getByTestId("content"), 0, pointerType)

        expect(document.activeElement).toBe(composer)
        expect(viewport).not.toHaveAttribute("data-focus-origin")
      } finally {
        composer.remove()
      }
    }
  )

  it("focuses the viewport on mouse pointerdown even when a composer is focused", () => {
    renderThread()
    const viewport = screen.getByTestId("viewport")
    const composer = document.createElement("textarea")
    document.body.appendChild(composer)
    try {
      composer.focus()
      expect(document.activeElement).toBe(composer)

      pointerDown(screen.getByTestId("content"), 0, "mouse")

      expect(document.activeElement).toBe(viewport)
      expect(viewport).toHaveAttribute("data-focus-origin", "pointer")
    } finally {
      composer.remove()
    }
  })
})

describe("VirtualizedMessageThread hidden collapse and scroll restoration", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: `item-${i}` }))

  function setViewportBox(
    viewport: HTMLElement,
    {
      clientHeight,
      scrollHeight,
      scrollTop,
    }: { clientHeight: number; scrollHeight: number; scrollTop?: number }
  ) {
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: clientHeight,
    })
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      value: scrollHeight,
    })
    if (scrollTop !== undefined) {
      viewport.scrollTop = scrollTop
    }
  }

  it("preserves scrolled-up position across 0-height hidden collapse and restores on reveal", async () => {
    const onViewportTopChange = vi.fn()
    const onLoadOlder = vi.fn()
    const view = render(
      <OverlayHostHiddenProvider hidden={false}>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          hasOlder
          onLoadOlder={onLoadOlder}
          onViewportTopChange={onViewportTopChange}
          scrollRestoreKey="tab-1"
        />
      </OverlayHostHiddenProvider>
    )

    const viewport = screen.getByTestId("viewport")
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_200,
    })
    testState.stickState.isAtBottom = false
    testState.scrollOffset = 1_200

    // Scroll while visible so continuous tracking records `{ scrollTop: 1200, isAtBottom: false }`.
    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
      testState.onScroll?.(1_200)
    })
    await waitFor(() =>
      expect(onViewportTopChange).toHaveBeenLastCalledWith({
        index: 11,
        atEnd: false,
      })
    )
    onViewportTopChange.mockClear()
    testState.stopScroll.mockClear()

    // Collapse to hidden (content-visibility: hidden -> 0px viewport, scrollTop -> 0).
    // Attach a bubble scroll spy on viewport to verify capture-phase guard suppresses 0-height scroll events.
    const bubbleScrollSpy = vi.fn()
    viewport.addEventListener("scroll", bubbleScrollSpy)

    testState.viewportSize = 0
    testState.scrollSize = 0
    testState.scrollOffset = 0
    setViewportBox(viewport, {
      clientHeight: 0,
      scrollHeight: 0,
      scrollTop: 0,
    })
    // Simulate use-stick-to-bottom's content ResizeObserver flipping isAtBottom to true on 0-height collapse.
    testState.stickState.isAtBottom = true

    view.rerender(
      <OverlayHostHiddenProvider hidden>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          hasOlder
          onLoadOlder={onLoadOlder}
          onViewportTopChange={onViewportTopChange}
          scrollRestoreKey="tab-1"
        />
      </OverlayHostHiddenProvider>
    )

    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
      testState.onScroll?.(0)
    })
    await new Promise((resolve) => requestAnimationFrame(resolve))

    expect(bubbleScrollSpy).not.toHaveBeenCalled()
    expect(onLoadOlder).not.toHaveBeenCalled()
    expect(onViewportTopChange).not.toHaveBeenCalled()
    viewport.removeEventListener("scroll", bubbleScrollSpy)

    // Reveal before virtua expands scrollHeight (initially still 0), then lay out on next rAF.
    testState.viewportSize = 500
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 0,
      scrollTop: 0,
    })

    view.rerender(
      <OverlayHostHiddenProvider hidden={false}>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          hasOlder
          onLoadOlder={onLoadOlder}
          onViewportTopChange={onViewportTopChange}
          scrollRestoreKey="tab-1"
        />
      </OverlayHostHiddenProvider>
    )

    // stopScroll was called synchronously on reveal because saved isAtBottom === false.
    expect(testState.stopScroll).toHaveBeenCalled()

    // Simulate virtua measuring rows and restoring scrollHeight before the next animation frame.
    testState.scrollSize = 5_000
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
    })

    await waitFor(() => expect(viewport.scrollTop).toBe(1_200))
    expect(testState.scrollToBottom).not.toHaveBeenCalled()
  })

  it("restores pinned-to-bottom state via instant scrollToBottom on reveal", async () => {
    const view = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        isVisible
        scrollRestoreKey="tab-bottom"
      />
    )

    const viewport = screen.getByTestId("viewport")
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 4_500,
    })
    testState.stickState.isAtBottom = true
    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
    })

    // Hide via isVisible={false} and simulate stickState corruption while hidden.
    testState.viewportSize = 0
    setViewportBox(viewport, {
      clientHeight: 0,
      scrollHeight: 0,
      scrollTop: 0,
    })
    testState.stickState.isAtBottom = false

    view.rerender(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        isVisible={false}
        scrollRestoreKey="tab-bottom"
      />
    )

    testState.viewportSize = 500
    testState.scrollSize = 5_400
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_400,
      scrollTop: 0,
    })

    view.rerender(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        isVisible
        scrollRestoreKey="tab-bottom"
      />
    )

    await waitFor(() =>
      expect(testState.scrollToBottom).toHaveBeenCalledWith({
        animation: "instant",
      })
    )
    expect(testState.stopScroll).not.toHaveBeenCalled()
  })

  it("restores cached scroll position across unmount and remount when items finish loading", async () => {
    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="hibernated-tab"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_850,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })

    firstMount.unmount()
    testState.stopScroll.mockClear()

    // Remount initially empty (detail loading), then populate items.
    const secondMount = render(
      <VirtualizedMessageThread
        items={[]}
        getItemKey={(item: { id: string }) => item.id}
        renderItem={() => null}
        scrollRestoreKey="hibernated-tab"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })

    secondMount.rerender(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="hibernated-tab"
      />
    )

    await waitFor(() => expect(secondViewport.scrollTop).toBe(1_850))
    expect(testState.stopScroll).toHaveBeenCalled()
  })

  it("leaves a cached tab's measurements and scroll anchor intact during loading", () => {
    const snapshot = { snap: "cached" }
    testState.virtualizerCache = snapshot
    const view = (loading: boolean) => (
      <VirtualizedMessageThread
        items={loading ? [] : items}
        preparing={loading}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="restored"
      />
    )
    const tab = render(view(false))
    const port = screen.getByTestId("viewport")
    setViewportBox(port, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_240,
    })
    testState.stickState.isAtBottom = false
    fireEvent.scroll(port)
    tab.unmount()

    testState.onScroll = undefined
    const restored = render(view(true))
    expect(testState.onScroll).toBeUndefined()
    setViewportBox(screen.getByTestId("viewport"), {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })
    restored.rerender(view(false))
    expect(testState.receivedCache).toBe(snapshot)
    expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(12, {
      align: "start",
      offset: 40,
    })
  })

  it("refreshes and reuses virtua CacheSnapshot on remount with matching items", async () => {
    const initialSnapshot = { snap: "initial" }
    const refreshedSnapshot = { snap: "refreshed" }
    testState.virtualizerCache = initialSnapshot

    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="cache-reuse"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_240,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })

    // Simulate virtua measuring more rows after the last scroll event.
    testState.virtualizerCache = refreshedSnapshot
    firstMount.unmount()

    testState.virtuaScrollToIndex.mockClear()
    const secondMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="cache-reuse"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })

    expect(testState.receivedCache).toBe(refreshedSnapshot)
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(12, {
        align: "start",
        offset: 40,
      })
    )
    secondMount.unmount()
  })

  it("restores message anchor on variable-height remount when cached measurements do not match", async () => {
    testState.virtualizerCache = { snap: "old-variable" }
    testState.itemOffset = (index: number) =>
      index === 10 ? 2_400 : index * 240
    testState.findItemIndex.mockImplementation((offset: number) =>
      offset >= 2_400 && offset < 2_800 ? 10 : Math.floor(offset / 240)
    )

    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="variable-height"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 12_000,
      scrollTop: 2_535,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })
    firstMount.unmount()

    // Remount with smaller fresh estimates and a changed item count so cache is skipped.
    const extendedItems = [...items, { id: "item-50" }]
    testState.itemOffset = (index: number) => index * 40
    testState.findItemIndex.mockImplementation((offset: number) =>
      Math.floor(offset / 40)
    )
    testState.stopScroll.mockClear()
    testState.virtuaScrollToIndex.mockClear()

    render(
      <VirtualizedMessageThread
        items={extendedItems}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="variable-height"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 2_000,
      scrollTop: 0,
    })

    expect(testState.receivedCache).toBeUndefined()
    expect(testState.stopScroll).toHaveBeenCalled()
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(10, {
        align: "start",
        offset: 135,
      })
    )
    expect(secondViewport.scrollTop).toBe(535)
  })

  it("remaps anchor row index across prepended items and hasOlder changes", async () => {
    testState.virtualizerCache = { snap: "before-prepend" }
    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        hasOlder
        scrollRestoreKey="prepend-shift"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 5_100,
      scrollTop: 1_160,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })
    firstMount.unmount()

    // With hasOlder=true, virtua row 11 is item index 10 ("item-10"), offset 60.
    // Remount with 5 prepended items and hasOlder=false -> "item-10" moves to virtua row 15.
    const prepended = [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `older-${i}` })),
      ...items,
    ]
    testState.virtuaScrollToIndex.mockClear()
    render(
      <VirtualizedMessageThread
        items={prepended}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        hasOlder={false}
        scrollRestoreKey="prepend-shift"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_500,
      scrollTop: 0,
    })

    expect(testState.receivedCache).toBeUndefined()
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(15, {
        align: "start",
        offset: 60,
      })
    )
  })

  it("protects saved anchor from intermediate scroll events until scrollEnd or user input", async () => {
    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="settle-guard"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_045,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })
    firstMount.unmount()

    testState.virtuaScrollToIndex.mockClear()
    const secondMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="settle-guard"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(10, {
        align: "start",
        offset: 45,
      })
    )

    // Intermediate unmeasured scroll event while guard is active must not clobber saved anchor.
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 320,
    })
    act(() => {
      secondViewport.dispatchEvent(new Event("scroll"))
    })
    secondMount.unmount()

    testState.virtuaScrollToIndex.mockClear()
    const thirdMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="settle-guard"
      />
    )
    const thirdViewport = screen.getByTestId("viewport")
    setViewportBox(thirdViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(10, {
        align: "start",
        offset: 45,
      })
    )

    // Once onScrollEnd fires, subsequent scroll positions record normally.
    setViewportBox(thirdViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 2_030,
    })
    act(() => {
      testState.onScrollEnd?.()
    })
    thirdMount.unmount()

    testState.virtuaScrollToIndex.mockClear()
    render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="settle-guard"
      />
    )
    const fourthViewport = screen.getByTestId("viewport")
    setViewportBox(fourthViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(20, {
        align: "start",
        offset: 30,
      })
    )
  })

  it("falls back to saved scrollTop without calling scrollToIndex when anchor key disappears", async () => {
    const firstMount = render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="missing-anchor"
      />
    )
    const firstViewport = screen.getByTestId("viewport")
    setViewportBox(firstViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_230,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      firstViewport.dispatchEvent(new Event("scroll"))
    })
    firstMount.unmount()

    const replacedItems = Array.from({ length: 50 }, (_, i) => ({
      id: `other-${i}`,
    }))
    testState.virtuaScrollToIndex.mockClear()
    render(
      <VirtualizedMessageThread
        items={replacedItems}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="missing-anchor"
      />
    )
    const secondViewport = screen.getByTestId("viewport")
    setViewportBox(secondViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })

    await waitFor(() => expect(secondViewport.scrollTop).toBe(1_230))
    expect(testState.virtuaScrollToIndex).not.toHaveBeenCalled()
  })

  it("skips scroll restore and anchor guard on warm hide/reveal when geometry stays intact", async () => {
    const view = render(
      <OverlayHostHiddenProvider hidden={false}>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          scrollRestoreKey="warm-tab"
        />
      </OverlayHostHiddenProvider>
    )

    const viewport = screen.getByTestId("viewport")
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_230,
    })
    testState.stickState.isAtBottom = false
    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
    })

    testState.stopScroll.mockClear()
    testState.scrollToBottom.mockClear()
    testState.virtuaScrollToIndex.mockClear()

    // Hide WITHOUT collapsing viewport geometry (opacity: 0 keeps layout warm).
    view.rerender(
      <OverlayHostHiddenProvider hidden>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          scrollRestoreKey="warm-tab"
        />
      </OverlayHostHiddenProvider>
    )

    // Reveal with identical layout geometry intact.
    view.rerender(
      <OverlayHostHiddenProvider hidden={false}>
        <VirtualizedMessageThread
          items={items}
          getItemKey={(item) => item.id}
          renderItem={() => null}
          scrollRestoreKey="warm-tab"
        />
      </OverlayHostHiddenProvider>
    )

    expect(testState.stopScroll).not.toHaveBeenCalled()
    expect(testState.scrollToBottom).not.toHaveBeenCalled()
    expect(testState.virtuaScrollToIndex).not.toHaveBeenCalled()
    expect(viewport.scrollTop).toBe(1_230)

    // Scrolling immediately after warm reveal must NOT be blocked by the 250ms anchor guard.
    setViewportBox(viewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 1_800,
    })
    act(() => {
      viewport.dispatchEvent(new Event("scroll"))
    })
    view.unmount()

    render(
      <VirtualizedMessageThread
        items={items}
        getItemKey={(item) => item.id}
        renderItem={() => null}
        scrollRestoreKey="warm-tab"
      />
    )
    const remountViewport = screen.getByTestId("viewport")
    setViewportBox(remountViewport, {
      clientHeight: 500,
      scrollHeight: 5_000,
      scrollTop: 0,
    })
    await waitFor(() =>
      expect(testState.virtuaScrollToIndex).toHaveBeenCalledWith(18, {
        align: "start",
        offset: 0,
      })
    )
  })
})
