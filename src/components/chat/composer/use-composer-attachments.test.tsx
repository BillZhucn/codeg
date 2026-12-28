import { Editor } from "@tiptap/core"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ClipboardFile } from "@/lib/clipboard-files"
import { openFileDialog } from "@/lib/platform"
import { buildFileUri } from "@/lib/reference-link"

import { DRAG_DROP_IMAGE_MAX_BYTES } from "./attachment-files"
import { buildComposerExtensions } from "./editor-config"
import { blocksToRestoredDraft } from "./from-prompt-blocks"
import type { RichComposerHandle } from "./rich-composer"
import { useComposerAttachments } from "./use-composer-attachments"

// A desktop window, local unless a test binds it to a remote workspace.
const env = vi.hoisted(() => ({ remoteId: null as number | null }))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => true,
  openFileDialog: vi.fn(),
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => env.remoteId,
}))

// What the OS clipboard holds as files, per test; `null` makes the read fail.
const clipboard = vi.hoisted(() => ({
  files: [] as ClipboardFile[] | null,
}))
vi.mock("@/lib/clipboard-files", () => ({
  readClipboardFiles: vi.fn(async () => {
    if (clipboard.files === null) throw new Error("no clipboard")
    return clipboard.files
  }),
}))

const api = vi.hoisted(() => ({
  readFileBase64: vi.fn(async () => "aW1hZ2U="),
  uploadAttachment: vi.fn(async (file: File, sessionId?: string | null) => ({
    path: `/uploads/${sessionId ?? "anon"}/${file.name}`,
    name: file.name,
    size: file.size,
    mimeType: file.type || null,
  })),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  readFileBase64: api.readFileBase64,
  uploadAttachment: api.uploadAttachment,
}))
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

let editor: Editor

beforeEach(() => {
  editor = new Editor({ extensions: buildComposerExtensions() })
  env.remoteId = null
  clipboard.files = []
  api.readFileBase64.mockClear()
  api.uploadAttachment.mockClear()
})

afterEach(() => {
  editor.destroy()
})

function renderAttachments(caps = { image: true, embedded_context: true }) {
  const editorRef = {
    current: {
      getEditor: () => editor,
      focusNowProgrammatic: vi.fn(),
      placeSelectionAtCoords: vi.fn(),
    } as unknown as RichComposerHandle,
  }
  return renderHook(() =>
    useComposerAttachments({
      editorRef,
      promptCapabilities: caps,
      attachmentTabId: "tab-1",
    })
  )
}

function pastedFile(name: string, size: number, type = ""): File {
  return new File([new Uint8Array(size)], name, { type })
}

function paste(files: File[]): ClipboardEvent {
  return {
    clipboardData: {
      files,
      items: [],
      types: ["Files"],
      getData: () => "",
    },
  } as unknown as ClipboardEvent
}

function fileBadgeUris(): string[] {
  const uris: string[] = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === "reference" && node.attrs.refType === "file") {
      uris.push(node.attrs.uri)
    }
  })
  return uris
}

