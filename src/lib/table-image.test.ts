import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  toBlob: vi.fn(),
  downloadImage: vi.fn(async () => true),
}))

vi.mock("html-to-image", () => ({
  toBlob: mocks.toBlob,
}))

vi.mock("@/lib/image-download", () => ({
  downloadImage: mocks.downloadImage,
}))

import {
  blobToBase64,
  computeSafePixelRatio,
  copyTableAsImage,
  downloadTableAsPng,
  renderTableToPngBlob,
  resolveTableSnapshotBackground,
} from "./table-image"

function createSampleTable(): HTMLTableElement {
  const table = document.createElement("table")
  table.innerHTML = `
    <thead><tr><th>Name</th><th>Value</th></tr></thead>
    <tbody><tr><td>Alpha</td><td>42</td></tr></tbody>
  `
  document.body.appendChild(table)
  return table
}

describe("computeSafePixelRatio", () => {
  it("uses 2x for normal dimensions and clamps below 0.5x when canvas limits require", () => {
    expect(computeSafePixelRatio(600, 400)).toBe(2)

    const hugeRatio = computeSafePixelRatio(4000, 20000)
    expect(hugeRatio).toBeLessThan(0.5)
    expect(4000 * hugeRatio * 20000 * hugeRatio).toBeLessThanOrEqual(12_000_001)
    expect(20000 * hugeRatio).toBeLessThanOrEqual(8192)

    const ultraWideRatio = computeSafePixelRatio(20000, 100)
    expect(ultraWideRatio).toBeLessThan(0.5)
    expect(20000 * ultraWideRatio).toBeLessThanOrEqual(8192)
  })
})

describe("resolveTableSnapshotBackground", () => {
  afterEach(() => {
    document.documentElement.classList.remove("dark")
    document.body.style.backgroundColor = ""
  })

  it("uses body background when opaque and falls back for transparent surfaces", () => {
    const table = createSampleTable()
    document.body.style.backgroundColor = "rgb(18, 18, 20)"
    expect(resolveTableSnapshotBackground(table)).toBe("rgb(18, 18, 20)")

    document.body.style.backgroundColor = "rgba(0, 0, 0, 0)"
    expect(resolveTableSnapshotBackground(table)).toBe("#ffffff")

    document.documentElement.classList.add("dark")
    expect(resolveTableSnapshotBackground(table)).toBe("#09090b")
    table.remove()
  })
})

