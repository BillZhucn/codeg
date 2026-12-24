import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  acquireTabHibernationHold,
  clearTabHibernationHolds,
  hasTabHibernationHold,
  TabHibernationHoldProvider,
  useTabHibernationHold,
} from "@/contexts/tab-hibernation-hold-context"
import { UserMessageEditor } from "@/components/message/message-list-view"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}))
vi.mock("@/hooks/use-web-link", () => ({ useWebLinkDown: () => false }))

function HoldConsumer({ active }: { active: boolean }) {
  useTabHibernationHold(active)
  return null
}

describe("tab hibernation hold registry and context", () => {
  beforeEach(() => {
    clearTabHibernationHolds()
  })

  afterEach(() => {
    cleanup()
    clearTabHibernationHolds()
  })

  it("ref-counts concurrent holds and ignores duplicate release calls", () => {
    const releaseA = acquireTabHibernationHold("tab-1")
    const releaseB = acquireTabHibernationHold("tab-1")
    expect(hasTabHibernationHold("tab-1")).toBe(true)

    releaseA()
    releaseA()
    expect(hasTabHibernationHold("tab-1")).toBe(true)

    releaseB()
    expect(hasTabHibernationHold("tab-1")).toBe(false)
  })

  it("clears holds per tab or globally", () => {
    acquireTabHibernationHold("tab-1")
    acquireTabHibernationHold("tab-2")

    clearTabHibernationHolds("tab-1")
    expect(hasTabHibernationHold("tab-1")).toBe(false)
    expect(hasTabHibernationHold("tab-2")).toBe(true)

    clearTabHibernationHolds()
    expect(hasTabHibernationHold("tab-2")).toBe(false)
  })

  it("acquires and releases via useTabHibernationHold inside a provider", () => {
    const { rerender, unmount } = render(
      <TabHibernationHoldProvider tabId="tab-3">
        <HoldConsumer active={true} />
      </TabHibernationHoldProvider>
    )
    expect(hasTabHibernationHold("tab-3")).toBe(true)

    rerender(
      <TabHibernationHoldProvider tabId="tab-3">
        <HoldConsumer active={false} />
      </TabHibernationHoldProvider>
    )
    expect(hasTabHibernationHold("tab-3")).toBe(false)

    rerender(
      <TabHibernationHoldProvider tabId="tab-3">
        <HoldConsumer active={true} />
      </TabHibernationHoldProvider>
    )
    expect(hasTabHibernationHold("tab-3")).toBe(true)

    unmount()
    expect(hasTabHibernationHold("tab-3")).toBe(false)
  })

  it("is a no-op outside a provider", () => {
    expect(() => render(<HoldConsumer active={true} />)).not.toThrow()
  })

  it("holds the owning tab while UserMessageEditor is mounted, including during edits and failed submits", async () => {
    const onCancel = vi.fn()
    const onSubmit = vi.fn(async () => {})
    const { unmount } = render(
      <TabHibernationHoldProvider tabId="tab-7">
        <UserMessageEditor
          initialText="Original prompt"
          disabled={false}
          onCancel={onCancel}
          onSubmit={onSubmit}
        />
      </TabHibernationHoldProvider>
    )
    expect(hasTabHibernationHold("tab-7")).toBe(true)

    const textarea = screen.getByRole("textbox", { name: "editMessage" })
    fireEvent.change(textarea, { target: { value: "Edited unsent text" } })
    expect(hasTabHibernationHold("tab-7")).toBe(true)

    // Submit stays open when the host does not unmount the editor (e.g. failed rewind).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "editMessageSend" }))
    })
    expect(onSubmit).toHaveBeenCalledWith("Edited unsent text")
    expect(hasTabHibernationHold("tab-7")).toBe(true)

    unmount()
    expect(hasTabHibernationHold("tab-7")).toBe(false)
  })
})
