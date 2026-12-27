import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"

function firePrimaryPointer(
  target: EventTarget,
  type: "pointermove" | "pointerdown" | "pointerup",
  coords: { clientX: number; clientY: number; buttons?: number }
): boolean {
  const event = Object.assign(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: coords.buttons ?? (type === "pointerdown" ? 1 : 0),
      clientX: coords.clientX,
      clientY: coords.clientY,
    }),
    { isPrimary: true, pointerId: 1, pointerType: "mouse" }
  )
  let notCancelled = true
  act(() => {
    notCancelled = target.dispatchEvent(event)
  })
  return notCancelled
}

function renderGap(props: {
  belowChrome?: boolean
  collapsed?: boolean
  disabled?: boolean
}) {
  const { container } = render(
    <ResizablePanelGroup direction="horizontal">
      <ResizablePanel defaultSize={50} />
      <ResizableHandle variant="gap" {...props} />
      <ResizablePanel defaultSize={50} />
    </ResizablePanelGroup>
  )
  return container.querySelector<HTMLElement>("[data-panel-resize-handle-id]")!
}

describe("ResizableHandle gap below the window chrome", () => {
  it("starts the handle below the chrome row and leaves that row to the window", () => {
    const handle = renderGap({ belowChrome: true })
    expect(handle.className).toContain("mt-[calc(2.5rem+2px)]")
    expect(handle.className).toContain("pointer-coarse:mt-[calc(2.5rem+4px)]")
    expect(handle.className).toContain("after:-inset-[2px]")
    expect(handle.className).toContain("pointer-coarse:after:-inset-[4px]")
    expect(handle.className).toContain(
      "data-[panel-resize-handle-enabled=false]:after:pointer-events-none"
    )
    const drag = handle.querySelector("[data-tauri-drag-region]")
    expect(drag).not.toBeNull()
    expect(drag?.className).toContain("bottom-full")
    expect(drag?.className).toContain("cursor-default")
  })

  it("keeps a plain gap full height, with no drag region", () => {
    const handle = renderGap({})
    expect(handle.className).not.toContain("mt-[")
    expect(handle.querySelector("[data-tauri-drag-region]")).toBeNull()
  })

  it("disables a collapsed gap handle even if disabled was not passed", () => {
    const handle = renderGap({ collapsed: true })
    expect(handle).toHaveAttribute("data-panel-resize-handle-enabled", "false")
  })
})

describe("ResizableHandle hit-area margins and hidden-host guard", () => {
  it("never overrides the entire document cursor when crossing a gap", () => {
    const handle = renderGap({ belowChrome: true })
    vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(
      new DOMRect(320, 42, 6, 760)
    )
    const globalCursor = () =>
      Array.from(document.styleSheets).some((sheet) =>
        Array.from(sheet.cssRules).some((rule) =>
          /^\*\s*\{\s*cursor:/.test(rule.cssText)
        )
      )

    // Inspect while still over the grip: a fast exit into another surface
    // may never deliver a second pointermove to this document.
    firePrimaryPointer(handle, "pointermove", { clientX: 323, clientY: 200 })
    expect(handle).toHaveAttribute("data-resize-handle-state", "hover")
    expect(globalCursor()).toBe(false)
    firePrimaryPointer(handle, "pointerdown", { clientX: 323, clientY: 200 })
    expect(handle).toHaveAttribute("data-resize-handle-active", "pointer")
    firePrimaryPointer(handle, "pointerup", { clientX: 323, clientY: 200 })
    expect(handle).not.toHaveAttribute("data-resize-handle-active")
    expect(globalCursor()).toBe(false)
  })

  it("keeps gap hit-testing out of neighbouring sidebar items beyond the 2px fine margin", () => {
    const handle = renderGap({})
    vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(
      new DOMRect(320, 40, 6, 760)
    )

    // 4px inside the sidebar (within the library's old 5px default, outside
    // our tightened 2px gap margin): must NOT activate resize or eat clicks.
    firePrimaryPointer(document.body, "pointermove", {
      clientX: 316,
      clientY: 200,
    })
    expect(handle).toHaveAttribute("data-resize-handle-state", "inactive")
    expect(
      firePrimaryPointer(document.body, "pointerdown", {
        clientX: 316,
        clientY: 200,
      })
    ).toBe(true)
    firePrimaryPointer(window, "pointerup", {
      clientX: 316,
      clientY: 200,
    })

    // Within 2px of the gap edge: activates resize hover normally.
    firePrimaryPointer(document.body, "pointermove", {
      clientX: 319,
      clientY: 200,
    })
    expect(handle).toHaveAttribute("data-resize-handle-state", "hover")

    // Clean up global cursor state by moving away.
    firePrimaryPointer(document.body, "pointermove", {
      clientX: 100,
      clientY: 200,
    })
    expect(handle).toHaveAttribute("data-resize-handle-state", "inactive")
  })

  it("unregisters handles inside a hidden keep-alive surface so they never hijack pointer events", () => {
    const { container, rerender } = render(
      <OverlayHostHiddenProvider hidden={false}>
        <ResizablePanelGroup direction="horizontal">
          <ResizablePanel defaultSize={50} />
          <ResizableHandle />
          <ResizablePanel defaultSize={50} />
        </ResizablePanelGroup>
      </OverlayHostHiddenProvider>
    )
    const handle = container.querySelector<HTMLElement>(
      "[data-panel-resize-handle-id]"
    )!
    vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(
      new DOMRect(200, 40, 1, 760)
    )

    firePrimaryPointer(document.body, "pointermove", {
      clientX: 200,
      clientY: 200,
    })
    expect(handle).toHaveAttribute("data-resize-handle-state", "hover")

    rerender(
      <OverlayHostHiddenProvider hidden>
        <ResizablePanelGroup direction="horizontal">
          <ResizablePanel defaultSize={50} />
          <ResizableHandle />
          <ResizablePanel defaultSize={50} />
        </ResizablePanelGroup>
      </OverlayHostHiddenProvider>
    )
    expect(handle).toHaveAttribute("data-panel-resize-handle-enabled", "false")

    const downAllowed = firePrimaryPointer(document.body, "pointerdown", {
      clientX: 200,
      clientY: 200,
    })
    expect(downAllowed).toBe(true)
    firePrimaryPointer(window, "pointerup", {
      clientX: 200,
      clientY: 200,
    })
  })

  it("disables workspace gap handles while sliding or covered by a workbench route", () => {
    const layoutSource = readFileSync(
      resolve(__dirname, "../../app/workspace/layout.tsx"),
      "utf8"
    )
    expect(layoutSource).toContain("!isConversations ||")
    expect(layoutSource).toContain(
      "disabled={!sidebarOpen || shellSlideAnimating}"
    )
    expect(layoutSource).toContain(
      "disabled={!terminalOpen || terminalAnimating}"
    )
    expect(layoutSource).toContain("disabled={!auxOpen || shellSlideAnimating}")
  })
})