describe("renderTableToPngBlob", () => {
  beforeEach(() => {
    mocks.toBlob.mockReset()
  })

  afterEach(() => {
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  it("renders unclipped width, resets sticky thead, and cleans up offscreen host", async () => {
    const table = createSampleTable()
    Object.defineProperty(table, "scrollWidth", {
      value: 780,
      configurable: true,
    })
    const thead = table.querySelector("thead")!
    thead.style.position = "sticky"

    const expectedBlob = new Blob(["png-bytes"], { type: "image/png" })
    let capturedWidth = ""
    let capturedTheadPosition = ""
    mocks.toBlob.mockImplementation(async (node: HTMLElement) => {
      const clonedTable = node.querySelector("table")!
      capturedWidth = clonedTable.style.width
      capturedTheadPosition = clonedTable.querySelector("thead")!.style.position
      return expectedBlob
    })

    const blob = await renderTableToPngBlob(table)
    expect(blob).toBe(expectedBlob)
    expect(capturedWidth).toBe("780px")
    expect(capturedTheadPosition).toBe("static")
    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })

  it("retries with skipFonts: true when the first pass throws or returns null", async () => {
    const table = createSampleTable()
    const expectedBlob = new Blob(["fallback-png"], { type: "image/png" })
    mocks.toBlob
      .mockRejectedValueOnce(new Error("CORS stylesheet"))
      .mockResolvedValueOnce(expectedBlob)

    const blob = await renderTableToPngBlob(table)
    expect(blob).toBe(expectedBlob)
    expect(mocks.toBlob).toHaveBeenCalledTimes(2)
    expect(mocks.toBlob.mock.calls[1][1]).toMatchObject({ skipFonts: true })
    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })
})

describe("copyTableAsImage & downloadTableAsPng", () => {
  beforeEach(() => {
    mocks.toBlob.mockReset()
    mocks.downloadImage.mockReset()
    mocks.downloadImage.mockResolvedValue(true)
  })

  afterEach(() => {
    document.body.innerHTML = ""
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("issues clipboard.write synchronously with Promise<Blob> in secure contexts", async () => {
    const table = createSampleTable()
    let resolveBlob!: (blob: Blob) => void
    mocks.toBlob.mockReturnValue(
      new Promise<Blob>((resolve) => {
        resolveBlob = resolve
      })
    )

    const writes: unknown[] = []
    vi.stubGlobal(
      "ClipboardItem",
      class FakeClipboardItem {
        constructor(public items: Record<string, Blob | Promise<Blob>>) {}
      }
    )
    const write = vi.fn(async (items: unknown[]) => {
      writes.push(...items)
    })
    vi.stubGlobal("navigator", { clipboard: { write } })

    const pending = copyTableAsImage(table)
    expect(write).toHaveBeenCalledTimes(1)

    resolveBlob(new Blob(["png"], { type: "image/png" }))
    await expect(pending).resolves.toEqual({ mode: "copied" })
    expect(writes).toHaveLength(1)
  })

  it("retries with a resolved Blob if ClipboardItem rejects Promise<Blob>", async () => {
    const table = createSampleTable()
    const pngBlob = new Blob(["png"], { type: "image/png" })
    mocks.toBlob.mockResolvedValue(pngBlob)

    vi.stubGlobal(
      "ClipboardItem",
      class StrictClipboardItem {
        constructor(items: Record<string, Blob | Promise<Blob>>) {
          if (!(items["image/png"] instanceof Blob)) {
            throw new TypeError("Promise<Blob> unsupported")
          }
        }
      }
    )
    const write = vi.fn(async () => {})
    vi.stubGlobal("navigator", { clipboard: { write } })

    await expect(copyTableAsImage(table)).resolves.toEqual({ mode: "copied" })
    expect(write).toHaveBeenCalledTimes(1)
  })

  it("falls back to preview mode without retrying write when clipboard.write denies permission", async () => {
    const table = createSampleTable()
    const pngBlob = new Blob(["abc"], { type: "image/png" })
    mocks.toBlob.mockResolvedValue(pngBlob)

    // Non-secure HTTP context: no navigator.clipboard
    vi.stubGlobal("navigator", {})
    vi.stubGlobal("ClipboardItem", undefined)

    const httpResult = await copyTableAsImage(table)
    expect(httpResult).toEqual({
      mode: "preview",
      base64: await blobToBase64(pngBlob),
      dataUrl: `data:image/png;base64,${await blobToBase64(pngBlob)}`,
    })

    // Secure context where browser denies clipboard.write (NotAllowedError)
    vi.stubGlobal(
      "ClipboardItem",
      class FakeClipboardItem {
        constructor(public items: Record<string, Blob | Promise<Blob>>) {}
      }
    )
    const write = vi
      .fn()
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"))
    vi.stubGlobal("navigator", {
      clipboard: { write },
    })

    const deniedResult = await copyTableAsImage(table)
    expect(deniedResult.mode).toBe("preview")
    expect(write).toHaveBeenCalledTimes(1)
  })

  it("rethrows render errors rather than masking them behind clipboard errors", async () => {
    const table = createSampleTable()
    mocks.toBlob.mockRejectedValue(new Error("Canvas failed"))

    vi.stubGlobal(
      "ClipboardItem",
      class FakeClipboardItem {
        constructor(public items: Record<string, Blob | Promise<Blob>>) {}
      }
    )
    vi.stubGlobal("navigator", {
      clipboard: {
        write: vi.fn().mockRejectedValue(new Error("Clipboard aborted")),
      },
    })

    await expect(copyTableAsImage(table)).rejects.toThrow("Canvas failed")
  })

  it("downloads table PNG through downloadImage", async () => {
    const table = createSampleTable()
    const pngBlob = new Blob(["png-data"], { type: "image/png" })
    mocks.toBlob.mockResolvedValue(pngBlob)

    await expect(downloadTableAsPng(table, "metrics")).resolves.toBe(true)
    expect(mocks.downloadImage).toHaveBeenCalledWith({
      data: await blobToBase64(pngBlob),
      mime_type: "image/png",
      suggestedName: "metrics.png",
    })
  })
})
