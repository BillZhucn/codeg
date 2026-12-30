import { Editor } from "@tiptap/core"
import { act, fireEvent, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { toast } from "sonner"

import type { ClipboardFile } from "@/lib/clipboard-files"
import { openFileDialog } from "@/lib/platform"
import { buildFileUri } from "@/lib/reference-link"

import { DRAG_DROP_IMAGE_MAX_BYTES } from "./attachment-files"
import { buildComposerExtensions } from "./editor-config"
import { blocksToRestoredDraft } from "./from-prompt-blocks"
import type { RichComposerHandle } from "./rich-composer"
import {
  useComposerAttachments,
  type ComposerAttachments,
} from "./use-composer-attachments"

// A desktop window, local unless a test binds it to a remote workspace.
const env = vi.hoisted(() => ({
  desktop: true,
  remoteId: null as number | null,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => env.desktop,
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
  env.desktop = true
  env.remoteId = null
  clipboard.files = []
  api.readFileBase64.mockClear()
  api.uploadAttachment.mockClear()
})

afterEach(() => {
  editor.destroy()
  vi.restoreAllMocks()
})

const TAKES_IMAGES = { image: true, embedded_context: true }
const TEXT_ONLY = { image: false, embedded_context: false }

function renderAttachments(caps = TAKES_IMAGES) {
  const editorRef = {
    current: {
      getEditor: () => editor,
      focusNowProgrammatic: vi.fn(),
      placeSelectionAtCoords: vi.fn(),
    } as unknown as RichComposerHandle,
  }
  return renderHook(
    (promptCapabilities: typeof TAKES_IMAGES) =>
      useComposerAttachments({
        editorRef,
        promptCapabilities,
        attachmentTabId: "tab-1",
      }),
    { initialProps: caps }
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

describe("local images on the web", () => {
  beforeEach(() => {
    env.desktop = false
    vi.mocked(toast.error).mockClear()
  })

  function openInput() {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("picker is not mounted")
    return input
  }

  it("keeps the picker mounted until cancel, selection or unmount", async () => {
    const { result, unmount } = renderAttachments()
    await result.current.handleUploadLocalFiles()
    const first = openInput()
    expect(first.hidden).toBe(true)
    expect(first.multiple).toBe(true)
    first.dispatchEvent(new Event("cancel"))
    expect(first.isConnected).toBe(false)
    expect(result.current.hasUploadingImage).toBe(false)

    await result.current.handleUploadLocalFiles()
    const second = openInput()
    const file = pastedFile("shot.png", 3, "image/png")
    fireEvent.change(second, { target: { files: [file] } })
    expect(second.isConnected).toBe(false)
    await waitFor(() => expect(result.current.hasUploadingImage).toBe(false))
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA", uri: "file:///uploads/tab-1/shot.png" },
    ])

    await result.current.handleUploadLocalFiles()
    const third = openInput()
    unmount()
    expect(third.isConnected).toBe(false)
    fireEvent.change(third, { target: { files: [file] } })
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it("isolates a read error and an empty photo from valid images and files", async () => {
    const { result } = renderAttachments()
    const bad = pastedFile("missing.heic", 3)
    Object.defineProperty(bad, "arrayBuffer", {
      value: vi.fn().mockRejectedValue(new Error("unreadable photo")),
    })
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(
      function (this: FileReader) {
        this.dispatchEvent(new ProgressEvent("error"))
      }
    )
    await act(async () => {
      await result.current.appendFilesFromInput([
        bad,
        pastedFile("empty.png", 0),
        pastedFile("ok.jpg", 3),
        pastedFile("notes.md", 1),
      ])
    })
    expect(result.current.intakePending).toBe(false)
    expect(result.current.hasUploadingImage).toBe(true)
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("attachReadFailed")
    expect(vi.mocked(toast.error)).toHaveBeenCalledTimes(2)
    expect(result.current.imageAttachments).toMatchObject([
      { name: "missing.heic", failedFile: bad, uploading: false },
      { name: "ok.jpg", data: "AAAA", uri: "file:///uploads/tab-1/ok.jpg" },
    ])
    expect(fileBadgeUris()).toEqual(["file:///uploads/tab-1/notes.md"])
    expect(result.current.imagePromptBlocks()).toEqual([
      {
        type: "image",
        data: "AAAA",
        uri: "file:///uploads/tab-1/ok.jpg",
        mime_type: "image/jpeg",
      },
    ])
    expect(api.uploadAttachment).toHaveBeenCalledTimes(2)
    act(() =>
      result.current.removeAttachment(result.current.imageAttachments[0].id)
    )
    expect(result.current.hasUploadingImage).toBe(false)
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA", uri: "file:///uploads/tab-1/ok.jpg" },
    ])
  })

  it("recovers an aborted FileReader from a complete in-memory copy", async () => {
    const { result } = renderAttachments()
    const file = pastedFile("photo.png", 3, "image/png")
    const read = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer)
    Object.defineProperty(file, "arrayBuffer", { value: read })
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(
      function (this: FileReader) {
        this.dispatchEvent(new ProgressEvent("abort"))
      }
    )
    await act(async () => {
      await result.current.appendFilesFromInput([file])
    })
    expect(read).toHaveBeenCalledTimes(1)
    expect(result.current.hasUploadingImage).toBe(false)
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AQID", uri: "file:///uploads/tab-1/photo.png" },
    ])
    const uploaded = api.uploadAttachment.mock.calls[0][0]
    expect(uploaded).not.toBe(file)
    expect(uploaded).toMatchObject({
      name: "photo.png",
      type: "image/png",
      size: 3,
    })
  })

  it("keeps a failed upload and blocks sending until an explicit retry succeeds", async () => {
    const { result } = renderAttachments()
    const photo = pastedFile("shot.png", 3)
    api.uploadAttachment.mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      await result.current.appendFilesFromInput([photo])
    })
    const failed = result.current.imageAttachments[0]
    expect(failed).toMatchObject({
      failedFile: photo,
      data: "AAAA",
      uploading: false,
    })
    expect(result.current.intakePending).toBe(false)
    expect(result.current.hasUploadingImage).toBe(true)
    expect(result.current.imagePromptBlocks()).toEqual([])
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1)
    await act(async () => {
      await Promise.all([
        result.current.retryImage(failed),
        result.current.retryImage(failed),
      ])
    })
    expect(api.uploadAttachment).toHaveBeenCalledTimes(2)
    expect(result.current.hasUploadingImage).toBe(false)
    expect(result.current.imageAttachments[0].failedFile).toBeUndefined()
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA", uri: "file:///uploads/tab-1/shot.png" },
    ])
  })

  it("never uploads a photo removed while its preview is being read", async () => {
    const { result } = renderAttachments()
    let pending!: Promise<void>
    act(() => {
      pending = result.current.appendFilesFromInput([
        pastedFile("removed.png", 3),
      ])
    })
    expect(result.current.imagePromptBlocks()).toEqual([])
    act(() =>
      result.current.removeAttachment(result.current.imageAttachments[0].id)
    )
    await act(async () => {
      await pending
    })
    expect(result.current.hasUploadingImage).toBe(false)
    expect(result.current.imageAttachments).toEqual([])
    expect(api.uploadAttachment).not.toHaveBeenCalled()
  })
})

