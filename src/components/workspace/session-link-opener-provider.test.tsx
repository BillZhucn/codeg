import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  personalAgentConversationTarget: vi.fn(),
}))
const nav = vi.hoisted(() => ({
  openConversations: vi.fn(),
  openTab: vi.fn(),
}))
const toasts = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock("@/lib/api", () => api)
vi.mock("sonner", () => ({ toast: toasts }))
vi.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: nav.openConversations }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({ openTab: nav.openTab }),
}))
vi.mock("@/hooks/use-open-url-target", () => ({
  useOpenUrlTarget: () => () => ({ kind: "system", url: "" }),
  isPrimaryModifier: () => false,
}))
vi.mock("@/components/ai-elements/link-safety", () => ({
  openExternalTab: vi.fn(),
  openLinkWithSafety: vi.fn(),
  parseLocalFileTarget: () => null,
  useStreamdownLinkSafety: () => ({ enabled: false }),
}))

import { MarkdownLink } from "@/components/ai-elements/markdown-link"
import { PlainTextWithBadges } from "@/components/message/plain-text-with-badges"
import { SessionLinkOpenerProvider } from "./session-link-opener-provider"

afterEach(() => vi.clearAllMocks())

describe("SessionLinkOpenerProvider", () => {
  it("opens session badges from both MarkdownLink and PlainTextWithBadges", async () => {
    api.personalAgentConversationTarget.mockResolvedValue({
      conversation_id: 214,
      folder_id: 7,
      agent_type: "claude_code",
      title: "Permission",
    })

    render(
      <SessionLinkOpenerProvider>
        <MarkdownLink href="codeg://session/214">Permission</MarkdownLink>
        <PlainTextWithBadges text="check [Permission](codeg://session/214)" />
      </SessionLinkOpenerProvider>
    )

    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(2)
    for (const button of buttons) {
      expect(button).toHaveAttribute("data-session-link", "214")
    }

    fireEvent.click(buttons[0])
    expect(api.personalAgentConversationTarget).toHaveBeenCalledWith(214)
    await waitFor(() =>
      expect(nav.openTab).toHaveBeenCalledWith(
        7,
        214,
        "claude_code",
        false,
        "Permission"
      )
    )
    expect(nav.openConversations).toHaveBeenCalledTimes(1)

    vi.clearAllMocks()
    api.personalAgentConversationTarget.mockResolvedValue({
      conversation_id: 214,
      folder_id: 7,
      agent_type: "claude_code",
      title: "Permission",
    })

    fireEvent.click(buttons[1])
    expect(api.personalAgentConversationTarget).toHaveBeenCalledWith(214)
    await waitFor(() =>
      expect(nav.openTab).toHaveBeenCalledWith(
        7,
        214,
        "claude_code",
        false,
        "Permission"
      )
    )
    expect(nav.openConversations).toHaveBeenCalledTimes(1)
  })

  it("shows an error toast when the target lookup fails", async () => {
    api.personalAgentConversationTarget.mockRejectedValue(
      new Error("no conversation #214")
    )

    render(
      <SessionLinkOpenerProvider>
        <MarkdownLink href="codeg://session/214">Permission</MarkdownLink>
      </SessionLinkOpenerProvider>
    )

    fireEvent.click(screen.getByRole("button"))
    await waitFor(() => expect(toasts.error).toHaveBeenCalled())
    expect(nav.openConversations).not.toHaveBeenCalled()
    expect(nav.openTab).not.toHaveBeenCalled()
  })
})
