import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import type { FingerprintHistoryEntry } from "@/lib/types"
import { ModelFingerprintDialog } from "./model-fingerprint-dialog"

const h = vi.hoisted(() => ({
  bankStatus: vi.fn(),
  listProviders: vi.fn(),
  listProviderModels: vi.fn(),
  acpListAgents: vi.fn(),
  generateChallenges: vi.fn(),
  probe: vi.fn(),
  detect: vi.fn(),
  listAgentModels: vi.fn(),
  agentProbe: vi.fn(),
  agentDetect: vi.fn(),
  cancel: vi.fn(),
  analyze: vi.fn(),
  historyList: vi.fn(),
  historySave: vi.fn(),
  historyDelete: vi.fn(),
}))

vi.mock("@/lib/api/model-providers", () => ({
  listModelProviders: h.listProviders,
}))

vi.mock("@/lib/api", () => ({
  modelFingerprintBankStatus: h.bankStatus,
  listProviderModels: h.listProviderModels,
  acpListAgents: h.acpListAgents,
  modelFingerprintGenerateChallenges: h.generateChallenges,
  modelFingerprintProbe: h.probe,
  modelFingerprintDetect: h.detect,
  modelFingerprintListAgentModels: h.listAgentModels,
  modelFingerprintAgentProbe: h.agentProbe,
  modelFingerprintAgentDetect: h.agentDetect,
  modelFingerprintCancel: h.cancel,
  modelFingerprintAnalyze: h.analyze,
  modelFingerprintHistoryList: h.historyList,
  modelFingerprintHistorySave: h.historySave,
  modelFingerprintHistoryDelete: h.historyDelete,
}))

vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
}))

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

const sampleDetectResponse = (
  model: string,
  predictionName = "Claude Sonnet 4.5"
) => ({
  runId: "r1",
  challenges: [{ id: "c1", expectedCount: 300, prompt: "p1" }],
  samples: [
    {
      state: "complete" as const,
      text: "1, 2, 3",
      rawText: "1, 2, 3",
      count: 300,
      expectedCount: 300,
      firstByteMs: 120,
      responseModel: model,
      responseId: "msg_1",
      error: null,
    },
  ],
  analysis: {
    decision: "scored" as const,
    prediction: model,
    predictionName,
    familyPrediction: "claude",
    familyPredictionName: "Claude",
    results: [
      {
        model,
        displayName: predictionName,
        family: "claude",
        familyName: "Claude",
        score: 1.5,
        probability: 0.91,
      },
    ],
    rankingScore: 1.5,
    probability: 0.91,
    probabilityStatus: "reference_calibrated" as const,
    probabilityScope: "reference-closed-set",
    calibration: null,
    usedOutputs: 3,
    diagnostics: [
      {
        index: 0,
        parsedNumbers: 300,
        minimumNumbers: 165,
        accepted: true,
        rawOutOfRangeCount: 0,
      },
    ],
    sequence: {
      autocorrelation: -0.31,
      smallStepShare: 0.04,
      modelLike: true,
    },
    method: "shared-detector-v2",
    modelVersion: { baseSha256: "abc" },
    evidence: {
      insufficient: false,
      label: "Calibrated ranking",
      reason:
        "Confidence is a closed-set probability within the reference bank.",
      threshold: null,
      method: "reference-calibrated-ranking",
    },
  },
  error: null,
})