describe("image placement", () => {
  it("keeps a screenshot above the editor across capability changes", async () => {
    const caps = { image: false, embedded_context: false }
    const { result, rerender } = renderAttachments(caps)
    act(() => {
      result.current.handlePasteFiles(
        paste([pastedFile("image.png", 3, "image/png")])
      )
    })
    await waitFor(() => expect(result.current.imageAttachments).toHaveLength(1))
    expect(fileBadgeUris()).toEqual([])
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA" },
    ])
    caps.embedded_context = true
    rerender()
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "resource", blob: "AAAA" },
    ])
    caps.image = true
    rerender()
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA" },
    ])
    expect(api.uploadAttachment).not.toHaveBeenCalled()
  })

  it("splits a mixed native picker selection and keeps the non-image inline", async () => {
    vi.mocked(openFileDialog).mockResolvedValueOnce([
      "/work/A.PNG",
      "/work/notes.md",
      "/work/b.webp",
    ])
    const { result } = renderAttachments({
      image: false,
      embedded_context: false,
    })
    await act(async () => {
      await result.current.handlePickFiles()
    })
    expect(fileBadgeUris()).toEqual([buildFileUri("/work/notes.md")])
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", uri: "file:///work/A.PNG", data: "aW1hZ2U=" },
      { type: "image", uri: "file:///work/b.webp", data: "aW1hZ2U=" },
    ])
  })

  it("previews server paths without marking them as uploaded images", async () => {
    env.remoteId = 7
    const { result } = renderAttachments()
    act(() => {
      result.current.handleServerFilesSelected(["/work/server.png"])
    })
    await waitFor(() => expect(result.current.hasUploadingImage).toBe(false))
    expect(result.current.imageAttachments[0].data).toBe("aW1hZ2U=")
    expect(result.current.imagePromptBlocks()).toEqual([
      {
        type: "resource_link",
        uri: "file:///work/server.png",
        name: "server.png",
        mime_type: "image/png",
      },
    ])
    expect(fileBadgeUris()).toEqual([])
    expect(api.uploadAttachment).not.toHaveBeenCalled()
  })

  it("does not reinsert an image removed during a path read", async () => {
    let finish!: (data: string) => void
    api.readFileBase64.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
    )
    const { result } = renderAttachments()
    act(() => {
      void result.current.appendPaths(["/work/slow.png"])
    })
    expect(result.current.hasUploadingImage).toBe(true)
    act(() =>
      result.current.removeAttachment(result.current.imageAttachments[0].id)
    )
    await act(async () => {
      finish("AAAA")
    })
    expect(result.current.hasUploadingImage).toBe(false)
    expect(result.current.imagePromptBlocks()).toEqual([])
  })
})

describe("a desktop paste of files copied in Finder / Explorer", () => {
  it("attaches each file by its real path, as a drop would", async () => {
    clipboard.files = [
      { path: "/work/bundle.zip", name: "bundle.zip", size: 117, isDir: false },
      { path: "/work/assets", name: "assets", size: null, isDir: true },
    ]
    const { result } = renderAttachments()
    let consumed = false
    act(() => {
      consumed = result.current.handlePasteFiles(
        paste([
          pastedFile("bundle.zip", 117, "application/zip"),
          pastedFile("assets", 0),
        ])
      )
    })
    expect(consumed).toBe(true)
    await waitFor(() =>
      expect(fileBadgeUris()).toEqual([
        buildFileUri("/work/bundle.zip"),
        buildFileUri("/work/assets"),
      ])
    )
    // Nothing was read for its bytes or copied anywhere.
    expect(api.uploadAttachment).not.toHaveBeenCalled()
    expect(result.current.embeddedPayloadsRef.current.size).toBe(0)
  })

  it("keeps a pasted image file's thumbnail, read from its path", async () => {
    clipboard.files = [
      { path: "/work/shot.png", name: "shot.png", size: 70, isDir: false },
    ]
    const { result } = renderAttachments()
    act(() => {
      result.current.handlePasteFiles(
        paste([pastedFile("shot.png", 70, "image/png")])
      )
    })
    await waitFor(() => expect(result.current.imageAttachments).toHaveLength(1))
    expect(result.current.imageAttachments[0]).toMatchObject({
      uri: buildFileUri("/work/shot.png"),
      data: "aW1hZ2U=",
    })
    expect(api.readFileBase64).toHaveBeenCalledWith(
      "/work/shot.png",
      DRAG_DROP_IMAGE_MAX_BYTES
    )
  })

  it("attaches an image whose thumbnail cannot be read by its path instead", async () => {
    clipboard.files = [
      { path: "/work/huge.png", name: "huge.png", size: 70, isDir: false },
    ]
    api.readFileBase64.mockRejectedValueOnce(new Error("over the inline cap"))
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    const { result } = renderAttachments()
    act(() => {
      result.current.handlePasteFiles(
        paste([pastedFile("huge.png", 70, "image/png")])
      )
    })
    await waitFor(() => expect(result.current.hasUploadingImage).toBe(false))
    expect(fileBadgeUris()).toEqual([])
    const blocks = result.current.imagePromptBlocks()
    expect(blocks).toMatchObject([
      { type: "resource_link", uri: buildFileUri("/work/huge.png") },
    ])
    const restored = blocksToRestoredDraft([
      { type: "text", text: "[huge.png](file:///work/huge.png)" },
      ...blocks,
    ])
    expect(restored.segments).toEqual([
      { kind: "text", text: "[huge.png](file:///work/huge.png)" },
    ])
    expect(restored.attachments).toMatchObject([
      { type: "image", name: "huge.png", linkOnly: true },
    ])
    quiet.mockRestore()
  })

  it("still sends a screenshot's bytes, since no file is behind it", async () => {
    const { result } = renderAttachments()
    act(() => {
      result.current.handlePasteFiles(
        paste([pastedFile("image.png", 70, "image/png")])
      )
    })
    await waitFor(() => expect(result.current.imageAttachments).toHaveLength(1))
    expect(result.current.imageAttachments[0].uri).toBeNull()
    expect(api.readFileBase64).not.toHaveBeenCalled()
  })

  it("keeps other bytes with no file behind them in the uploads directory", async () => {
    const { result } = renderAttachments()
    const clip = pastedFile("clip.zip", 4, "application/zip")
    act(() => {
      result.current.handlePasteFiles(paste([clip]))
    })
    await waitFor(() =>
      expect(fileBadgeUris()).toEqual([buildFileUri("/uploads/tab-1/clip.zip")])
    )
    expect(api.uploadAttachment).toHaveBeenCalledWith(clip, "tab-1")
    expect(result.current.embeddedPayloadsRef.current.size).toBe(0)
  })

  it("falls back to the bytes when the clipboard cannot be read", async () => {
    clipboard.files = null
    const { result } = renderAttachments()
    const zip = pastedFile("bundle.zip", 117, "application/zip")
    act(() => {
      result.current.handlePasteFiles(paste([zip]))
    })
    await waitFor(() =>
      expect(fileBadgeUris()).toEqual([
        buildFileUri("/uploads/tab-1/bundle.zip"),
      ])
    )
    expect(api.uploadAttachment).toHaveBeenCalledWith(zip, "tab-1")
  })

  it("keeps uploading in a window bound to a remote workspace", async () => {
    env.remoteId = 7
    clipboard.files = [
      { path: "/work/bundle.zip", name: "bundle.zip", size: 117, isDir: false },
    ]
    const { result } = renderAttachments()
    const zip = pastedFile("bundle.zip", 117, "application/zip")
    act(() => {
      result.current.handlePasteFiles(paste([zip]))
    })
    await waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledWith(zip, "tab-1")
    )
    // The local path means nothing to the remote agent.
    expect(fileBadgeUris()).toEqual([buildFileUri("/uploads/tab-1/bundle.zip")])
  })
})

