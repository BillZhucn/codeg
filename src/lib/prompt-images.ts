import { uploadAttachment } from "@/lib/api"
import { buildFileUri } from "@/lib/reference-link"
import type { PromptCapabilitiesInfo, PromptInputBlock } from "@/lib/types"

export function hasAdaptablePromptImage(blocks: PromptInputBlock[]): boolean {
  return blocks.some(
    (block) =>
      block.type === "image" ||
      (block.type === "resource" &&
        block.mime_type?.startsWith("image/") &&
        !block.text)
  )
}

function imageExtensionForMime(mime: string): string {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? ""
  if (
    normalized === "image/x-icon" ||
    normalized === "image/vnd.microsoft.icon"
  ) {
    return "ico"
  }
  const subtype = normalized.startsWith("image/")
    ? normalized.slice("image/".length).split("+")[0]
    : ""
  return /^[a-z0-9]+$/.test(subtype) ? subtype : "png"
}

/** A queued draft can predate the handshake or a change of agent. Keep its
 * display copy intact and only adapt the outgoing image blocks at dispatch. */
export async function preparePromptImages(
  blocks: PromptInputBlock[],
  caps: PromptCapabilitiesInfo,
  contextKey: string
): Promise<PromptInputBlock[]> {
  const result: PromptInputBlock[] = []
  for (const [index, block] of blocks.entries()) {
    if (
      block.type !== "image" &&
      !(
        block.type === "resource" &&
        block.mime_type?.startsWith("image/") &&
        block.blob != null &&
        !block.text
      )
    ) {
      result.push(block)
      continue
    }
    const data = block.type === "image" ? block.data : (block.blob ?? "")
    const mime = block.mime_type
    const origin = block.uri?.startsWith("file://") ? block.uri : null
    if (!mime || (!data && !origin)) {
      result.push(block)
      continue
    }
    if (caps.image) {
      result.push(
        block.type === "image"
          ? block
          : { type: "image", data, mime_type: mime, uri: origin }
      )
    } else if (caps.embedded_context) {
      result.push(
        block.type === "resource"
          ? block
          : {
              type: "resource",
              uri: origin ?? `clipboard://image-${index}`,
              mime_type: mime,
              blob: data,
              text: null,
            }
      )
    } else {
      // A file-only agent needs a readable path. A local screenshot has
      // none, so save it only in this case, using the normal upload bucket.
      let uri = origin
      const extension = imageExtensionForMime(mime)
      let name = `image-${index}.${extension}`
      if (!uri) {
        const binary = atob(data)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        const file = new File([bytes], name, { type: mime })
        uri = buildFileUri((await uploadAttachment(file, contextKey)).path)
      } else {
        const leaf = uri.split("/").pop()
        if (leaf) {
          try {
            name = decodeURIComponent(leaf)
          } catch {
            name = leaf
          }
        }
      }
      result.push({ type: "resource_link", uri, name, mime_type: mime })
    }
  }
  return result
}
