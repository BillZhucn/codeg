import { describe, expect, it } from "vitest"

import {
  extractPortableHandoffDisplayText,
  parsePortableHandoffEnvelope,
  replacePortableHandoffContinuation,
} from "./portable-handoff-envelope"

describe("portable-handoff-envelope", () => {
  const SAMPLE_ENVELOPE = [
    "[Handoff from codeg://session/42 (claude_code · Refactor git index)]",
    '<codeg-portable-handoff source_session="42" source_agent="claude_code">',
    "## Original Request",
    "Isolate selective git commits.",
    "",
    "## Modified & Touched Files",
    "- `src-tauri/crates/codeg-core/src/git_repo.rs`",
    "</codeg-portable-handoff>",
    "",
    "Finish wiring the commit dialog and add unit tests.",
  ].join("\n")

  it("parses header metadata, context markdown, and continuation prompt", () => {
    expect(parsePortableHandoffEnvelope(SAMPLE_ENVELOPE)).toEqual({
      sessionId: 42,
      rawSessionId: "42",
      agentType: "claude_code",
      title: "Refactor git index",
      contextMarkdown: [
        "## Original Request",
        "Isolate selective git commits.",
        "",
        "## Modified & Touched Files",
        "- `src-tauri/crates/codeg-core/src/git_repo.rs`",
      ].join("\n"),
      continuationPrompt: "Finish wiring the commit dialog and add unit tests.",
    })
  })

  it("accepts custom agent slugs and header without title", () => {
    const raw = [
      "[Handoff from codeg://session/7 (custom:my-agent)]",
      '<codeg-portable-handoff source_session="7" source_agent="custom:my-agent">',
      "Context body",
      "</codeg-portable-handoff>",
      "",
      "Continue please",
    ].join("\n")
    const parsed = parsePortableHandoffEnvelope(raw)
    expect(parsed?.sessionId).toBe(7)
    expect(parsed?.agentType).toBe("custom:my-agent")
    expect(parsed?.title).toBeNull()
    expect(parsed?.contextMarkdown).toBe("Context body")
    expect(parsed?.continuationPrompt).toBe("Continue please")
  })

  it("returns null for ordinary user messages or cross-session messages", () => {
    expect(parsePortableHandoffEnvelope("Hello world")).toBeNull()
    expect(
      parsePortableHandoffEnvelope("[Message from codeg://session/42]\nPing")
    ).toBeNull()
    expect(
      parsePortableHandoffEnvelope(
        "Please check [Handoff from codeg://session/42]"
      )
    ).toBeNull()
  })

  it("extracts human-facing display text without XML wrapper", () => {
    expect(extractPortableHandoffDisplayText(SAMPLE_ENVELOPE)).toBe(
      "Finish wiring the commit dialog and add unit tests."
    )
    expect(extractPortableHandoffDisplayText("Plain prompt")).toBe(
      "Plain prompt"
    )
  })

  it("replaces only the continuation instruction while preserving compacted context", () => {
    const updated = replacePortableHandoffContinuation(
      SAMPLE_ENVELOPE,
      "Focus on Windows fileMode preservation instead."
    )
    const parsed = parsePortableHandoffEnvelope(updated)
    expect(parsed?.sessionId).toBe(42)
    expect(parsed?.contextMarkdown).toContain("Isolate selective git commits.")
    expect(parsed?.continuationPrompt).toBe(
      "Focus on Windows fileMode preservation instead."
    )
  })
})
