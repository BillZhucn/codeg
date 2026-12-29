import { beforeEach, describe, expect, it, vi } from "vitest"
import { listConversationSummaries } from "./api"

const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
}))

describe("conversation summary transport", () => {
  beforeEach(() => call.mockReset())

  it("deduplicates ids and bounds each request even for large restores", async () => {
    await expect(listConversationSummaries([])).resolves.toEqual([])
    expect(call).not.toHaveBeenCalled()
    const ids = Array.from({ length: 501 }, (_, i) => i + 1)
    call.mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce([{ id: 501 }])
    await expect(listConversationSummaries([...ids, 1])).resolves.toEqual([
      { id: 1 },
      { id: 501 },
    ])
    expect(call.mock.calls).toEqual([
      ["list_conversation_summaries", { conversationIds: ids.slice(0, 500) }],
      ["list_conversation_summaries", { conversationIds: [501] }],
    ])
  })

  it.each([
    { code: "not_implemented", message: "API endpoint is not available" },
    {
      code: "network_error",
      message: "Remote returned HTTP 501 Not Implemented",
    },
    "Command list_conversation_summaries not found",
  ])("retains compatibility with missing endpoints (%j)", async (missing) => {
    call
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce({ code: "not_found", message: "Deleted" })
      .mockResolvedValueOnce({ summary: { id: 2 } })
    await expect(listConversationSummaries([1, 2])).resolves.toEqual([
      { id: 2 },
    ])
    expect(call).toHaveBeenLastCalledWith("get_folder_conversation", {
      conversationId: 2,
      tailTurns: 1,
    })
  })

  it("never opens transcripts for callers that opted out of fallback", async () => {
    const missing = { code: "not_implemented", message: "Missing command" }
    call.mockRejectedValueOnce(missing)
    await expect(
      listConversationSummaries([1], { fallbackToDetail: false })
    ).rejects.toBe(missing)
    expect(call).toHaveBeenCalledOnce()
  })

  it("does not fan out on an outage", async () => {
    const failure = { code: "network_error", message: "Timeout" }
    call.mockRejectedValueOnce(failure)
    await expect(listConversationSummaries([1, 2])).rejects.toBe(failure)
    expect(call).toHaveBeenCalledOnce()
  })

  it("stops a legacy restore if the server refuses access", async () => {
    const denied = { code: "permission_denied", message: "Forbidden" }
    call
      .mockRejectedValueOnce({ code: "not_implemented", message: "Older host" })
      .mockRejectedValueOnce(denied)
    await expect(listConversationSummaries([1, 2])).rejects.toBe(denied)
    expect(call).toHaveBeenCalledTimes(2)
  })
})
