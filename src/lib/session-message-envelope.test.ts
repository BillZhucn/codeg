import { describe, expect, it } from "vitest"

import {
  extractSessionMessageDisplayText,
  linkifyBareCodegSessionUris,
  parseSessionMessageEnvelope,
} from "./session-message-envelope"

describe("parseSessionMessageEnvelope", () => {
  it("parses full header with agent, title, multiline body, and reply hint", () => {
    const raw = [
      "[Message from codeg://session/271 (codex · 深入审查并完善学术文档)]",
      "Line 1 **bold**",
      "",
      "Line 2 with [doc](file:///tmp/a.md)",
      "",
      "(Reply to session #271 via send_session_message if a response is needed.)",
    ].join("\n")

    expect(parseSessionMessageEnvelope(raw)).toEqual({
      sessionId: 271,
      rawSessionId: "271",
      agentType: "codex",
      title: "深入审查并完善学术文档",
      body: "Line 1 **bold**\n\nLine 2 with [doc](file:///tmp/a.md)",
    })
  })

  it("handles agent-only, title-only (with parens and ·), and id-only headers", () => {
    expect(
      parseSessionMessageEnvelope(
        "[Message from codeg://session/12 (antigravity)]\nhi"
      )
    ).toEqual({
      sessionId: 12,
      rawSessionId: "12",
      agentType: "antigravity",
      title: null,
      body: "hi",
    })

    expect(
      parseSessionMessageEnvelope(
        "[Message from codeg://session/34 (Fix (v2) · notes)]\ncheck"
      )
    ).toEqual({
      sessionId: 34,
      rawSessionId: "34",
      agentType: null,
      title: "Fix (v2) · notes",
      body: "check",
    })

    expect(
      parseSessionMessageEnvelope("[Message from codeg://session/42]\nping")
    ).toEqual({
      sessionId: 42,
      rawSessionId: "42",
      agentType: null,
      title: null,
      body: "ping",
    })
  })

  it("handles unknown sender, out-of-range numeric id, and leading whitespace/CRLF", () => {
    expect(
      parseSessionMessageEnvelope(
        "  [Message from codeg://session/unknown]\r\nhello\r\nworld"
      )
    ).toEqual({
      sessionId: null,
      rawSessionId: "unknown",
      agentType: null,
      title: null,
      body: "hello\nworld",
    })

    expect(
      parseSessionMessageEnvelope(
        "[Message from codeg://session/999999999999]\nhi"
      )
    ).toEqual({
      sessionId: null,
      rawSessionId: "999999999999",
      agentType: null,
      title: null,
      body: "hi",
    })
  })

  it("returns null for ordinary user messages or malformed headers", () => {
    expect(parseSessionMessageEnvelope("hello world")).toBeNull()
    expect(
      parseSessionMessageEnvelope("See [Message from codeg://session/1]")
    ).toBeNull()
    expect(
      parseSessionMessageEnvelope("[Message from codeg://session/0]\nhi")
    ).toBeNull()
  })

  it("strips a trailing reply hint even with trailing whitespace or empty body", () => {
    expect(
      parseSessionMessageEnvelope(
        "[Message from codeg://session/7]\n\n(Reply to session #7 via send_session_message if a response is needed.)  \n"
      )
    ).toEqual({
      sessionId: 7,
      rawSessionId: "7",
      agentType: null,
      title: null,
      body: "",
    })
  })
})

describe("linkifyBareCodegSessionUris", () => {
  it("converts bare and angle-bracketed session URIs in prose", () => {
    expect(
      linkifyBareCodegSessionUris(
        "Check codeg://session/271 and <codeg://session/42>."
      )
    ).toBe("Check [#271](codeg://session/271) and [#42](codeg://session/42).")
  })

  it("leaves existing markdown links, inline code, fenced blocks, and adjacent identifiers intact", () => {
    const input = [
      "Existing [Session 271](codeg://session/271) and [codeg://session/271](codeg://session/271).",
      "Inline `codeg://session/12` stays raw.",
      "```",
      "codeg://session/34",
      "```",
      "And prefixcodeg://session/56 or codeg://session/78/sub stays raw.",
    ].join("\n")

    expect(linkifyBareCodegSessionUris(input)).toBe(input)
  })
})

describe("extractSessionMessageDisplayText", () => {
  it("returns the body for envelopes and original text otherwise", () => {
    expect(
      extractSessionMessageDisplayText(
        "[Message from codeg://session/9 (codex)]\nClean body\n\n(Reply to session #9 via send_session_message if a response is needed.)"
      )
    ).toBe("Clean body")
    expect(extractSessionMessageDisplayText("plain prompt")).toBe(
      "plain prompt"
    )
    expect(
      extractSessionMessageDisplayText(
        "[Message from codeg://session/9]\n\n(Reply to session #9 via send_session_message if a response is needed.)"
      )
    ).toBe(
      "[Message from codeg://session/9]\n\n(Reply to session #9 via send_session_message if a response is needed.)"
    )
  })
})
