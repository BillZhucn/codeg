import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it } from "vitest"

import {
  SettingCard,
  SettingControlLayout,
  SettingFieldBox,
  SettingFieldPair,
  SettingGroup,
  SettingInlineInputRow,
  SettingItemRow,
  SettingOptionGrid,
  SettingRow,
  SettingTrailingCluster,
} from "@/components/shared/setting-card"
import { SettingsSection } from "@/components/shared/settings-section"
import { MobileUiProvider } from "@/contexts/mobile-ui-context"

/**
 * The row grammar every settings page shares: title on the left, a compact
 * control pinned right. The phone UI (`/mobile`, `MobileUiProvider`) is too
 * narrow for a `w-52` select beside a title, so there a field (select, input,
 * text area) goes under the text at full width, while a switch or a button
 * keeps its place at the end of the title's line. Pinned here by class,
 * because jsdom has no layout — and because the desktop's row is meant to
 * stay exactly what it was: 34 call sites share it.
 */

function controlWrapperOf(testId: string): HTMLElement {
  return screen.getByTestId(testId).parentElement as HTMLElement
}

function rowOf(testId: string): HTMLElement {
  return controlWrapperOf(testId).parentElement as HTMLElement
}

function textOf(testId: string): HTMLElement {
  return rowOf(testId).firstElementChild as HTMLElement
}

const desktop = (node: ReactNode) => node
const phone = (node: ReactNode) => <MobileUiProvider>{node}</MobileUiProvider>

function renderRow(wrap: (node: ReactNode) => ReactNode) {
  return render(
    <>
      {wrap(
        <SettingCard>
          <SettingRow
            title="Theme"
            description="How the app looks"
            control={<input data-testid="row-control" className="w-52" />}
          />
        </SettingCard>
      )}
    </>
  )
}

function renderSection(
  wrap: (node: ReactNode) => ReactNode,
  collapsible?: boolean
) {
  return render(
    <>
      {wrap(
        <SettingsSection
          title="Language"
          collapsible={collapsible}
          open={collapsible ? true : undefined}
          control={<input data-testid="section-control" className="w-52" />}
        >
          {collapsible ? <p>body</p> : null}
        </SettingsSection>
      )}
    </>
  )
}

/** The phone's own classes: a field under the text at full width, anything
 *  else at the end of the title's line. */
function expectPhoneStacking(testId: string) {
  const wrapper = controlWrapperOf(testId)
  expect(wrapper).toHaveClass(
    "ms-auto",
    "has-[>[role=combobox]]:basis-full",
    "[&>[role=combobox]]:w-full",
    "has-[>input:not([aria-hidden])]:basis-full",
    "[&>input:not([aria-hidden])]:w-full"
  )
  expect(rowOf(testId)).toHaveClass("flex-wrap")
  expect(textOf(testId)).toHaveClass("flex-[1_1_10rem]")
}

describe("SettingRow", () => {
  it("keeps the desktop row exactly as it was", () => {
    renderRow(desktop)
    expect(controlWrapperOf("row-control").className).toBe("shrink-0")
    expect(rowOf("row-control").className).toBe(
      "flex justify-between gap-3 items-start"
    )
    expect(textOf("row-control").className).toBe("flex min-w-0 flex-col gap-1")
  })

  it("puts a field under the text, full width, in the phone UI", () => {
    renderRow(phone)
    expectPhoneStacking("row-control")
  })
})

describe("SettingsSection", () => {
  it("keeps the desktop heading row exactly as it was", () => {
    renderSection(desktop)
    expect(controlWrapperOf("section-control").className).toBe("shrink-0")
    expect(rowOf("section-control").className).toBe(
      "flex justify-between gap-3 items-center"
    )
    expect(textOf("section-control").className).toBe("min-w-0 space-y-1")
  })

  it("keeps the desktop collapsible heading row exactly as it was", () => {
    renderSection(desktop, true)
    expect(controlWrapperOf("section-control").className).toBe(
      "relative shrink-0"
    )
    expect(rowOf("section-control")).not.toHaveClass("flex-wrap")
    expect(textOf("section-control").className).toBe("min-w-0 flex-1 space-y-1")
  })

  it("stacks a field under the heading in the phone UI", () => {
    renderSection(phone)
    expectPhoneStacking("section-control")
  })

  it("stacks a collapsible section's field too", () => {
    renderSection(phone, true)
    expectPhoneStacking("section-control")
    expect(controlWrapperOf("section-control")).toHaveClass("relative")
  })
})

