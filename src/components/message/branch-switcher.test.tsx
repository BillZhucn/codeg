import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { BranchSwitcher } from "./branch-switcher"
import enMessages from "@/i18n/messages/en.json"
import type { BranchSwitcherInfo } from "@/lib/types"

function renderSwitcher(props: React.ComponentProps<typeof BranchSwitcher>) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <BranchSwitcher {...props} />
    </NextIntlClientProvider>
  )
}

function makeSwitcher(
  overrides: Partial<BranchSwitcherInfo> = {}
): BranchSwitcherInfo {
  return {
    forkUserIndex: 0,
    turnId: "turn-0",
    agentMessageId: null,
    currentIndex: 0,
    total: 2,
    versions: [
      {
        branchId: "b-root",
        externalId: "s1",
        labelPreview: "First attempt",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        branchId: "b-2",
        externalId: "s2",
        labelPreview: "Second attempt",
        createdAt: "2026-01-01T00:01:00Z",
      },
    ],
    ...overrides,
  }
}

describe("BranchSwitcher", () => {
  it("renders nothing when only one version exists", () => {
    const onSelectBranch = vi.fn()
    const { container } = renderSwitcher({
      switcher: makeSwitcher({
        total: 1,
        versions: [
          {
            branchId: "b-root",
            externalId: "s1",
            labelPreview: "Only",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
      onSelectBranch,
    })
    expect(container.firstChild).toBeNull()
  })

  it("displays 1 / 2 and navigates between versions", () => {
    const onSelectBranch = vi.fn()
    renderSwitcher({
      switcher: makeSwitcher({ currentIndex: 0 }),
      onSelectBranch,
    })

    expect(screen.getByTestId("branch-switcher-counter").textContent).toBe(
      "1 / 2"
    )
    const prevBtn = screen.getByRole("button", { name: "Previous version" })
    const nextBtn = screen.getByRole("button", { name: "Next version" })
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()

    fireEvent.click(nextBtn)
    expect(onSelectBranch).toHaveBeenCalledTimes(1)
    expect(onSelectBranch).toHaveBeenCalledWith("b-2")
  })

  it("supports middle index navigation in 3-version lists", () => {
    const onSelectBranch = vi.fn()
    const switcher = makeSwitcher({
      currentIndex: 1,
      total: 3,
      versions: [
        ...makeSwitcher().versions,
        {
          branchId: "b-3",
          externalId: "s3",
          labelPreview: "Third attempt",
          createdAt: "2026-01-01T00:02:00Z",
        },
      ],
    })
    renderSwitcher({ switcher, onSelectBranch })

    expect(screen.getByTestId("branch-switcher-counter").textContent).toBe(
      "2 / 3"
    )
    fireEvent.click(screen.getByRole("button", { name: "Previous version" }))
    fireEvent.click(screen.getByRole("button", { name: "Next version" }))
    expect(onSelectBranch).toHaveBeenNthCalledWith(1, "b-root")
    expect(onSelectBranch).toHaveBeenNthCalledWith(2, "b-3")
  })

  it("disables controls when busy or switching", () => {
    const onSelectBranch = vi.fn()
    renderSwitcher({
      switcher: makeSwitcher({ currentIndex: 1 }),
      disabled: true,
      switchingBranchId: "b-root",
      onSelectBranch,
    })

    const prevBtn = screen.getByRole("button", { name: "Previous version" })
    const nextBtn = screen.getByRole("button", { name: "Next version" })
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeDisabled()
    fireEvent.click(prevBtn)
    expect(onSelectBranch).not.toHaveBeenCalled()
  })
})
