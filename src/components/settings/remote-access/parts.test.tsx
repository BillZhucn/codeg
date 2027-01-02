import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { ItemRow, StatusRowCard } from "./parts"

function renderRow(onToggle?: () => void, onControl = vi.fn()) {
  render(
    <ItemRow
      icon={<span>icon</span>}
      title="Title"
      line="State line"
      controls={
        <button type="button" onClick={onControl}>
          control
        </button>
      }
      detail={<div>Detail body</div>}
      onToggle={onToggle}
    />
  )
  return onControl
}

describe("ItemRow", () => {
  it("toggles when the row itself is clicked", () => {
    const onToggle = vi.fn()
    renderRow(onToggle)
    fireEvent.click(screen.getByText("Title"))
    fireEvent.click(screen.getByText("State line"))
    fireEvent.click(screen.getByText("icon"))
    expect(onToggle).toHaveBeenCalledTimes(3)
  })

  it("leaves clicks on its controls and its settings alone", () => {
    const onToggle = vi.fn()
    const onControl = renderRow(onToggle)
    fireEvent.click(screen.getByRole("button", { name: "control" }))
    fireEvent.click(screen.getByText("Detail body"))
    expect(onControl).toHaveBeenCalledTimes(1)
    expect(onToggle).not.toHaveBeenCalled()
  })

  it("is not clickable without onToggle", () => {
    renderRow()
    const row = screen.getByText("Title").closest(".px-4")
    expect(row?.className).not.toContain("cursor-pointer")
  })

  it("removes detail left indent and wraps wide controls on narrow screens", () => {
    renderRow()
    const detailWrapper = screen.getByText("Detail body").parentElement
    expect(detailWrapper).toHaveClass("ps-12", "max-sm:ps-0")
    const controlsWrapper = screen.getByRole("button", {
      name: "control",
    }).parentElement
    expect(controlsWrapper).toHaveClass("flex-wrap", "max-w-full")
  })
})

describe("StatusRowCard", () => {
  it("drops actions onto a full-width second row on narrow screens", () => {
    render(
      <StatusRowCard
        label="Remote status"
        icon={<span>icon</span>}
        body={<div>Status details</div>}
        actions={<button type="button">Pair phone</button>}
      />
    )
    const section = screen.getByRole("region", { name: "Remote status" })
    expect(section).toHaveClass("max-sm:grid-cols-[2.25rem_minmax(0,1fr)]")
    const actionsWrapper = screen.getByRole("button", {
      name: "Pair phone",
    }).parentElement
    expect(actionsWrapper).toHaveClass(
      "flex-wrap",
      "max-sm:col-span-2",
      "max-sm:justify-start"
    )
  })
})