describe("SettingGroup", () => {
  it("has its title, explanation and control over what is in it", () => {
    render(
      <SettingGroup
        title="Rules"
        description="How one is picked"
        control={<button type="button">Reset</button>}
      >
        <p>Content</p>
      </SettingGroup>
    )
    const heading = screen.getByRole("heading", { level: 3, name: "Rules" })
    const head = heading.parentElement!.parentElement!
    expect(head).toContainElement(screen.getByText("How one is picked"))
    expect(head).toContainElement(screen.getByRole("button", { name: "Reset" }))
    expect(head.nextElementSibling).toBe(screen.getByText("Content"))
  })

  it("starts with the explanation where there is no title", () => {
    render(
      <SettingGroup
        description="What it needs"
        control={<button type="button">Diagnose</button>}
      />
    )
    expect(screen.queryByRole("heading")).toBeNull()
    expect(screen.getByText("What it needs").parentElement).toContainElement(
      screen.getByRole("button", { name: "Diagnose" })
    )
  })

  it("wraps wide controls under the title or explanation in the phone UI", () => {
    render(
      phone(
        <SettingGroup
          description="What it needs"
          control={
            <button type="button" data-testid="group-control">
              Diagnose
            </button>
          }
        />
      )
    )
    const controlWrapper = controlWrapperOf("group-control")
    const row = rowOf("group-control")
    const description = screen.getByText("What it needs")
    expect(row).toHaveClass("flex-wrap")
    expect(description).toHaveClass("flex-[1_1_10rem]")
    expect(controlWrapper).toHaveClass("ms-auto", "max-w-full", "min-w-0")
  })
})

describe("an explanation below", () => {
  const row = (
    <SettingRow
      title="Theme"
      description="How the app looks"
      descriptionBelow
      control={<input data-testid="row-control" />}
    />
  )

  it("has the row's whole width on the desktop", () => {
    render(row)
    expect(rowOf("row-control")).not.toHaveTextContent("How the app looks")
    expect(rowOf("row-control").nextElementSibling).toHaveTextContent(
      "How the app looks"
    )
  })

  it("stays with the title on the phone, over the control", () => {
    render(phone(row))
    expect(textOf("row-control")).toHaveTextContent("How the app looks")
  })
})

describe("SettingControlLayout", () => {
  it("keeps one horizontal row on desktop and stacks fields in the phone UI", () => {
    const view = render(
      <SettingControlLayout
        text={<span>Effort</span>}
        control={
          <button
            role="combobox"
            aria-controls="ctrl-list"
            aria-expanded={false}
            data-testid="ctrl-select"
          />
        }
      />
    )
    expect(rowOf("ctrl-select")).not.toHaveClass("flex-wrap")
    expect(controlWrapperOf("ctrl-select").className).toBe("shrink-0")
    view.unmount()

    render(
      phone(
        <SettingControlLayout
          text={<span>Effort</span>}
          control={
            <button
              role="combobox"
              aria-controls="ctrl-list"
              aria-expanded={false}
              data-testid="ctrl-select"
            />
          }
        />
      )
    )
    expectPhoneStacking("ctrl-select")
  })
})

describe("SettingItemRow", () => {
  it("truncates on desktop and stacks comboboxes or control groups in the phone UI", () => {
    const view = render(
      <SettingItemRow
        label="Agent finished"
        control={
          <div data-control-group="" data-testid="item-group">
            <button
              role="combobox"
              aria-controls="item-list"
              aria-expanded={false}
            />
          </div>
        }
      />
    )
    expect(screen.getByText("Agent finished")).toHaveClass("truncate")
    expect(rowOf("item-group")).not.toHaveClass("flex-wrap")
    view.unmount()

    render(
      phone(
        <SettingItemRow
          label="Agent finished"
          control={
            <div data-control-group="" data-testid="item-group">
              <button
                role="combobox"
                aria-controls="item-list"
                aria-expanded={false}
              />
            </div>
          }
        />
      )
    )
    expect(screen.getByText("Agent finished")).toHaveClass(
      "flex-[1_1_9rem]",
      "break-words"
    )
    expect(controlWrapperOf("item-group")).toHaveClass(
      "has-[>[data-control-group]]:basis-full",
      "[&>[data-control-group]]:w-full",
      "[&>[data-control-group]>[role=combobox]]:flex-1"
    )
  })
})

