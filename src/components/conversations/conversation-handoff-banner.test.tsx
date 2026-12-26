import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import enMessages from "@/i18n/messages/en.json"
import type { ConversationHandoffTrail } from "@/lib/portable-handoff-api"

import {
  ConversationHandoffBanner,
  SessionDetailsHandoffSection,
} from "./conversation-handoff-banner"

const getConversationHandoffsMock =
  vi.fn<(conversationId: number) => Promise<ConversationHandoffTrail>>()
const openTabMock = vi.fn()

vi.mock("@/lib/portable-handoff-api", () => ({
  getConversationHandoffs: (id: number) => getConversationHandoffsMock(id),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async () => () => {}),
  onTransportReconnect: vi.fn(() => () => {}),
}))

vi.mock("@/stores/tab-store", () => ({
  useTabStore: {
    getState: () => ({
      openTab: openTabMock,
    }),
  },
}))

describe("ConversationHandoffBanner & SessionDetailsHandoffSection", () => {
  beforeEach(() => {
    getConversationHandoffsMock.mockReset()
    openTabMock.mockReset()
  })

  it("renders outgoing jump chips in source conversation banner and jumps on click", async () => {
    const openSession = vi.fn()
    getConversationHandoffsMock.mockResolvedValue({
      incoming: null,
      outgoing: [
        {
          conversationId: 601,
          folderId: 3,
          agentType: "codex",
          title: "Continue implementation",
          status: "in_progress",
          createdAt: "2026-12-26T10:00:00Z",
          available: true,
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionLinkOpenerContext.Provider value={openSession}>
          <ConversationHandoffBanner conversationId={600} />
        </SessionLinkOpenerContext.Provider>
      </NextIntlClientProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId("conversation-handoff-banner")).toBeTruthy()
    })
    const jumpBtn = screen.getByRole("button", {
      name: /Codex.*#601.*Continue implementation/i,
    })
    fireEvent.click(jumpBtn)
    expect(openSession).toHaveBeenCalledWith(601)
  })

  it("renders both incoming and outgoing links inside SessionDetailsHandoffSection", async () => {
    const onNavigated = vi.fn()
    getConversationHandoffsMock.mockResolvedValue({
      incoming: {
        conversationId: 599,
        folderId: 3,
        agentType: "claude_code",
        title: "Initial design",
        status: "completed",
        createdAt: "2026-12-26T09:00:00Z",
        available: true,
      },
      outgoing: [
        {
          conversationId: 602,
          folderId: 3,
          agentType: "gemini",
          title: "Final polish",
          status: "completed",
          createdAt: "2026-12-26T11:00:00Z",
          available: true,
        },
      ],
    })

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SessionDetailsHandoffSection
          conversationId={601}
          onNavigated={onNavigated}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId("session-details-handoff-section")).toBeTruthy()
    })
    const incomingBtn = screen.getByRole("button", {
      name: /#599.*Initial design/i,
    })
    fireEvent.click(incomingBtn)
    await waitFor(() => {
      expect(openTabMock).toHaveBeenCalledWith(
        3,
        599,
        "claude_code",
        false,
        "Initial design"
      )
    })
    expect(onNavigated).toHaveBeenCalledTimes(1)
  })
})
