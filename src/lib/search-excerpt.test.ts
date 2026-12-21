import { describe, expect, it } from "vitest"

import {
  excerptParts,
  MARK_CLOSE,
  MARK_OPEN,
  shouldSearchConversationContent,
  stripExcerptMarkers,
} from "./search-excerpt"

describe("search-excerpt", () => {
  it("splits highlighted markers into plain and marked parts", () => {
    expect(excerptParts(`before ${MARK_OPEN}match${MARK_CLOSE} after`)).toEqual(
      [
        { text: "before ", mark: false },
        { text: "match", mark: true },
        { text: " after", mark: false },
      ]
    )
    expect(excerptParts(`${MARK_OPEN}open`)).toEqual([
      { text: "open", mark: true },
    ])
  })

  it("strips highlight markers cleanly", () => {
    expect(
      stripExcerptMarkers(
        `a ${MARK_OPEN}b${MARK_CLOSE} c ${MARK_OPEN}d${MARK_CLOSE}`
      )
    ).toBe("a b c d")
  })

  it("gates content search to 2+ ASCII chars or any non-ASCII char", () => {
    expect(shouldSearchConversationContent("")).toBe(false)
    expect(shouldSearchConversationContent("   ")).toBe(false)
    expect(shouldSearchConversationContent("a")).toBe(false)
    expect(shouldSearchConversationContent("ab")).toBe(true)
    expect(shouldSearchConversationContent("图")).toBe(true)
    expect(shouldSearchConversationContent("子对话")).toBe(true)
  })
})