describe("SettingInlineInputRow", () => {
  it("stays inline on desktop and puts the input on its own full-width line in the phone UI", () => {
    const view = render(
      <SettingInlineInputRow
        input={<input data-testid="inline-input" />}
        controls={<button data-testid="inline-action">Save</button>}
      />
    )
    expect(screen.getByTestId("inline-input").parentElement).not.toHaveClass(
      "basis-full"
    )
    view.unmount()

    render(
      phone(
        <SettingInlineInputRow
          input={<input data-testid="inline-input" />}
          controls={<button data-testid="inline-action">Save</button>}
        />
      )
    )
    expect(screen.getByTestId("inline-input").parentElement).toHaveClass(
      "basis-full",
      "[&>input]:w-full"
    )
    expect(screen.getByTestId("inline-action").parentElement).toHaveClass(
      "ms-auto",
      "flex-wrap",
      "justify-end"
    )
  })
})

describe("SettingOptionGrid & SettingFieldBox & SettingFieldPair & SettingTrailingCluster", () => {
  it("reduces columns in SettingOptionGrid under the phone UI", () => {
    const view = render(
      <SettingOptionGrid variant="wide" data-testid="opt-grid">
        <div />
      </SettingOptionGrid>
    )
    expect(screen.getByTestId("opt-grid")).toHaveClass(
      "grid-cols-2",
      "sm:grid-cols-3",
      "md:grid-cols-4"
    )
    view.unmount()

    render(
      phone(
        <SettingOptionGrid variant="wide" data-testid="opt-grid">
          <div />
        </SettingOptionGrid>
      )
    )
    expect(screen.getByTestId("opt-grid")).toHaveClass("grid-cols-1")
    expect(screen.getByTestId("opt-grid")).not.toHaveClass("md:grid-cols-4")
  })

  it("uses fixed measure on desktop and full width in SettingFieldBox under the phone UI", () => {
    const view = render(
      <SettingFieldBox width="lg" data-testid="field-box">
        <input />
      </SettingFieldBox>
    )
    expect(screen.getByTestId("field-box")).toHaveClass("w-72")
    view.unmount()

    render(
      phone(
        <SettingFieldBox width="lg" data-testid="field-box">
          <input />
        </SettingFieldBox>
      )
    )
    expect(screen.getByTestId("field-box")).toHaveClass("w-full", "flex-1")
    expect(screen.getByTestId("field-box")).not.toHaveClass("w-72")
  })

  it("stacks SettingFieldPair vertically under the phone UI", () => {
    const view = render(
      <SettingFieldPair data-testid="field-pair">
        <input />
        <input />
      </SettingFieldPair>
    )
    expect(screen.getByTestId("field-pair")).toHaveClass("grid-cols-2")
    view.unmount()

    render(
      phone(
        <SettingFieldPair data-testid="field-pair">
          <input />
          <input />
        </SettingFieldPair>
      )
    )
    expect(screen.getByTestId("field-pair")).toHaveClass("grid-cols-1")
  })

  it("wraps meta above actions in SettingTrailingCluster under the phone UI", () => {
    const view = render(
      <SettingTrailingCluster
        meta={<span data-testid="cluster-meta">Used by Claude</span>}
        actions={<button data-testid="cluster-btn">Edit</button>}
      />
    )
    expect(
      screen.getByTestId("cluster-meta").parentElement?.parentElement
    ).not.toHaveClass("flex-wrap")
    expect(screen.getByTestId("cluster-meta").parentElement).toHaveClass(
      "sm:text-end"
    )
    view.unmount()

    render(
      phone(
        <SettingTrailingCluster
          meta={<span data-testid="cluster-meta">Used by Claude</span>}
          actions={<button data-testid="cluster-btn">Edit</button>}
        />
      )
    )
    expect(
      screen.getByTestId("cluster-meta").parentElement?.parentElement
    ).toHaveClass("flex-wrap")
    expect(screen.getByTestId("cluster-meta").parentElement).toHaveClass(
      "flex-[1_1_10rem]",
      "text-start"
    )
  })
})
