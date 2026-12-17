import { canCopyImageToClipboard } from "@/lib/copy-image"
import { downloadImage } from "@/lib/image-download"

const MAX_CANVAS_AREA = 12_000_000
const MAX_CANVAS_DIMENSION = 8192
const TARGET_PIXEL_RATIO = 2
const MIN_TABLE_WIDTH = 240

export type CopyTableImageResult =
  | { mode: "copied" }
  | { mode: "preview"; dataUrl: string; base64: string }

function isTransparentColor(color: string | undefined | null): boolean {
  if (!color) return true
  const trimmed = color.trim().toLowerCase()
  if (!trimmed || trimmed === "transparent") return true
  if (/\/\s*0(?:\.0+)?%?\s*\)$/.test(trimmed)) return true
  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*[\d.]+\s*[,\s]\s*[\d.]+\s*[,\s]\s*[\d.]+\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/
  )
  if (rgbaMatch && rgbaMatch[1] !== undefined) {
    const alpha = rgbaMatch[1].endsWith("%")
      ? Number.parseFloat(rgbaMatch[1]) / 100
      : Number.parseFloat(rgbaMatch[1])
    return Number.isFinite(alpha) && alpha <= 0
  }
  return false
}

/**
 * Resolve an opaque background colour for rasterizing a table snapshot so
 * semi-transparent table surfaces remain legible outside the chat viewport.
 */
export function resolveTableSnapshotBackground(table: HTMLElement): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "#ffffff"
  }

  const bodyBg = window.getComputedStyle(document.body).backgroundColor
  if (!isTransparentColor(bodyBg)) {
    return bodyBg
  }

  let current: HTMLElement | null = table
  while (current) {
    const bg = window.getComputedStyle(current).backgroundColor
    if (!isTransparentColor(bg)) {
      return bg
    }
    current = current.parentElement
  }

  return document.documentElement.classList.contains("dark")
    ? "#09090b"
    : "#ffffff"
}

/**
 * Pick a crisp device scale (up to 2x) while staying safely below browser
 * canvas pixel-area and dimension limits (notably iOS Safari's ~16.7M px² cap).
 */
export function computeSafePixelRatio(width: number, height: number): number {
  const safeWidth = Math.max(1, width)
  const safeHeight = Math.max(1, height)
  const maxByArea = Math.sqrt(MAX_CANVAS_AREA / (safeWidth * safeHeight))
  const maxByDimension = MAX_CANVAS_DIMENSION / Math.max(safeWidth, safeHeight)
  const ratio = Math.min(TARGET_PIXEL_RATIO, maxByArea, maxByDimension)
  return ratio > 0 && Number.isFinite(ratio) ? ratio : 1
}

/**
 * Convert a Blob to raw base64 (without the `data:...` prefix).
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    const chunkSize = 0x8000
    let binary = ""
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    }
    return btoa(binary)
  }

  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Failed to read image blob"))
        return
      }
      const commaIdx = reader.result.indexOf(",")
      resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result)
    }
    reader.onerror = () =>
      reject(reader.error ?? new Error("Failed to read image blob"))
    reader.readAsDataURL(blob)
  })
}

/**
 * Render an entire Markdown table (unclipped by horizontal scrollbars or sticky
 * headers) into a standalone PNG Blob.
 */
