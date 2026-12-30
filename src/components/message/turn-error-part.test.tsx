import { render, screen, fireEvent } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  adaptTimelineTurn,
  type AdaptedContentPart,
} from "@/lib/adapters/ai-elements-adapter"
import { adaptLegacyTurn } from "@/lib/adapters/__fixtures__/legacy-turn"

import { ContentPartsRenderer } from "./content-parts-renderer"
import {
  isTurnErrorGroup,
  type ResolvedMessageGroup,
} from "./message-list-view"

/**
 * A failed turn closes on one muted line in the agent's own words — the
 * `turn_error` block a parser reads from the agent's record of the failure,
 * and the live stream appends when the adapter reports it. It must read as the
 * failure, never as a reply or as the yellow "System message" box.
 */

function group(parts: AdaptedContentPart[]): ResolvedMessageGroup {
  return { id: "g", role: "system", parts, resources: [], images: [] }
}

describe("a failed turn's line", () => {
  it("adapts a turn_error block into a turn-error part", () => {
    const adapted = adaptLegacyTurn(
      {
        id: "turn-3",
        role: "system",
        blocks: [{ type: "turn_error", message: "API Error: 503" }],
        timestamp: "2026-10-10T00:00:00Z",
      },
      {
        attachedResources: "Attached resources",
        toolCallFailed: "Tool failed",
        pageHandoffName: () => "",
      }
    )
    expect(adapted.content).toEqual([
      { type: "turn-error", message: "API Error: 503" },
    ])
  })

  it("preserves optional turn_error details when present", () => {
    const [adapted] = adaptTimelineTurn(
      {
        key: "t",
        turn: { turn_id: "t", attempt: 1 },
        live: false,
        items: [
          {
            id: "turn-3d",
            turn_id: "t",
            type: "error",
            status: "failed",
            failure: {
              class: "other",
              message: "Agent execution error: Output retries exhausted",
              details:
                "  Model: gemini-flash-worker-agy\nStop reason: STOP_REASON_ERROR (13)  ",
            },
          },
        ],
      },
      {
        text: {
          attachedResources: "Attached resources",
          toolCallFailed: "Tool failed",
          pageHandoffName: () => "",
        },
      }
    )
    expect(adapted.content).toEqual([
      {
        type: "turn-error",
        message: "Agent execution error: Output retries exhausted",
        details:
          "Model: gemini-flash-worker-agy\nStop reason: STOP_REASON_ERROR (13)",
      },
    ])
  })

  it("renders as a note carrying the agent's words", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ContentPartsRenderer
          parts={[
            {
              type: "turn-error",
              message: "stream disconnected before completion",
            },
          ]}
          role="system"
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("note")).toHaveTextContent(
      "Turn failed: stream disconnected before completion"
    )
  })

  it("keeps diagnostic details collapsed by default and expands on toggle", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ContentPartsRenderer
          parts={[
            {
              type: "turn-error",
              message: "Agent execution error: Output retries exhausted",
              details:
                "Model: gemini-flash-worker-agy\nStop reason: STOP_REASON_ERROR (13)",
            },
          ]}
          role="system"
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("note")).toHaveTextContent(
      "Turn failed: Agent execution error: Output retries exhausted"
    )
    const toggle = screen.getByRole("button", { name: "Diagnostic details" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("turn-error-details")).toBeNull()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("turn-error-details")).toHaveTextContent(
      "Model: gemini-flash-worker-agy"
    )
    expect(screen.getByTestId("turn-error-details")).toHaveTextContent(
      "Stop reason: STOP_REASON_ERROR (13)"
    )
  })

  it("is a system group of its own only when nothing else is in it", () => {
    const line: AdaptedContentPart = { type: "turn-error", message: "x" }
    expect(isTurnErrorGroup(group([line]))).toBe(true)
    expect(isTurnErrorGroup(group([line, { type: "text", text: "y" }]))).toBe(
      false
    )
    expect(isTurnErrorGroup(group([]))).toBe(false)
  })
})
