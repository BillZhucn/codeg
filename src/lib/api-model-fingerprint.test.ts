import { beforeEach, describe, expect, it, vi } from "vitest"

const callMock = vi.fn()

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({
    call: callMock,
  }),
}))

import {
  modelFingerprintAnalyze,
  modelFingerprintBankStatus,
  modelFingerprintDetect,
} from "@/lib/api"

describe("modelFingerprintDetect", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("uses at least a 10-minute transport timeout and scales with params capped at 30 minutes", async () => {
    callMock.mockResolvedValueOnce({
      runId: "r1",
      challenges: [],
      samples: [],
      analysis: null,
      error: null,
    })

    await modelFingerprintDetect({
      model: "claude-sonnet-4-5",
      runId: "r1",
      count: 3,
      parallel: 3,
      timeoutSecs: 120,
    })

    expect(callMock).toHaveBeenCalledWith(
      "model_fingerprint_detect",
      expect.any(Object),
      { timeoutMs: 600_000 }
    )

    callMock.mockResolvedValueOnce({
      runId: "r2",
      challenges: [],
      samples: [],
      analysis: null,
      error: null,
    })

    await modelFingerprintDetect({
      model: "claude-sonnet-4-5",
      runId: "r2",
      count: 6,
      parallel: 1,
      timeoutSecs: 300,
    })

    expect(callMock).toHaveBeenLastCalledWith(
      "model_fingerprint_detect",
      expect.any(Object),
      { timeoutMs: 1_800_000 }
    )
  })

  it("cancels the backend run when the transport times out or drops", async () => {
    callMock
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValueOnce(true)

    await expect(
      modelFingerprintDetect({
        model: "claude-sonnet-4-5",
        runId: "run-timeout",
      })
    ).rejects.toThrow("Request timed out")

    expect(callMock).toHaveBeenNthCalledWith(2, "model_fingerprint_cancel", {
      runId: "run-timeout",
    })

    callMock.mockClear()
    callMock
      .mockRejectedValueOnce({ code: "network_error", message: "HTTP 504" })
      .mockResolvedValueOnce(true)

    await expect(
      modelFingerprintDetect({
        model: "claude-sonnet-4-5",
        runId: "run-network",
      })
    ).rejects.toEqual({ code: "network_error", message: "HTTP 504" })

    expect(callMock).toHaveBeenNthCalledWith(2, "model_fingerprint_cancel", {
      runId: "run-network",
    })
  })

  it("does not send cancel on structured backend validation errors", async () => {
    const err = { code: "invalid_input", message: "Missing model" }
    callMock.mockRejectedValueOnce(err)

    await expect(
      modelFingerprintDetect({
        model: "",
        runId: "run-invalid",
      })
    ).rejects.toEqual(err)

    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it("uses a 5-minute transport timeout for bank status and manual analysis", async () => {
    callMock.mockResolvedValueOnce({ ready: true })
    await modelFingerprintBankStatus(true)
    expect(callMock).toHaveBeenCalledWith(
      "model_fingerprint_bank_status",
      { refresh: true },
      { timeoutMs: 300_000 }
    )

    callMock.mockResolvedValueOnce({ decision: "scored" })
    await modelFingerprintAnalyze([{ text: "1, 2", expectedCount: 2 }], false)
    expect(callMock).toHaveBeenLastCalledWith(
      "model_fingerprint_analyze",
      { outputs: [{ text: "1, 2", expectedCount: 2 }], strict: false },
      { timeoutMs: 300_000 }
    )
  })
})
