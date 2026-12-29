import { act, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import {
  __resetSidePanelWidthStoreForTests,
  SIDE_PANEL_WIDTH_STORAGE_KEY,
} from "@/lib/side-panel-width"
import { cn } from "@/lib/utils"

describe("Drawer side panel resize", () => {
  beforeEach(() => {
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440,
    })
  })

  afterEach(() => {
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
    document.body.style.cursor = ""
    document.body.style.userSelect = ""
  })

  it("resizes by dragging the left handle, syncs stacked drawers, and persists on pointerup", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>First</DrawerTitle>
          <DrawerDescription>Outer</DrawerDescription>
          <Drawer open swipeDirection="right">
            <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
              <DrawerTitle>Second</DrawerTitle>
              <DrawerDescription>Stacked</DrawerDescription>
            </DrawerContent>
          </Drawer>
        </DrawerContent>
      </Drawer>
    )

    const popups = Array.from(
      document.querySelectorAll<HTMLElement>("[data-slot='drawer-popup']")
    )
    expect(popups).toHaveLength(2)
    expect(popups[0]?.style.getPropertyValue("--side-panel-width")).toBe(
      "778px"
    )
    expect(popups[1]?.style.getPropertyValue("--side-panel-width")).toBe(
      "778px"
    )

    const handles = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[data-slot='drawer-resize-handle']"
      )
    )
    expect(handles).toHaveLength(2)

    act(() => {
      fireEvent(
        handles[1]!,
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
        })
      )
    })
    expect(document.body.style.cursor).toBe("col-resize")
    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).toBeNull()

    act(() => {
      fireEvent(
        window,
        new MouseEvent("pointermove", { bubbles: true, clientX: 480 })
      )
    })
    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).not.toBeNull()

    // Live update across both stacked panels, not persisted until pointerup.
    expect(popups[0]?.style.getPropertyValue("--side-panel-width")).toBe(
      "898px"
    )
    expect(popups[1]?.style.getPropertyValue("--side-panel-width")).toBe(
      "898px"
    )
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()

    act(() => {
      fireEvent(window, new MouseEvent("pointerup", { bubbles: true }))
    })
    expect(document.body.style.cursor).toBe("")
    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).toBeNull()
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBe(
      "898"
    )

    // Double-click restores automatic sizing for the entire stack.
    act(() => {
      fireEvent.doubleClick(handles[1]!)
    })
    expect(popups[0]?.style.getPropertyValue("--side-panel-width")).toBe(
      "778px"
    )
    expect(popups[1]?.style.getPropertyValue("--side-panel-width")).toBe(
      "778px"
    )
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()
  })

  it("tracks the viewport, preserves manual widths and resumes auto sizing", () => {
    const resize = (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width })
      fireEvent(window, new Event("resize"))
    }
    window.localStorage.setItem(SIDE_PANEL_WIDTH_STORAGE_KEY, "1100")
    resize(800)
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>Panel</DrawerTitle>
          <DrawerDescription>Body</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )
    const handle = document.querySelector<HTMLElement>(
      "[data-slot='drawer-resize-handle']"
    )!
    expect(handle).toHaveAttribute("aria-valuenow", "768")
    resize(1600)
    expect(handle).toHaveAttribute("aria-valuenow", "1100")
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBe(
      "1100"
    )
    fireEvent.doubleClick(handle)
    expect(handle).toHaveAttribute("aria-valuenow", "864")
    resize(2560)
    expect(handle).toHaveAttribute("aria-valuenow", "960")
    resize(960)
    expect(handle).toHaveAttribute("aria-valuenow", "576")
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()
  })

  it("supports keyboard resizing and Home reset", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>Panel</DrawerTitle>
          <DrawerDescription>Body</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )

    const handle = document.querySelector<HTMLElement>(
      "[data-slot='drawer-resize-handle']"
    )!
    expect(handle).toHaveAttribute("aria-valuenow", "778")

    act(() => {
      fireEvent.keyDown(handle, { key: "ArrowLeft" })
    })
    expect(handle).toHaveAttribute("aria-valuenow", "802")

    act(() => {
      fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true })
    })
    expect(handle).toHaveAttribute("aria-valuenow", "738")

    act(() => {
      fireEvent.keyDown(handle, { key: "Home" })
    })
    expect(handle).toHaveAttribute("aria-valuenow", "778")
  })

  it("preserves handle targeting across pointerdown/pointerup for double-click reset", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>Panel</DrawerTitle>
          <DrawerDescription>Body</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )

    const popup = document.querySelector<HTMLElement>(
      "[data-slot='drawer-popup']"
    )!
    const handle = document.querySelector<HTMLElement>(
      "[data-slot='drawer-resize-handle']"
    )!

    // Widen first via drag.
    act(() => {
      fireEvent(
        handle,
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
        })
      )
      fireEvent(
        window,
        new MouseEvent("pointermove", { bubbles: true, clientX: 500 })
      )
      fireEvent(window, new MouseEvent("pointerup", { bubbles: true }))
    })
    expect(popup.style.getPropertyValue("--side-panel-width")).toBe("878px")
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBe(
      "878"
    )

    // Realistic double-click gesture (with sub-threshold 1px jitter): overlay
    // never mounts, handle stays interactive, and double-click resets width.
    act(() => {
      fireEvent(
        handle,
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
        })
      )
      fireEvent(
        window,
        new MouseEvent("pointermove", { bubbles: true, clientX: 601 })
      )
      expect(
        document.querySelector("[data-slot='drawer-resize-overlay']")
      ).toBeNull()
      fireEvent(handle, new MouseEvent("pointerup", { bubbles: true }))
      fireEvent(
        handle,
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
        })
      )
      fireEvent(handle, new MouseEvent("pointerup", { bubbles: true }))
      fireEvent.doubleClick(handle)
    })

    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).toBeNull()
    expect(popup.style.getPropertyValue("--side-panel-width")).toBe("778px")
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()
  })

  it("omits resize handle when resizable=false", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent resizable={false} className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>Ask</DrawerTitle>
          <DrawerDescription>Custom</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )

    expect(
      document.querySelector("[data-slot='drawer-resize-handle']")
    ).toBeNull()
    const popup = document.querySelector<HTMLElement>(
      "[data-slot='drawer-popup']"
    )!
    expect(popup.style.getPropertyValue("--side-panel-width")).toBe("")
  })

  it("keeps popup fixed even if caller className passes relative", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={cn(SIDE_PANEL_CONTENT_CLASS, "relative")}>
          <DrawerTitle>Ask</DrawerTitle>
          <DrawerDescription>Override guard</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )

    const popup = document.querySelector<HTMLElement>(
      "[data-slot='drawer-popup']"
    )!
    const classes = popup.className.split(/\s+/)
    expect(classes).toContain("fixed")
    expect(classes).not.toContain("relative")
  })

  it("cleans up resize overlay and body cursor on window blur or lostpointercapture", () => {
    render(
      <Drawer open swipeDirection="right">
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle>Ask</DrawerTitle>
          <DrawerDescription>Blur cleanup</DrawerDescription>
        </DrawerContent>
      </Drawer>
    )

    const handle = document.querySelector<HTMLElement>(
      "[data-slot='drawer-resize-handle']"
    )!
    act(() => {
      fireEvent(
        handle,
        new MouseEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 600,
        })
      )
      fireEvent(
        window,
        new MouseEvent("pointermove", { bubbles: true, clientX: 500 })
      )
    })

    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).not.toBeNull()
    expect(document.body.style.cursor).toBe("col-resize")

    act(() => {
      fireEvent(window, new Event("blur"))
    })

    expect(
      document.querySelector("[data-slot='drawer-resize-overlay']")
    ).toBeNull()
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
  })
})