export async function renderTableToPngBlob(
  table: HTMLTableElement
): Promise<Blob> {
  const backgroundColor = resolveTableSnapshotBackground(table)
  const rectWidth = Math.ceil(table.getBoundingClientRect().width)
  const tableWidth = Math.max(
    Math.ceil(table.scrollWidth),
    rectWidth,
    MIN_TABLE_WIDTH
  )

  const host = document.createElement("div")
  host.style.position = "fixed"
  host.style.left = "-100000px"
  host.style.top = "0"
  host.style.pointerEvents = "none"
  host.style.zIndex = "-1"
  host.setAttribute("aria-hidden", "true")

  const tableStyle = window.getComputedStyle(table)
  const stage = document.createElement("div")
  stage.className = "chat-markdown text-sm text-foreground"
  if (tableStyle.fontFamily) {
    stage.style.fontFamily = tableStyle.fontFamily
  }
  if (tableStyle.fontSize) {
    stage.style.fontSize = tableStyle.fontSize
  }
  stage.style.padding = "16px"
  stage.style.backgroundColor = backgroundColor
  stage.style.width = `${tableWidth + 34}px`
  stage.style.boxSizing = "border-box"

  const wrapper = document.createElement("div")
  wrapper.setAttribute("data-streamdown", "table-wrapper")
  wrapper.style.margin = "0"

  const card = document.createElement("div")
  card.className = "rounded-md border border-border"
  card.style.overflow = "hidden"
  card.style.width = `${tableWidth + 2}px`
  card.style.boxSizing = "border-box"

  const clonedTable = table.cloneNode(true) as HTMLTableElement
  clonedTable.setAttribute("data-streamdown", "table")
  clonedTable.style.width = `${tableWidth}px`
  clonedTable.style.minWidth = `${tableWidth}px`
  clonedTable.style.maxWidth = "none"
  clonedTable.style.margin = "0"

  const clonedThead = clonedTable.querySelector("thead")
  if (clonedThead instanceof HTMLElement) {
    clonedThead.style.position = "static"
  }

  card.appendChild(clonedTable)
  wrapper.appendChild(card)
  stage.appendChild(wrapper)
  host.appendChild(stage)
  document.body.appendChild(host)

  try {
    const stageWidth = Math.max(Math.ceil(stage.scrollWidth), tableWidth + 34)
    const stageHeight = Math.max(
      Math.ceil(stage.scrollHeight),
      Math.ceil(stage.getBoundingClientRect().height),
      1
    )
    const pixelRatio = computeSafePixelRatio(stageWidth, stageHeight)

    const { toBlob } = await import("html-to-image")
    const options = {
      width: stageWidth,
      height: stageHeight,
      pixelRatio,
      backgroundColor,
    }

    let blob: Blob | null = null
    try {
      blob = await toBlob(stage, options)
    } catch {
      blob = null
    }

    if (!blob) {
      blob = await toBlob(stage, { ...options, skipFonts: true })
    }

    if (!blob) {
      throw new Error("Failed to render table image")
    }

    return blob
  } finally {
    host.remove()
  }
}

/**
 * Copy a rendered Markdown table as a PNG image.
 *
 * In secure contexts with `ClipboardItem` + `navigator.clipboard.write`, the
 * clipboard write is invoked synchronously inside the click gesture with a
 * pending `Promise<Blob>` (required by WebKit/Safari). If the environment lacks
 * image clipboard support (e.g. plain HTTP over LAN/Tailscale) or refuses the
 * write, returns `{ mode: "preview", dataUrl, base64 }` so the caller can show
 * a preview dialog for saving or long-press copying.
 */
export async function copyTableAsImage(
  table: HTMLTableElement
): Promise<CopyTableImageResult> {
  if (!canCopyImageToClipboard()) {
    const blob = await renderTableToPngBlob(table)
    const base64 = await blobToBase64(blob)
    return {
      mode: "preview",
      base64,
      dataUrl: `data:image/png;base64,${base64}`,
    }
  }

  const pngBlobPromise = renderTableToPngBlob(table)
  let hasRenderError = false
  let renderError: unknown
  pngBlobPromise.catch((err: unknown) => {
    hasRenderError = true
    renderError = err
  })

  let promiseItem: ClipboardItem | null = null
  try {
    promiseItem = new ClipboardItem({ "image/png": pngBlobPromise })
  } catch {
    promiseItem = null
  }

  if (promiseItem) {
    try {
      await navigator.clipboard.write([promiseItem])
      return { mode: "copied" }
    } catch (err) {
      if (hasRenderError) {
        throw renderError
      }
      const isTypeRejection =
        err instanceof TypeError ||
        (err instanceof Error && err.name === "TypeError")
      const blob = await pngBlobPromise
      if (isTypeRejection) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": blob }),
          ])
          return { mode: "copied" }
        } catch {
          // Fall through to preview fallback below.
        }
      }
      const base64 = await blobToBase64(blob)
      return {
        mode: "preview",
        base64,
        dataUrl: `data:image/png;base64,${base64}`,
      }
    }
  }

  const blob = await pngBlobPromise
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
    return { mode: "copied" }
  } catch {
    const base64 = await blobToBase64(blob)
    return {
      mode: "preview",
      base64,
      dataUrl: `data:image/png;base64,${base64}`,
    }
  }
}

/**
 * Render a Markdown table to PNG and trigger a file save/download.
 */
export async function downloadTableAsPng(
  table: HTMLTableElement,
  baseName = "table"
): Promise<boolean> {
  const blob = await renderTableToPngBlob(table)
  const base64 = await blobToBase64(blob)
  return downloadImage({
    data: base64,
    mime_type: "image/png",
    suggestedName: `${baseName}.png`,
  })
}