describe("image placement", () => {
  it("keeps a screenshot above the editor across capability changes", async () => {
    const caps = { image: false, embedded_context: false }
    const { result, rerender } = renderAttachments(caps)
    act(() => {
      result.current.handlePasteFiles(
        paste([pastedFile("image.png", 3, "image/png")])
      )
    })
    await waitFor(() =>
      expect(result.current.imageAttachments[0]?.data).toBe("AAAA")
    )
    expect(fileBadgeUris()).toEqual([])
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "image", data: "AAAA" },
    ])
    caps.embedded_context = true
    rerender(caps)
    expect(result.current.imagePromptBlocks()).toMatchObject([
      { type: "resource", blob: "AAAA" },
    ])
    caps.image = true
    rerender(caps)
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

describe("images put in before an agent that takes none was picked", () => {
  const screenshot = {
    id: "image-1",
    type: "image" as const,
    data: "aW1hZ2U=",
    uri: null,
    name: "shot.png",
    mimeType: "image/png",
  }
  const dropped = {
    ...screenshot,
    id: "image-2",
    uri: buildFileUri("/work/dropped.png"),
    name: "dropped.png",
  }
  /** For the agent there is by now: whether there were any. */
  async function toFiles(result: { current: ComposerAttachments }) {
    let had: boolean | undefined
    await act(async () => {
      had = result.current.imagesToFiles()
    })
    return had
  }

  it("become files it can read", async () => {
    const { result, rerender } = renderAttachments()
    act(() => result.current.setAttachments([screenshot, dropped]))
    expect(await toFiles(result)).toBe(false)

    rerender(TEXT_ONLY)
    expect(await toFiles(result)).toBe(true)
    expect(fileBadgeUris()).toEqual([
      dropped.uri,
      buildFileUri("/uploads/tab-1/shot.png"),
    ])
    expect(result.current.attachments).toEqual([])
    // Only what has no file yet, with its bytes.
    expect(api.uploadAttachment).toHaveBeenCalledOnce()
    expect(api.uploadAttachment.mock.calls[0][0]).toMatchObject({
      name: "shot.png",
      size: 5,
      type: "image/png",
    })
    expect(await toFiles(result)).toBe(false)
  })

  it("stay when that fails, for another try", async () => {
    const { result, rerender } = renderAttachments()
    act(() => result.current.setAttachments([screenshot]))
    rerender(TEXT_ONLY)
    api.uploadAttachment.mockRejectedValueOnce(new Error("disk full"))
    expect(await toFiles(result)).toBe(true)
    expect(toast.error).toHaveBeenCalledWith("attachUploadFailed")
    expect(result.current.imageAttachments).toEqual([
      { ...screenshot, uploading: false },
    ])
    expect(fileBadgeUris()).toEqual([])

    expect(await toFiles(result)).toBe(true)
    expect(result.current.attachments).toEqual([])
    expect(fileBadgeUris()).toEqual([buildFileUri("/uploads/tab-1/shot.png")])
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