describe("ModelFingerprintDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.bankStatus.mockResolvedValue({
      ready: true,
      builtAt: "2026-12-17T00:00:00Z",
      detectorSha256: "abc",
      modelCount: 42,
      models: [],
      sourceUrl: "https://lm.ikale.io/data/",
      checkedAt: "2026-12-20T00:00:00Z",
      error: null,
    })
    h.listProviders.mockResolvedValue([
      {
        id: 7,
        name: "My Provider",
        api_key: "",
        api_key_masked: "sk-••••",
        endpoints: [
          {
            protocol: "anthropic_messages",
            baseUrl: "https://api.deepseek.com/anthropic",
          },
        ],
        models: [{ id: "claude-sonnet-4-5" }],
        preset_id: null,
        bound_agents: [],
        created_at: "",
        updated_at: "",
      },
    ])
    h.listProviderModels.mockResolvedValue({
      url: "https://api.deepseek.com/v1/models",
      models: [
        { id: "claude-sonnet-4-5" },
        { id: "broken-model" },
        { id: "text-embedding-3-small" },
      ],
    })
    h.acpListAgents.mockResolvedValue([
      {
        agent_type: "codex",
        registry_id: "codex",
        registry_version: null,
        name: "Codex",
        description: "",
        available: true,
        enabled: true,
        sort_order: 0,
        installed_version: "1.0.0",
        env: {},
        config_json: null,
        opencode_auth_json: null,
        codex_auth_json: null,
        codex_config_toml: null,
        model_provider_id: null,
        model_provider_protocol: null,
        model_provider_model: null,
      },
    ])
    h.probe.mockImplementation(async ({ model }: { model: string }) => {
      if (model === "broken-model") {
        return {
          reachable: false,
          latencyMs: 90,
          httpStatus: 404,
          responseModel: null,
          error: "HTTP 404: model not found",
        }
      }
      return {
        reachable: true,
        latencyMs: 140,
        httpStatus: 200,
        responseModel: model,
        error: null,
      }
    })
    h.detect.mockResolvedValue(sampleDetectResponse("claude-sonnet-4-5"))
    h.listAgentModels.mockResolvedValue({
      agentType: "codex",
      modelOptionId: "model",
      currentModel: "gpt-5",
      recommendedModel: "gpt-5",
      models: [
        { id: "gpt-5", name: "GPT-5", description: null, group: null },
        {
          id: "unavailable-model",
          name: "Unavailable",
          description: null,
          group: null,
        },
      ],
    })
    h.agentProbe.mockImplementation(async ({ model }: { model?: string }) => {
      if (model === "unavailable-model") {
        return {
          reachable: false,
          latencyMs: 300,
          httpStatus: null,
          responseModel: null,
          error: "Agent did not switch to model 'unavailable-model'",
        }
      }
      return {
        reachable: true,
        latencyMs: 420,
        httpStatus: null,
        responseModel: model ?? "gpt-5",
        error: null,
      }
    })
    h.agentDetect.mockResolvedValue(sampleDetectResponse("gpt-5", "GPT-5"))
    h.generateChallenges.mockResolvedValue([
      { id: "c1", expectedCount: 300, prompt: "Choose 300 integers" },
    ])
    h.historyList.mockResolvedValue([])
    h.historySave.mockImplementation(async (entry: FingerprintHistoryEntry) => [
      entry,
    ])
    h.historyDelete.mockResolvedValue([])
  })

  it("runs API detection with saved providerId without sending apiKey and renders result", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /Run quick test/i }))

    await waitFor(() =>
      expect(h.detect).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 7,
          apiKey: null,
          api: "messages",
          model: "claude-sonnet-4-5",
        })
      )
    )

    expect(
      await screen.findByTestId("fingerprint-result-panel")
    ).toBeInTheDocument()
    expect(screen.getAllByText("Claude Sonnet 4.5").length).toBeGreaterThan(0)
    expect(screen.getAllByText("91.0%").length).toBeGreaterThan(0)
  })

  it("runs API two-stage batch test: filters non-chat, probes all, fingerprints only reachable, and saves history", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())

    await user.click(
      screen.getByRole("button", { name: /Test supported models/i })
    )
    await user.click(
      screen.getByRole("button", { name: /Probe & fingerprint/i })
    )

    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))

    // Non-chat `text-embedding-3-small` was filtered out before probing.
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.probe).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-5", providerId: 7 })
    )
    expect(h.probe).toHaveBeenCalledWith(
      expect.objectContaining({ model: "broken-model", providerId: 7 })
    )
    // Only the reachable model proceeded to Stage 2 fingerprinting.
    expect(h.detect).toHaveBeenCalledTimes(1)
    expect(h.detect).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-5" })
    )
    expect(h.historySave).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: "api_provider",
        mode: "batch",
        ephemeralSessionsCleaned: false,
        summary: expect.objectContaining({
          totalModels: 2,
          probedOk: 1,
          probedFailed: 1,
          fingerprintedOk: 1,
        }),
      })
    )
  })

  it.each(["API", "agent"])(
    "retries only selected %s probes without starting fingerprinting",
    async (source) => {
      const user = userEvent.setup()
      const agent = source === "agent"
      const probe = agent ? h.agentProbe : h.probe
      probe.mockRejectedValue(new Error("Offline"))
      render(
        <NextIntlClientProvider locale="en" messages={en}>
          <ModelFingerprintDialog
            open
            onOpenChange={() => {}}
            initialProviderId={7}
          />
        </NextIntlClientProvider>
      )
      await screen.findByText(/42/)
      await user.click(
        screen.getByRole("button", {
          name: agent ? /Local Agent/i : /Test supported models/i,
        })
      )
      await user.click(
        screen.getByRole("button", { name: /Probe availability only/i })
      )
      await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))
      expect(probe).toHaveBeenCalledTimes(2)

      // Recover only the selected model. Sampling still needs an explicit click.
      await user.click(
        screen.getByRole("checkbox", {
          name: agent ? "unavailable-model" : "broken-model",
        })
      )
      probe.mockResolvedValue({ reachable: true, latencyMs: 1 })
      await user.click(
        screen.getByRole("button", { name: /Retry selected failures/i })
      )
      await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(2))
      expect(h.historySave.mock.calls[1][0].items).toHaveLength(1)
      expect(probe).toHaveBeenCalledTimes(3)
      expect(probe).toHaveBeenLastCalledWith(
        expect.objectContaining({
          model: agent ? "gpt-5" : "claude-sonnet-4-5",
        })
      )
      expect(h.agentDetect).not.toHaveBeenCalled()
      expect(h.detect).not.toHaveBeenCalled()
      expect(
        screen.getByRole("button", { name: /Fingerprint selected \(1\)/i })
      ).toBeInTheDocument()
    }
  )

  it.each(["api", "agent"] as const)(
    "settles unstarted %s rows as skipped when cancelled during sampling",
    async (scope) => {
      const user = userEvent.setup()
      const probe = scope === "api" ? h.probe : h.agentProbe
      const detect = scope === "api" ? h.detect : h.agentDetect
      probe.mockResolvedValue({
        reachable: true,
        latencyMs: 1,
        httpStatus: null,
      })
      // Hold the first request open until Cancel reaches its run ID.
      detect.mockImplementationOnce(
        ({ runId }: { runId: string }) =>
          new Promise((resolve) => {
            h.cancel.mockImplementationOnce(async () => {
              resolve({
                runId,
                samples: [],
                challenges: [],
                analysis: null,
                error: "Cancelled.",
              })
            })
          })
      )
      render(
        <NextIntlClientProvider locale="en" messages={en}>
          <ModelFingerprintDialog
            open
            onOpenChange={() => {}}
            initialProviderId={7}
          />
        </NextIntlClientProvider>
      )
      await screen.findByText(/42/)
      await user.click(
        screen.getByRole("button", {
          name: scope === "api" ? /Test supported models/i : /Local Agent/i,
        })
      )
      await user.click(
        screen.getByRole("button", { name: /Probe & fingerprint/i })
      )
      await screen.findByText("Queued")
      await user.click(screen.getByRole("button", { name: /^Cancel$/i }))
      await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))
      expect(detect).toHaveBeenCalledTimes(1)
      expect(h.cancel).toHaveBeenCalledWith(detect.mock.calls[0][0].runId)
      expect(screen.queryByText("Queued")).not.toBeInTheDocument()
      expect(screen.getByText("Skipped")).toBeInTheDocument()
      const entry: FingerprintHistoryEntry = h.historySave.mock.calls[0][0]
      expect(entry.items[1].fingerprintStatus).toBe("skipped")
    }
  )

  it("retries a failed fingerprint without sampling a newly recovered probe", async () => {
    const user = userEvent.setup()
    h.detect.mockRejectedValueOnce(new Error("Timed out"))
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )
    await screen.findByText(/42/)
    await user.click(
      screen.getByRole("button", { name: /Test supported models/i })
    )
    await user.click(
      screen.getByRole("button", { name: /Probe & fingerprint/i })
    )
    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))
    h.probe.mockResolvedValueOnce({ reachable: true, latencyMs: 1 })
    await user.click(
      screen.getByRole("button", { name: /Retry selected failures/i })
    )
    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(2))
    expect(h.probe).toHaveBeenCalledTimes(3)
    expect(h.detect).toHaveBeenCalledTimes(2)
    expect(h.detect).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-5" })
    )
  })

  it("keeps the agent batch cap when retrying failed fingerprints", async () => {
    const user = userEvent.setup()
    h.listAgentModels.mockResolvedValueOnce({
      agentType: "codex",
      modelOptionId: "model",
      models: Array.from({ length: 13 }, (_, i) => ({ id: `test-${i}` })),
    })
    h.agentDetect.mockRejectedValue(new Error("Timed out"))
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog open onOpenChange={() => {}} />
      </NextIntlClientProvider>
    )
    await screen.findByText(/42/)
    await user.click(screen.getByRole("button", { name: /Local Agent/i }))
    await user.click(
      screen.getByRole("button", { name: /Probe & fingerprint/i })
    )
    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))
    expect(h.agentDetect).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole("button", { name: /Fingerprint selected \(13\)/i })
    )
    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(2))
    expect(h.agentDetect).toHaveBeenCalledTimes(13)
    await user.click(
      screen.getByRole("button", { name: /Retry selected failures/i })
    )
    expect(
      await screen.findByText(/Select up to 12 and retry/i)
    ).toBeInTheDocument()
    expect(h.agentDetect).toHaveBeenCalledTimes(13)
  })

  it("reports history errors without claiming an empty list or losing a live result", async () => {
    const user = userEvent.setup()
    h.historyList.mockRejectedValueOnce(new Error("Unreadable"))
    h.historySave.mockRejectedValueOnce(new Error("Disk full"))
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )
    await screen.findByText(/42/)
    await user.click(screen.getByRole("button", { name: /Run quick test/i }))
    expect(
      await screen.findByTestId("fingerprint-result-panel")
    ).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(
      en.ModelFingerprint.historySaveFailed,
      expect.anything()
    )
    await user.click(screen.getByRole("button", { name: /History/i }))
    expect(screen.getByRole("alert")).toHaveTextContent(
      en.ModelFingerprint.historyLoadFailed
    )
    expect(
      screen.queryByText(en.ModelFingerprint.historyEmpty)
    ).not.toBeInTheDocument()
  })

  it("records a one-shot agent run without asserting cleanup and retains details if deletion fails", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /Local Agent/i }))
    await user.click(
      screen.getByRole("button", { name: /Probe & fingerprint/i })
    )

    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(1))

    expect(h.listAgentModels).toHaveBeenCalledWith("codex")
    expect(h.agentProbe).toHaveBeenCalledTimes(2)
    expect(h.agentDetect).toHaveBeenCalledTimes(1)
    expect(h.agentDetect).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: "codex",
        modelOptionId: "model",
        model: "gpt-5",
      })
    )
    expect(
      screen.getByText(en.ModelFingerprint.agentIsolationNotice)
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId("ephemeral-cleaned-badge")
    ).not.toBeInTheDocument()
    expect(h.historySave).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: "local_agent",
        mode: "batch",
        ephemeralSessionsCleaned: false,
      })
    )

    // Switch to History tab and inspect + delete the saved run.
    await user.click(screen.getByRole("button", { name: /History \(1\)/i }))
    expect(screen.getByTestId("fingerprint-history-panel")).toBeInTheDocument()
    await user.click(screen.getByText("Codex"))
    expect(screen.getByTestId("fingerprint-history-detail")).toBeInTheDocument()
    expect(
      screen.getByText(en.ModelFingerprint.agentIsolationNotice)
    ).toBeInTheDocument()
    h.historyDelete.mockRejectedValueOnce(new Error("File locked"))
    await user.click(screen.getByRole("button", { name: /Delete record/i }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        en.ModelFingerprint.historyDeleteFailed,
        expect.anything()
      )
    )
    expect(screen.getByTestId("fingerprint-history-detail")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Delete record/i }))
    await waitFor(() => expect(h.historyDelete).toHaveBeenCalledTimes(2))
    expect(
      screen.queryByTestId("fingerprint-history-detail")
    ).not.toBeInTheDocument()
  })

  it("resets model when switching to a different provider and preserves edits for the same provider", async () => {
    h.listProviders.mockResolvedValue([
      {
        id: 7,
        name: "Provider A",
        api_key: "",
        api_key_masked: "sk-••••",
        endpoints: [
          {
            protocol: "anthropic_messages",
            baseUrl: "https://provider-a.example/anthropic",
          },
        ],
        models: [{ id: "claude-sonnet-4-5" }],
        preset_id: null,
        bound_agents: [],
        created_at: "",
        updated_at: "",
      },
      {
        id: 8,
        name: "Provider B",
        api_key: "",
        api_key_masked: "sk-••••",
        endpoints: [
          {
            protocol: "openai_chat",
            baseUrl: "https://provider-b.example/v1",
          },
        ],
        models: [{ id: "gpt-5" }],
        preset_id: null,
        bound_agents: [],
        created_at: "",
        updated_at: "",
      },
    ])

    const user = userEvent.setup()
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )

    const modelInput = await screen.findByDisplayValue("claude-sonnet-4-5")
    await user.clear(modelInput)
    await user.type(modelInput, "custom-model-a")
    expect(modelInput).toHaveValue("custom-model-a")

    // Close and reopen the same provider: custom model edit is preserved.
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open={false}
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={7}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(screen.getByDisplayValue("custom-model-a")).toBeInTheDocument()
    )

    // Close and reopen a different provider: model and endpoint reset to B.
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open={false}
          onOpenChange={() => {}}
          initialProviderId={8}
        />
      </NextIntlClientProvider>
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={8}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(screen.getByDisplayValue("gpt-5")).toBeInTheDocument()
    )
    expect(
      screen.getByDisplayValue("https://provider-b.example/v1")
    ).toBeInTheDocument()
  })

  it("invalidates API batch probe results when base URL, API format, or custom API key changes", async () => {
    h.listProviders.mockResolvedValue([])
    h.listProviderModels.mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) => {
        if (baseUrl.includes("endpoint-b")) {
          return {
            url: `${baseUrl}/models`,
            models: [{ id: "model-b" }],
          }
        }
        return {
          url: `${baseUrl}/models`,
          models: [{ id: "model-a" }],
        }
      }
    )

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog open onOpenChange={() => {}} />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())

    const baseUrlInput = screen.getByPlaceholderText(
      "https://api.openai.com/v1"
    )
    const apiKeyInput = screen.getByPlaceholderText(/Enter API key/i)

    await user.type(baseUrlInput, "https://endpoint-a.example/v1")
    await user.type(apiKeyInput, "sk-key-a")

    await user.click(
      screen.getByRole("button", { name: /Test supported models/i })
    )
    await user.click(
      screen.getByRole("button", { name: /Probe availability only/i })
    )

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Fingerprint selected \(1\)/i })
      ).toBeInTheDocument()
    )
    expect(screen.getByText("model-a")).toBeInTheDocument()

    // Changing Base URL clears previous endpoint A probe results and hides Fingerprint selected.
    await user.clear(baseUrlInput)
    await user.type(baseUrlInput, "https://endpoint-b.example/v1")

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Fingerprint selected/i })
      ).not.toBeInTheDocument()
    )
    expect(screen.queryByText("model-a")).not.toBeInTheDocument()

    // Probing endpoint B fetches fresh models for endpoint B without mixing in model-a.
    await user.click(
      screen.getByRole("button", { name: /Probe availability only/i })
    )
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Fingerprint selected \(1\)/i })
      ).toBeInTheDocument()
    )
    expect(screen.getByText("model-b")).toBeInTheDocument()
    expect(screen.queryByText("model-a")).not.toBeInTheDocument()

    // Changing the custom API key also invalidates previous probe results.
    await user.clear(apiKeyInput)
    await user.type(apiKeyInput, "sk-key-b")

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Fingerprint selected/i })
      ).not.toBeInTheDocument()
    )
    expect(screen.queryByText("model-b")).not.toBeInTheDocument()

    // Re-probing with the new key succeeds cleanly and persists only the new target's models.
    await user.click(
      screen.getByRole("button", { name: /Probe availability only/i })
    )
    await waitFor(() =>
      expect(h.probe).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseUrl: "https://endpoint-b.example/v1",
          apiKey: "sk-key-b",
          model: "model-b",
        })
      )
    )
    await waitFor(() => expect(h.historySave).toHaveBeenCalledTimes(3))
    const lastSaved =
      h.historySave.mock.calls[h.historySave.mock.calls.length - 1]?.[0]
    expect(
      lastSaved?.items.map((item: { model: string }) => item.model)
    ).toEqual(["model-b"])
  })

  it("invalidates API batch probe results when switching provider endpoint protocol", async () => {
    h.listProviders.mockResolvedValue([
      {
        id: 9,
        name: "Multi-Endpoint Provider",
        api_key: "",
        api_key_masked: "sk-••••",
        endpoints: [
          {
            protocol: "anthropic_messages",
            baseUrl: "https://multi.example/anthropic",
          },
          {
            protocol: "openai_chat",
            baseUrl: "https://multi.example/v1",
          },
        ],
        models: [{ id: "shared-model" }],
        preset_id: null,
        bound_agents: [],
        created_at: "",
        updated_at: "",
      },
    ])
    h.listProviderModels.mockResolvedValue({
      url: "https://multi.example/models",
      models: [{ id: "shared-model" }],
    })

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={9}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())
    await user.click(
      screen.getByRole("button", { name: /Test supported models/i })
    )
    await user.click(
      screen.getByRole("button", { name: /Probe availability only/i })
    )

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Fingerprint selected \(1\)/i })
      ).toBeInTheDocument()
    )

    // Switch endpoint pill to Chat Completions -> previous Messages probe results clear.
    await user.click(
      screen.getByRole("button", { name: /^Chat Completions$/i })
    )
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Fingerprint selected/i })
      ).not.toBeInTheDocument()
    )
  })

  it("normalizes model-specific Gemini endpoints for batch tests while preserving full URL for single tests", async () => {
    const fullGeminiUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
    h.listProviders.mockResolvedValue([
      {
        id: 10,
        name: "Gemini Full Endpoint",
        api_key: "",
        api_key_masked: "AIza••••",
        endpoints: [
          {
            protocol: "gemini",
            baseUrl: fullGeminiUrl,
          },
        ],
        models: [{ id: "gemini-2.5-pro" }],
        preset_id: null,
        bound_agents: [],
        created_at: "",
        updated_at: "",
      },
    ])
    h.listProviderModels.mockResolvedValue({
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      models: [{ id: "gemini-2.5-pro" }, { id: "gemini-2.5-flash" }],
    })
    h.detect.mockResolvedValue(
      sampleDetectResponse("gemini-2.5-flash", "Gemini 2.5 Flash")
    )

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ModelFingerprintDialog
          open
          onOpenChange={() => {}}
          initialProviderId={10}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument())

    // Single-model test preserves the exact full Gemini URL.
    await user.click(screen.getByRole("button", { name: /Run quick test/i }))
    await waitFor(() =>
      expect(h.detect).toHaveBeenCalledWith(
        expect.objectContaining({
          api: "gemini",
          baseUrl: fullGeminiUrl,
          model: "gemini-2.5-pro",
        })
      )
    )

    h.detect.mockClear()

    // Batch two-stage test normalizes the Gemini base URL for every model.
    await user.click(
      screen.getByRole("button", { name: /Test supported models/i })
    )
    await user.click(
      screen.getByRole("button", { name: /Probe & fingerprint/i })
    )

    await waitFor(() => expect(h.detect).toHaveBeenCalledTimes(2))

    expect(h.probe).toHaveBeenCalledWith(
      expect.objectContaining({
        api: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-pro",
      })
    )
    expect(h.probe).toHaveBeenCalledWith(
      expect.objectContaining({
        api: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-flash",
      })
    )
    expect(h.detect).toHaveBeenCalledWith(
      expect.objectContaining({
        api: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-flash",
      })
    )
  })
})
