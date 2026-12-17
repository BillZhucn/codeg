import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { StreamdownContext, type StreamdownContextType } from "streamdown"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  saveTextFile: vi.fn(async () => "saved" as const),
  downloadImage: vi.fn(async () => true),
  copyTableAsImage: vi.fn(),
  downloadTableAsPng: vi.fn(async () => true),
  appMessages: null as Record<string, unknown> | null,
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}))

vi.mock("@/lib/save-file", () => ({
  saveTextFile: mocks.saveTextFile,
}))

vi.mock("@/lib/image-download", () => ({
  downloadImage: mocks.downloadImage,
}))

vi.mock("@/lib/table-image", () => ({
  copyTableAsImage: mocks.copyTableAsImage,
  downloadTableAsPng: mocks.downloadTableAsPng,
}))

vi.mock("@/components/i18n-provider", () => ({
  useOptionalAppMessages: () => mocks.appMessages,
}))

import { MarkdownTable } from "./markdown-table"

const DEFAULT_CONTEXT: StreamdownContextType = {
  codeBlockMaxHeight: 400,
  controls: true,
  isAnimating: false,
  lineNumbers: true,
  mode: "static",
  shikiTheme: ["github-light", "github-dark"],
  tableMaxHeight: 0,
}

function renderSampleTable(
  contextOverrides: Partial<StreamdownContextType> = {}
) {
  return render(
    <StreamdownContext.Provider
      value={{ ...DEFAULT_CONTEXT, ...contextOverrides }}
    >
      <MarkdownTable>
        <thead>
          <tr>
            <th>Engine</th>
            <th>Gain</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Three.js</td>
            <td>High</td>
          </tr>
        </tbody>
      </MarkdownTable>
    </StreamdownContext.Provider>
  )
}

