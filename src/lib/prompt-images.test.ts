import { describe, expect, it, vi } from "vitest"

import { uploadAttachment } from "@/lib/api"
import { preparePromptImages } from "./prompt-images"

vi.mock("@/lib/api", () => ({
  uploadAttachment: vi.fn(async () => ({ path: "/uploads/clip.png" })),
}))

const image = {
  type: "image",
  data: "AQID",
  mime_type: "image/png",
  uri: null,
} as const
const fileOnly = { image: false, embedded_context: false, audio: false }

describe("image encoding at dispatch", () => {
  it("adapts queued bytes to the live agent and leaves @ links in the text", async () => {
    const text = { type: "text", text: "[shot.png](file:///shot.png)" } as const
    const draft = [text, image]
    const embedded = await preparePromptImages(
      draft,
      { ...fileOnly, embedded_context: true },
      "tab"
    )
    expect(embedded).toMatchObject([
      text,
      { type: "resource", blob: "AQID", mime_type: "image/png" },
    ])
    expect(
      await preparePromptImages(embedded, { ...fileOnly, image: true }, "tab")
    ).toEqual(draft)
    expect(draft[1]).toBe(image)
    expect(uploadAttachment).not.toHaveBeenCalled()
  })

  it("only saves a pathless screenshot for a file-only agent", async () => {
    const blocks = await preparePromptImages(
      [{ ...image, uri: "file:///work/a%20b.png" }, image],
      fileOnly,
      "tab"
    )
    expect(blocks).toMatchObject([
      { type: "resource_link", name: "a b.png", uri: "file:///work/a%20b.png" },
      { type: "resource_link", uri: "file:///uploads/clip.png" },
    ])
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
    expect(uploadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ size: 3, type: "image/png" }),
      "tab"
    )
  })

  it("rejects a failed save instead of silently losing an image", async () => {
    vi.mocked(uploadAttachment).mockRejectedValueOnce(new Error("quota"))
    await expect(preparePromptImages([image], fileOnly, "tab")).rejects.toThrow(
      "quota"
    )
  })

  it("adapts server-stripped upload markers and normalizes icon/svg extensions", async () => {
    vi.mocked(uploadAttachment).mockClear()
    const stripped = {
      type: "image" as const,
      data: "",
      mime_type: "image/png",
      uri: "file:///uploads/saved.png",
    }
    expect(
      await preparePromptImages(
        [stripped],
        { ...fileOnly, embedded_context: true },
        "tab"
      )
    ).toEqual([
      {
        type: "resource",
        uri: "file:///uploads/saved.png",
        mime_type: "image/png",
        blob: "",
        text: null,
      },
    ])
    expect(await preparePromptImages([stripped], fileOnly, "tab")).toEqual([
      {
        type: "resource_link",
        uri: "file:///uploads/saved.png",
        name: "saved.png",
        mime_type: "image/png",
      },
    ])
    expect(uploadAttachment).not.toHaveBeenCalled()

    await preparePromptImages(
      [
        { type: "image", data: "AQID", mime_type: "image/x-icon", uri: null },
        { type: "image", data: "AQID", mime_type: "image/svg+xml", uri: null },
      ],
      fileOnly,
      "tab"
    )
    expect(uploadAttachment).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "image-0.ico", type: "image/x-icon" }),
      "tab"
    )
    expect(uploadAttachment).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "image-1.svg", type: "image/svg+xml" }),
      "tab"
    )
  })
})
