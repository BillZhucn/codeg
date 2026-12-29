import type { ReactNode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The thread with the real virtualizer under it: what the list does to the
 * page while it scrolls.
 */

const scrollRef = vi.hoisted(() => ({
  current: null as HTMLDivElement | null,
}))

vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollRef, stopScroll: vi.fn() }),
}))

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
        scrollRef.current = element
      }}
      className={scrollClassName}
      data-testid="viewport"
    >
      {children}
    </div>
  ),
}))

import { VirtualizedMessageThread } from "@/components/message/virtualized-message-thread"

// jsdom lays nothing out: virtua learns its viewport and row sizes from a
// ResizeObserver (of elements with an offsetParent), reported here by hand.
const observed: { target: Element; report: ResizeObserverCallback }[] = []

function lay(viewportHeight: number, rowHeight: number) {
  // Nodes added by this delivery are measured on the next one.
  for (const { target, report } of [...observed]) {
    const height = target === scrollRef.current ? viewportHeight : rowHeight
    report(
      [{ target, contentRect: { height, width: 800 } } as ResizeObserverEntry],
      {} as ResizeObserver
    )
  }
}

beforeEach(() => {
  observed.length = 0
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe(target: Element) {
        observed.push({ target, report: this.report })
      }
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get: () => document.body,
  })
})

const offsetParent = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetParent"
)

afterEach(() => {
  vi.unstubAllGlobals()
  if (offsetParent) {
    Object.defineProperty(HTMLElement.prototype, "offsetParent", offsetParent)
  }
})

describe("VirtualizedMessageThread while it scrolls", () => {
  it.each([false, true])(
    "shows the requested row after one measurement when pre-mounted (%s)",
    async (prepare) => {
      const thread = (loading: boolean) => (
        <VirtualizedMessageThread
          items={loading ? [] : ["correct conversation"]}
          preparing={loading}
          getItemKey={(id) => id}
          renderItem={(id) => <p>{id}</p>}
          emptyState={<p>empty</p>}
        />
      )
      const view = render(prepare ? thread(true) : <p>loading</p>)
      await act(async () => {})
      act(() => lay(500, 100))
      expect(screen.queryByText("empty")).toBeNull()
      const port = scrollRef.current
      const container = port?.firstElementChild
      view.rerender(thread(false))
      await act(async () => {})
      if (prepare) {
        expect(container).toBeTruthy()
        expect(scrollRef.current?.firstElementChild).toBe(container)
      }
      // With no pre-mount, the viewport is measured only now. The row
      // created by that delivery still has its unmeasured visibility.
      act(() => lay(500, 100))
      const row = screen.getByText("correct conversation")
      if (!prepare) {
        expect(row).not.toBeVisible()
        act(() => lay(500, 100))
      }
      expect(row).toBeVisible()
    }
  )

  it("keeps normal empty and hidden states free of measurements", async () => {
    const view = (preparing: boolean, visible: boolean) => (
      <VirtualizedMessageThread<string>
        items={[]}
        preparing={preparing}
        isVisible={visible}
        getItemKey={(id) => id}
        renderItem={(id) => id}
        emptyState={<p>empty</p>}
      />
    )
    const { rerender } = render(view(false, true))
    expect(screen.getByText("empty")).toBeVisible()
    rerender(view(true, false))
    await act(async () => {})
    expect(screen.queryByText("empty")).toBeNull()
    expect(observed).toHaveLength(0)
    rerender(view(true, true))
    await act(async () => {})
    expect(observed).toHaveLength(1)
  })

  it("starts a long first page at the tail without drawing the first messages", async () => {
    const rendered = vi.fn((id: string) => <p>{id}</p>)
    const thread = (items: string[]) => (
      <VirtualizedMessageThread
        items={items}
        preparing={items.length === 0}
        getItemKey={(id) => id}
        renderItem={rendered}
      />
    )
    const { rerender } = render(thread([]))
    await act(async () => {})
    act(() => lay(500, 100))
    rerender(thread(Array.from({ length: 120 }, (_, i) => `m${i}`)))
    // Count render calls as well as mounted DOM. A discarded pass over all
    // 120 messages would still construct the markdown and activity trees.
    expect(rendered.mock.calls.length).toBeLessThan(20)
    expect(rendered.mock.calls.map(([id]) => id)).not.toContain("m0")
    act(() => lay(500, 100))
    expect(screen.getByText("m119")).toBeVisible()
  })

  it("leaves pointer events alone on everything it has drawn", async () => {
    render(
      <VirtualizedMessageThread
        items={Array.from({ length: 20 }, (_, i) => ({ id: `m${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <p>{item.id}</p>}
      />
    )
    const viewport = screen.getByTestId("viewport")
    // virtua takes up its scroll element in a microtask.
    await act(async () => {})
    act(() => lay(500, 100))
    // virtua's own container, the one element every message sits in.
    const list = viewport.firstElementChild as HTMLElement
    expect(list.style.position).toBe("relative")
    expect(screen.getByText("m0")).toBeTruthy()
    act(() => {
      fireEvent.scroll(viewport, { target: { scrollTop: 120 } })
    })
    // `pointer-events` is inherited: virtua's `none` while scrolling — and
    // the reset after — would restyle every row of every message drawn.
    expect(list.style.pointerEvents).toBe("")
    await act(() => new Promise((done) => setTimeout(done, 400)))
    expect(list.style.pointerEvents).toBe("")
  })
})