describe("MarkdownTable", () => {
  beforeEach(() => {
    mocks.toastSuccess.mockClear()
    mocks.toastError.mockClear()
    mocks.toastInfo.mockClear()
    mocks.saveTextFile.mockClear()
    mocks.downloadImage.mockClear()
    mocks.copyTableAsImage.mockReset()
    mocks.downloadTableAsPng.mockClear()
    mocks.appMessages = null
    document.body.style.overflow = ""
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.style.overflow = ""
  })

  it("copies Markdown, CSV, and TSV via execCommand fallback in non-secure HTTP", async () => {
    vi.stubGlobal("navigator", {})
    vi.stubGlobal("ClipboardItem", undefined)
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    })

    renderSampleTable()

    fireEvent.click(screen.getByTitle("Copy table"))
    expect(screen.getByRole("menu")).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Markdown" }))
    })
    expect(execCommand).toHaveBeenCalledWith("copy")
    expect(screen.queryByRole("menu")).toBeNull()
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Copied")

    fireEvent.click(screen.getByTitle("Copy table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "CSV" }))
    })
    expect(execCommand).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByTitle("Copy table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "TSV" }))
    })
    expect(execCommand).toHaveBeenCalledTimes(3)
  })

  it("writes rich ClipboardItem in secure contexts and falls back when write rejects", async () => {
    const writes: unknown[] = []
    vi.stubGlobal(
      "ClipboardItem",
      class FakeClipboardItem {
        constructor(public items: Record<string, Blob>) {}
      }
    )
    const write = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("NotAllowedError"))
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { write, writeText } })

    renderSampleTable()

    fireEvent.click(screen.getByTitle("Copy table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Markdown" }))
    })
    expect(write).toHaveBeenCalledTimes(1)
    writes.push(write.mock.calls[0][0])
    expect(writes).toHaveLength(1)

    fireEvent.click(screen.getByTitle("Copy table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "TSV" }))
    })
    expect(write).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenCalledWith("Engine\tGain\nThree.js\tHigh")
  })

  it("copies table image directly in secure contexts", async () => {
    mocks.copyTableAsImage.mockResolvedValue({ mode: "copied" })

    renderSampleTable()

    await act(async () => {
      fireEvent.click(screen.getByTitle("Copy table as image"))
    })

    expect(mocks.copyTableAsImage).toHaveBeenCalledTimes(1)
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Table image copied")
  })

  it("opens preview dialog when copyTableAsImage falls back to preview mode", async () => {
    mocks.copyTableAsImage.mockResolvedValue({
      mode: "preview",
      base64: "cG5n",
      dataUrl: "data:image/png;base64,cG5n",
    })

    renderSampleTable()

    await act(async () => {
      fireEvent.click(screen.getByTitle("Copy table as image"))
    })

    expect(mocks.toastInfo).toHaveBeenCalledWith(
      "Long-press or download the image below to save it"
    )
    const previewImg = await screen.findByAltText("Table snapshot")
    expect(previewImg).toHaveAttribute("src", "data:image/png;base64,cG5n")

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Download table as PNG" })
      )
    })
    expect(mocks.downloadImage).toHaveBeenCalledWith({
      data: "cG5n",
      mime_type: "image/png",
      suggestedName: "table.png",
    })
  })

  it("downloads CSV (with UTF-8 BOM), Markdown, and PNG", async () => {
    renderSampleTable({
      controls: { table: { download: { filename: "engines" } } },
    })

    fireEvent.click(screen.getByTitle("Download table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "CSV" }))
    })
    expect(mocks.saveTextFile).toHaveBeenCalledWith({
      content: "\uFEFFEngine,Gain\nThree.js,High",
      suggestedName: "engines.csv",
      mimeType: "text/csv;charset=utf-8",
      filterName: "CSV",
      ext: "csv",
    })

    fireEvent.click(screen.getByTitle("Download table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Markdown" }))
    })
    expect(mocks.saveTextFile).toHaveBeenLastCalledWith({
      content: "| Engine | Gain |\n| --- | --- |\n| Three.js | High |",
      suggestedName: "engines.md",
      mimeType: "text/markdown;charset=utf-8",
      filterName: "Markdown",
      ext: "md",
    })

    fireEvent.click(screen.getByTitle("Download table"))
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "PNG" }))
    })
    expect(mocks.downloadTableAsPng).toHaveBeenCalledWith(
      expect.any(HTMLTableElement),
      "engines"
    )
  })

  it("dismisses dropdown menus on outside pointerdown", () => {
    renderSampleTable()

    fireEvent.click(screen.getByTitle("Copy table"))
    expect(screen.getByRole("menu")).toBeInTheDocument()

    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("supports copy/download/image inside fullscreen and handles Escape layering", async () => {
    mocks.copyTableAsImage.mockResolvedValue({ mode: "copied" })
    document.body.style.overflow = "auto"

    renderSampleTable()

    fireEvent.click(screen.getByTitle("View fullscreen"))
    const fullscreen = document.querySelector(
      '[data-streamdown="table-fullscreen"]'
    )
    expect(fullscreen).toBeInstanceOf(HTMLElement)
    expect(document.body.style.overflow).toBe("hidden")

    const fullscreenCopyButtons = screen.getAllByTitle("Copy table")
    expect(fullscreenCopyButtons).toHaveLength(2)
    fireEvent.click(fullscreenCopyButtons[1])
    expect(screen.getByRole("menu")).toBeInTheDocument()

    // Escape closes the open dropdown inside fullscreen without closing fullscreen.
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(
      document.querySelector('[data-streamdown="table-fullscreen"]')
    ).not.toBeNull()

    // Copy image inside fullscreen targets the fullscreen table element.
    const fullscreenImgButtons = screen.getAllByTitle("Copy table as image")
    await act(async () => {
      fireEvent.click(fullscreenImgButtons[1])
    })
    expect(mocks.copyTableAsImage).toHaveBeenCalledWith(
      fullscreen!.querySelector("table")
    )

    // Second Escape closes fullscreen and restores previous body overflow.
    fireEvent.keyDown(document, { key: "Escape" })
    await waitFor(() => {
      expect(
        document.querySelector('[data-streamdown="table-fullscreen"]')
      ).toBeNull()
    })
    expect(document.body.style.overflow).toBe("auto")
  })

  it("uses localized Folder.chat.table labels when AppI18nProvider messages exist", () => {
    mocks.appMessages = {
      Folder: {
        chat: {
          table: {
            copyTable: "复制表格",
            copyTableAsImage: "复制为图片",
            downloadTable: "下载表格",
            viewFullscreen: "全屏查看",
          },
        },
      },
    }

    renderSampleTable()
    expect(screen.getByTitle("复制表格")).toBeInTheDocument()
    expect(screen.getByTitle("复制为图片")).toBeInTheDocument()
    expect(screen.getByTitle("下载表格")).toBeInTheDocument()
    expect(screen.getByTitle("全屏查看")).toBeInTheDocument()
  })
})
