import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu"

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function fireMouse(target: Element, type: string, button = 0) {
  fireEvent(
    target,
    new MouseEvent(type, { bubbles: true, cancelable: true, button })
  )
}

describe("ContextMenu lazy activation and non-modal shielding", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("attaches zero global keydown listeners while closed and cleans up after closing", async () => {
    const addSpy = vi.spyOn(document, "addEventListener")
    const removeSpy = vi.spyOn(document, "removeEventListener")

    render(
      <div>
        {Array.from({ length: 50 }, (_, idx) => (
          <ContextMenu key={idx}>
            <ContextMenuTrigger data-testid={`trigger-${idx}`}>
              Row {idx}
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Action {idx}</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        ))}
      </div>
    )

    const idleKeydowns = addSpy.mock.calls.filter(
      ([type]) => type === "keydown"
    )
    expect(idleKeydowns).toHaveLength(0)

    // Open one menu: only that single menu mounts Radix's listeners.
    fireEvent.contextMenu(screen.getByTestId("trigger-3"), {
      clientX: 120,
      clientY: 64,
    })
    expect(screen.getByRole("menuitem", { name: "Action 3" })).toBeTruthy()

    // Dismiss via Escape: once closed, the Radix root unmounts cleanly.
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()

    const addedKeydowns = addSpy.mock.calls.filter(
      ([type]) => type === "keydown"
    ).length
    const removedKeydowns = removeSpy.mock.calls.filter(
      ([type]) => type === "keydown"
    ).length
    expect(removedKeydowns).toBeGreaterThanOrEqual(addedKeydowns)
  })

  it("opens non-modally without mutating body pointer-events or aria-hidden, while rendering a backdrop shield", async () => {
    const { container } = render(
      <div data-testid="app-root">
        <ContextMenu>
          <ContextMenuTrigger data-testid="target">Target</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Inspect</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    )

    fireEvent.contextMenu(screen.getByTestId("target"), {
      clientX: 80,
      clientY: 90,
    })
    expect(screen.getByRole("menuitem", { name: "Inspect" })).toBeTruthy()

    // Neither inherited body pointer-events nor aria-hidden tree walk runs.
    expect(document.body.style.pointerEvents).toBe("")
    expect(container.getAttribute("aria-hidden")).toBeNull()
    const backdrop = document.querySelector("[data-slot=context-menu-backdrop]")
    expect(backdrop).not.toBeNull()

    await settle()
    fireMouse(backdrop!, "pointerdown")
    expect(screen.queryByRole("menu")).toBeNull()
    expect(
      document.querySelector("[data-slot=context-menu-backdrop]")
    ).toBeNull()
  })

  it("keeps an enclosing Dialog open and shields underlying controls when dismissing a nested ContextMenu", async () => {
    const onDialogOpenChange = vi.fn()
    const onUnderlyingClick = vi.fn()
    render(
      <Dialog open onOpenChange={onDialogOpenChange}>
        <DialogContent>
          <DialogTitle>Preview</DialogTitle>
          <button
            type="button"
            data-testid="dialog-action"
            onClick={onUnderlyingClick}
          >
            Commit
          </button>
          <ContextMenu>
            <ContextMenuTrigger data-testid="dialog-target">
              Right click me
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Copy</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </DialogContent>
      </Dialog>
    )
    await settle()

    // Modal Dialog disables body pointer-events and re-enables them on its own content.
    const dialogAction = screen.getByTestId("dialog-action")
    expect(document.body.style.pointerEvents).toBe("none")
    expect(window.getComputedStyle(dialogAction).pointerEvents).toBe("auto")

    fireEvent.contextMenu(screen.getByTestId("dialog-target"))
    const menu = screen.getByRole("menu")
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeTruthy()
    await settle()

    const backdrop = document.querySelector<HTMLElement>(
      "[data-slot=context-menu-backdrop]"
    )!
    expect(backdrop).not.toBeNull()
    // Backdrop must explicitly override body's `pointer-events: none` and stack
    // between the Dialog and the ContextMenu popper wrapper.
    expect(window.getComputedStyle(backdrop).pointerEvents).toBe("auto")
    expect(
      backdrop.compareDocumentPosition(dialogAction) &
        Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy()
    expect(
      backdrop.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // Simulate hit-testing an outside press over the Dialog's button: pick the
    // topmost layer above the click point whose computed pointer-events is enabled.
    const outsideLayersInPaintOrder = [dialogAction, backdrop]
    const hitTarget = [...outsideLayersInPaintOrder]
      .reverse()
      .find((el) => window.getComputedStyle(el).pointerEvents !== "none")!
    expect(hitTarget).toBe(backdrop)

    fireMouse(hitTarget, "pointerdown")
    fireMouse(hitTarget, "pointerup")
    fireMouse(hitTarget, "click")
    await settle()

    expect(screen.queryByRole("menu")).toBeNull()
    expect(onUnderlyingClick).not.toHaveBeenCalled()
    expect(onDialogOpenChange).not.toHaveBeenCalled()
  })
})
