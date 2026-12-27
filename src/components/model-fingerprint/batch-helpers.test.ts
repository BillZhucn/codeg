import { describe, expect, it } from "vitest"

import {
  apiToModelsProtocol,
  batchStageTargets,
  buildHistoryEntry,
  computeHistorySummary,
  isLikelyNonChatModel,
  makeBatchRow,
  mergeCandidateModels,
  normalizeBatchBaseUrl,
  parseManualModelIds,
  runPool,
  sanitizeUrlDisplay,
  stripEndpointSuffixForModelsList,
} from "./batch-helpers"

describe("model-fingerprint batch-helpers", () => {
  it("maps fingerprint API format to models listing protocol", () => {
    expect(apiToModelsProtocol("responses")).toBe("openai")
    expect(apiToModelsProtocol("chat_completions")).toBe("openai")
    expect(apiToModelsProtocol("messages")).toBe("anthropic")
    expect(apiToModelsProtocol("gemini")).toBe("gemini")
  })

  it("strips full endpoint suffixes before fetching /models", () => {
    expect(
      stripEndpointSuffixForModelsList("https://api.openai.com/v1/responses")
    ).toBe("https://api.openai.com/v1")
    expect(
      stripEndpointSuffixForModelsList(
        "https://relay.example.com/v1/chat/completions"
      )
    ).toBe("https://relay.example.com/v1")
    expect(
      stripEndpointSuffixForModelsList("https://api.anthropic.com/v1/messages")
    ).toBe("https://api.anthropic.com/v1")
    expect(
      stripEndpointSuffixForModelsList(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
      )
    ).toBe("https://generativelanguage.googleapis.com/v1beta")
  })

  it("normalizes model-specific Gemini URLs for per-model batch requests only", () => {
    expect(
      normalizeBatchBaseUrl(
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent"
      )
    ).toBe("https://generativelanguage.googleapis.com/v1beta")
    expect(
      normalizeBatchBaseUrl(
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
      )
    ).toBe("https://generativelanguage.googleapis.com/v1beta")
    expect(
      normalizeBatchBaseUrl(
        "gemini",
        "https://proxy.example.com/models/gemini-2.5-pro:generateContent"
      )
    ).toBe("https://proxy.example.com/models")
    expect(
      normalizeBatchBaseUrl(
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta"
      )
    ).toBe("https://generativelanguage.googleapis.com/v1beta")
    expect(
      normalizeBatchBaseUrl("responses", "https://api.openai.com/v1/responses")
    ).toBe("https://api.openai.com/v1/responses")
  })

  it("sanitizes URLs by removing credentials, query parameters, and fragments", () => {
    expect(
      sanitizeUrlDisplay(
        "https://user:secret@relay.example.com/v1?api_key=sk-123#hash"
      )
    ).toBe("https://relay.example.com/v1")
    expect(sanitizeUrlDisplay("   ")).toBeNull()
    expect(sanitizeUrlDisplay("ftp://example.com")).toBeNull()
  })

  it("filters obvious non-chat models while keeping chat/reasoning models", () => {
    expect(isLikelyNonChatModel("text-embedding-3-large")).toBe(true)
    expect(isLikelyNonChatModel("whisper-1")).toBe(true)
    expect(isLikelyNonChatModel("tts-1-hd")).toBe(true)
    expect(isLikelyNonChatModel("dall-e-3")).toBe(true)
    expect(isLikelyNonChatModel("bge-reranker-v2")).toBe(true)

    expect(isLikelyNonChatModel("gpt-5")).toBe(false)
    expect(isLikelyNonChatModel("o3-mini")).toBe(false)
    expect(isLikelyNonChatModel("claude-sonnet-4-5")).toBe(false)
    expect(isLikelyNonChatModel("gemini-2.5-pro")).toBe(false)
    expect(isLikelyNonChatModel("deepseek-reasoner")).toBe(false)
  })

  it("merges listed and saved models without duplicates and parses manual lists", () => {
    const merged = mergeCandidateModels(
      [{ id: "gpt-5", displayName: "GPT-5" }, { id: "claude-sonnet-4-5" }],
      [
        { id: "claude-sonnet-4-5", name: "Claude" },
        { id: "o3", name: "o3" },
      ]
    )
    expect(merged.map((m) => m.id)).toEqual([
      "gpt-5",
      "claude-sonnet-4-5",
      "o3",
    ])
    expect(merged[0].label).toBe("GPT-5")
    expect(merged[2].label).toBeNull()

    expect(parseManualModelIds("gpt-5, claude-sonnet-4-5\n o3; gpt-5")).toEqual(
      ["gpt-5", "claude-sonnet-4-5", "o3"]
    )
  })

  it("retries only selected failures at their original stage", () => {
    const row = (id: string) => makeBatchRow({ id, label: null, group: null })
    const rows = [
      { ...row("probe"), probeState: "failed" as const },
      { ...row("sample"), fingerprintState: "failed" as const },
      { ...row("unscorable"), fingerprintState: "unscorable" as const },
      { ...row("format"), fingerprintState: "not_model" as const },
      { ...row("ok"), fingerprintState: "scored" as const },
      { ...row("skip"), probeState: "failed" as const, selected: false },
      {
        ...row("skip-fp"),
        fingerprintState: "failed" as const,
        selected: false,
      },
    ]
    const targets = batchStageTargets(rows, true)
    expect(targets.probeIds).toEqual(["probe"])
    expect(targets.fingerprintRetries).toEqual([
      "sample",
      "unscorable",
      "format",
    ])
  })

  it("stops spawning new work in runPool once cancelled", async () => {
    const signal = { cancelled: false }
    const visited: number[] = []
    await runPool([1, 2, 3, 4, 5], 1, signal, async (item) => {
      visited.push(item)
      if (item === 2) {
        signal.cancelled = true
      }
    })
    expect(visited).toEqual([1, 2])
  })

  it("computes history summaries and builds sanitized entries", () => {
    const entry = buildHistoryEntry({
      sourceKind: "api_custom",
      mode: "batch",
      targetLabel: "relay.example.com",
      api: "responses",
      baseUrl: "https://relay.example.com/v1?key=secret",
      items: [
        { model: "gpt-5", probeStatus: "ok", fingerprintStatus: "scored" },
        {
          model: "bad-model",
          probeStatus: "failed",
          fingerprintStatus: "skipped",
        },
        { model: "flaky", probeStatus: "ok", fingerprintStatus: "failed" },
      ],
    })
    expect(entry.baseUrlDisplay).toBe("https://relay.example.com/v1")
    expect(entry.summary).toEqual(computeHistorySummary(entry.items))
    expect(entry.summary).toEqual({
      totalModels: 3,
      probedOk: 2,
      probedFailed: 1,
      fingerprintedOk: 1,
      fingerprintedFailed: 1,
    })
  })
})
