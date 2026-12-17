import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => false),
}))

vi.mock("@/lib/platform", () => ({
  isDesktop: mocks.isDesktop,
}))

import { downloadImage } from "./image-download"
import { saveTextFile } from "./save-file"

describe("web download URL revocation timing", () => {
  let revokeObjectURL: ReturnType<typeof vi.fn>
  let createObjectURL: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    mocks.isDesktop.mockReturnValue(false)
    createObjectURL = vi.fn(() => "blob:table-test")
    revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    })
    Object.defineProperty(HTMLAnchorElement.prototype, "click", {
      configurable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("defers URL.revokeObjectURL in saveTextFile so mobile browsers finish reading the blob", async () => {
    const result = await saveTextFile({
      content: "a,b\n1,2",
      suggestedName: "table.csv",
      mimeType: "text/csv;charset=utf-8",
      filterName: "CSV",
      ext: "csv",
    })

    expect(result).toBe("saved")
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()

    vi.advanceTimersByTime(60_000)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:table-test")
  })

  it("defers URL.revokeObjectURL in downloadImage", async () => {
    const result = await downloadImage({
      data: "cG5n",
      mime_type: "image/png",
      suggestedName: "table.png",
    })

    expect(result).toBe(true)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()

    vi.advanceTimersByTime(60_000)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:table-test")
  })
})
