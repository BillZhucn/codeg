import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  resolveComputerAccess,
  watchComputerAccessRequests,
} from "./access-requests"

const h = vi.hoisted(() => ({
  call: vi.fn(),
  off: vi.fn(),
  reconnect: vi.fn(),
  change: vi.fn(),
  served: vi.fn(async () => true),
}))
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call: h.call }) }))
vi.mock("@/lib/platform", () => ({
  subscribe: async (event: string, handler: () => void) => {
    expect(event).toBe("computer-access-changed")
    h.change.mockImplementation(handler)
    return h.off
  },
  onTransportReconnect: (handler: () => void) => {
    h.reconnect.mockImplementation(handler)
    return () => {}
  },
}))
vi.mock("./computer-api", () => ({
  askComputerServed: h.served,
  subscribeComputerServed: () => () => {},
}))

describe("pending computer access requests", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.call.mockReset()
    h.served.mockResolvedValue(true)
  })
  it("discards a late snapshot and recovers missed resolutions after reconnect", async () => {
    let resolveOld!: (value: unknown[]) => void
    const old = new Promise<unknown[]>((resolve) => {
      resolveOld = resolve
    })
    const current = { id: "two", connectionId: "c1" }
    h.call
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce([current])
      .mockResolvedValueOnce([])
    const update = vi.fn()
    const dispose = watchComputerAccessRequests(update)
    await vi.waitFor(() =>
      expect(h.call).toHaveBeenCalledWith("computer_access_requests", {})
    )
    await h.change()
    resolveOld([{ id: "one", connectionId: "c1" }])
    await old
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenLastCalledWith(new Map([["c1", current]]))
    await h.reconnect()
    expect(update).toHaveBeenLastCalledWith(new Map())
    dispose()
    expect(h.off).toHaveBeenCalledOnce()
  })
  it("does not query an unserved desktop", async () => {
    h.served.mockResolvedValue(false)
    const update = vi.fn()
    const dispose = watchComputerAccessRequests(update)
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith(new Map()))
    expect(h.call).not.toHaveBeenCalled()
    dispose()
  })
  it("does not resend an uncertain write", async () => {
    const decision = {
      id: "a1",
      level: "control",
      audience: "global",
      expiresMinutes: 60,
    } as const
    h.call.mockRejectedValueOnce(new Error("timeout"))
    await expect(resolveComputerAccess(decision)).rejects.toThrow("timeout")
    expect(h.call).toHaveBeenCalledWith("computer_resolve_access", decision)
    expect(h.call).toHaveBeenCalledOnce()
  })
})