describe("appendClipboardFiles (a paste with no files of its own)", () => {
  it("attaches the files on the clipboard by path", async () => {
    clipboard.files = [
      {
        path: "/work/report.docx",
        name: "report.docx",
        size: 204,
        isDir: false,
      },
    ]
    const { result } = renderAttachments()
    let attached = false
    await act(async () => {
      attached = await result.current.appendClipboardFiles()
    })
    expect(attached).toBe(true)
    expect(fileBadgeUris()).toEqual([buildFileUri("/work/report.docx")])
  })

  it("keeps an image it cannot make a thumbnail of, by its path", async () => {
    clipboard.files = [
      { path: "/work/huge.png", name: "huge.png", size: 70, isDir: false },
    ]
    api.readFileBase64.mockRejectedValueOnce(new Error("over the inline cap"))
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    const { result } = renderAttachments()
    await act(async () => {
      expect(await result.current.appendClipboardFiles()).toBe(true)
    })
    expect(fileBadgeUris()).toEqual([])
    expect(result.current.imageAttachments).toMatchObject([
      { name: "huge.png", linkOnly: true, data: "" },
    ])
    quiet.mockRestore()
  })

  it("reports false when the clipboard holds no files, or cannot be read", async () => {
    const { result } = renderAttachments()
    await act(async () => {
      expect(await result.current.appendClipboardFiles()).toBe(false)
    })
    clipboard.files = null
    await act(async () => {
      expect(await result.current.appendClipboardFiles()).toBe(false)
    })
    expect(fileBadgeUris()).toEqual([])
  })

  it("does nothing in a window bound to a remote workspace", async () => {
    env.remoteId = 7
    clipboard.files = [
      {
        path: "/work/report.docx",
        name: "report.docx",
        size: 204,
        isDir: false,
      },
    ]
    const { result } = renderAttachments()
    await act(async () => {
      expect(await result.current.appendClipboardFiles()).toBe(false)
    })
    expect(fileBadgeUris()).toEqual([])
  })
})
