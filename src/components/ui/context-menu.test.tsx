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

  it("keeps an enclosing Dialog open when dismissing a nested ContextMenu", async () => {
    const onDialogOpenChange = vi.fn()
    render(
      <Dialog open onOpenChange={onDialogOpenChange}>
        <DialogContent>
          <DialogTitle>Preview</DialogTitle>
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

    fireEvent.contextMenu(screen.getByTestId("dialog-target"))
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeTruthy()
    await settle()

    const backdrop = document.querySelector(
      "[data-slot=context-menu-backdrop]"
    )!
    fireMouse(backdrop, "pointerdown")
    fireMouse(backdrop, "pointerup")
    fireMouse(backdrop, "click")
    await settle()

    expect(screen.queryByRole("menu")).toBeNull()
    expect(onDialogOpenChange).not.toHaveBeenCalled()
  })
})
