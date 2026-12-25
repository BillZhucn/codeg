import { act, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import {
  AuxPanelRefreshProvider,
  createAuxTabRefreshBus,
  useAuxTabRefresh,
} from "./aux-panel-refresh-context"

function Subscriber({
  tab,
  onRefresh,
}: {
  tab: string
  onRefresh: () => void
}) {
  useAuxTabRefresh(tab, onRefresh)
  return null
}

describe("AuxPanelRefreshContext", () => {
  it("is a no-op outside AuxPanelRefreshProvider", () => {
    const onRefresh = vi.fn()
    expect(() =>
      render(<Subscriber tab="pull_requests" onRefresh={onRefresh} />)
    ).not.toThrow()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it("emits only to subscribers of the matching tab and uses the latest callback", () => {
    const bus = createAuxTabRefreshBus()
    const firstPr = vi.fn()
    const latestPr = vi.fn()
    const otherPr = vi.fn()
    const issues = vi.fn()

    const { rerender, unmount } = render(
      <AuxPanelRefreshProvider bus={bus}>
        <Subscriber tab="pull_requests" onRefresh={firstPr} />
        <Subscriber tab="pull_requests" onRefresh={otherPr} />
        <Subscriber tab="issues" onRefresh={issues} />
      </AuxPanelRefreshProvider>
    )

    rerender(
      <AuxPanelRefreshProvider bus={bus}>
        <Subscriber tab="pull_requests" onRefresh={latestPr} />
        <Subscriber tab="pull_requests" onRefresh={otherPr} />
        <Subscriber tab="issues" onRefresh={issues} />
      </AuxPanelRefreshProvider>
    )

    act(() => {
      bus.emit("pull_requests")
    })
    expect(firstPr).not.toHaveBeenCalled()
    expect(latestPr).toHaveBeenCalledTimes(1)
    expect(otherPr).toHaveBeenCalledTimes(1)
    expect(issues).not.toHaveBeenCalled()

    unmount()
    act(() => {
      bus.emit("pull_requests")
    })
    expect(latestPr).toHaveBeenCalledTimes(1)
    expect(otherPr).toHaveBeenCalledTimes(1)
  })
})
