import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { ModelFingerprintDialog } from "./model-fingerprint-dialog"

const h = vi.hoisted(() => ({
  bankStatus: vi.fn(),
  listProviders: vi.fn(),
  generateChallenges: vi.fn(),
  detect: vi.fn(),
  cancel: vi.fn(),
  analyze: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  modelFingerprintBankStatus: h.bankStatus,
  listModelProviders: h.listProviders,
  modelFingerprintGenerateChallenges: h.generateChallenges,
  modelFingerprintDetect: h.detect,
  modelFingerprintCancel: h.cancel,
  modelFingerprintAnalyze: h.analyze,
}))

vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
}))

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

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
    h.detect.mockResolvedValue({
      runId: "r1",
      challenges: [{ id: "c1", expectedCount: 300, prompt: "p1" }],
      samples: [
        {
          state: "complete",
          text: "1, 2, 3",
          rawText: "1, 2, 3",
          count: 300,
          expectedCount: 300,
          firstByteMs: 120,
          responseModel: "claude-sonnet-4-5",
          responseId: "msg_1",
          error: null,
        },
      ],
      analysis: {
        decision: "scored",
        prediction: "claude-sonnet-4-5",
        predictionName: "Claude Sonnet 4.5",
        familyPrediction: "claude",
        familyPredictionName: "Claude",
        results: [
          {
            model: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            family: "claude",
            familyName: "Claude",
            score: 1.5,
            probability: 0.91,
          },
        ],
        rankingScore: 1.5,
        probability: 0.91,
        probabilityStatus: "reference_calibrated",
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
    h.generateChallenges.mockResolvedValue([
      { id: "c1", expectedCount: 300, prompt: "Choose 300 integers" },
    ])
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
})
