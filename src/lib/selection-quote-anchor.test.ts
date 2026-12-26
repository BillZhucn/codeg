import { describe, expect, it } from "vitest"

import {
  captureQuoteSelectionAnchor,
  isValidQuoteSelectionAnchor,
  QUOTE_TURN_ATTR,
  resolveQuoteSelectionAnchor,
} from "./selection-quote-anchor"

describe("selection-quote-anchor", () => {
  it("captures and resolves a selection across multiple text nodes within a turn", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div ${QUOTE_TURN_ATTR}="turn-1">
        <p>目前没有必要放弃这个 <strong>fork</strong>，也没有充分理由从最新上游重新开发全部定制。</p>
        <p>剩余 86 个冲突值得进行一次系统性的集成，尤其是 ACP、Antigravity 历史解析。</p>
      </div>
    `
    const strong = container.querySelector("strong")!.firstChild as Text
    const firstParaTail = container.querySelectorAll("p")[0].lastChild as Text

    const range = document.createRange()
    range.setStart(strong, 0)
    range.setEnd(firstParaTail, 20)

    const anchor = captureQuoteSelectionAnchor(range, container)
    expect(anchor).toBeDefined()
    expect(isValidQuoteSelectionAnchor(anchor)).toBe(true)
    expect(anchor?.turnId).toBe("turn-1")
    expect(anchor?.exact).toBe("fork，也没有充分理由从最新上游重新开发全部定")

    const resolved = resolveQuoteSelectionAnchor(anchor!, container)
    expect(resolved?.toString()).toBe(anchor?.exact)
  })

  it("falls back to context-scored lookup when text shifts slightly before the selection", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div ${QUOTE_TURN_ATTR}="turn-2">
        <p>alpha target beta and later gamma target delta</p>
      </div>
    `
    const textNode = container.querySelector("p")!.firstChild as Text
    const secondTargetIdx = textNode.nodeValue!.lastIndexOf("target")
    const range = document.createRange()
    range.setStart(textNode, secondTargetIdx)
    range.setEnd(textNode, secondTargetIdx + "target".length)

    const anchor = captureQuoteSelectionAnchor(range, container)!
    expect(anchor.exact).toBe("target")

    // Prepend extra words so raw offsets move, forcing context disambiguation.
    textNode.nodeValue = `NEW PREFIX — ${textNode.nodeValue!}`
    const resolved = resolveQuoteSelectionAnchor(anchor, container)
    expect(resolved).not.toBeNull()
    expect(resolved!.toString()).toBe("target")
    expect(resolved!.startOffset).toBe(textNode.nodeValue.lastIndexOf("target"))
  })

  it("rejects selections spanning two different turns or outside the container", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div ${QUOTE_TURN_ATTR}="turn-a"><p>first</p></div>
      <div ${QUOTE_TURN_ATTR}="turn-b"><p>second</p></div>
    `
    const first = container.querySelectorAll("p")[0].firstChild as Text
    const second = container.querySelectorAll("p")[1].firstChild as Text
    const range = document.createRange()
    range.setStart(first, 0)
    range.setEnd(second, 3)

    expect(captureQuoteSelectionAnchor(range, container)).toBeUndefined()
  })

  it("does not rebind an offscreen persisted turn anchor onto another mounted turn with identical text", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div ${QUOTE_TURN_ATTR}="turn-visible">
        <p>Same repeated sentence here.</p>
      </div>
    `
    expect(
      resolveQuoteSelectionAnchor(
        {
          turnId: "turn-offscreen",
          startOffset: 0,
          endOffset: 22,
          exact: "Same repeated sentence",
          suffix: " here.",
        },
        container
      )
    ).toBeNull()
  })

  it("rebinds a settled transient live-* turn id only when a single mounted turn matches its context unambiguously", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div ${QUOTE_TURN_ATTR}="turn-old">
        <p>Other context around target phrase in old turn.</p>
      </div>
      <div ${QUOTE_TURN_ATTR}="turn-settled">
        <p>Exact prefix before target phrase and exact suffix.</p>
      </div>
    `
    const anchor = {
      turnId: "live-42-stream",
      startOffset: 20,
      endOffset: 33,
      exact: "target phrase",
      prefix: "Exact prefix before ",
      suffix: " and exact suffix.",
    }
    const resolved = resolveQuoteSelectionAnchor(anchor, container)
    expect(resolved?.toString()).toBe("target phrase")

    // Add a duplicate turn with identical surrounding context: ambiguous -> null.
    const dup = document.createElement("div")
    dup.setAttribute(QUOTE_TURN_ATTR, "turn-settled-dup")
    dup.innerHTML = "<p>Exact prefix before target phrase and exact suffix.</p>"
    container.appendChild(dup)
    expect(resolveQuoteSelectionAnchor(anchor, container)).toBeNull()
  })
})
