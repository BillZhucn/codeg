"use client"

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react"
import { createPortal } from "react-dom"
import {
  Check,
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  X,
} from "lucide-react"
import type { AbstractIntlMessages } from "next-intl"
import { toast } from "sonner"
import {
  StreamdownContext,
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  tableDataToTSV,
  type CSVSeparator,
  type ControlsConfig,
  type PortalTarget,
} from "streamdown"
import { useOptionalAppMessages } from "@/components/i18n-provider"
import { ImagePreviewDialog } from "@/components/ui/image-preview-dialog"
import { canCopyImageToClipboard } from "@/lib/copy-image"
import { downloadImage } from "@/lib/image-download"
import { saveTextFile } from "@/lib/save-file"
import { copyTableAsImage, downloadTableAsPng } from "@/lib/table-image"
import { cn, copyTextToClipboard } from "@/lib/utils"

const DEFAULT_TABLE_LABELS = {
  copyTable: "Copy table",
  copyTableAsMarkdown: "Copy table as Markdown",
  copyTableAsCsv: "Copy table as CSV",
  copyTableAsTsv: "Copy table as TSV",
  copyTableAsImage: "Copy table as image",
  copied: "Copied",
  copiedImage: "Table image copied",
  copyFailed: "Failed to copy table",
  copyImageFailed: "Could not copy table image",
  copyImagePreviewHint: "Long-press or download the image below to save it",
  tableImagePreviewAlt: "Table snapshot",
  downloadTable: "Download table",
  downloadTableAsCsv: "Download table as CSV",
  downloadTableAsMarkdown: "Download table as Markdown",
  downloadTableAsPng: "Download table as PNG",
  downloadFailed: "Failed to download table",
  viewFullscreen: "View fullscreen",
  exitFullscreen: "Exit fullscreen",
  formatMarkdown: "Markdown",
  formatCsv: "CSV",
  formatTsv: "TSV",
  formatPng: "PNG",
}

type TableLabels = typeof DEFAULT_TABLE_LABELS

function resolveTableLabels(
  messages: AbstractIntlMessages | null
): TableLabels {
  if (!messages) return DEFAULT_TABLE_LABELS
  const folder = messages.Folder
  if (!folder || typeof folder !== "object") return DEFAULT_TABLE_LABELS
  const chat = (folder as Record<string, unknown>).chat
  if (!chat || typeof chat !== "object") return DEFAULT_TABLE_LABELS
  const table = (chat as Record<string, unknown>).table
  if (!table || typeof table !== "object") return DEFAULT_TABLE_LABELS

  const tableMap = table as Record<string, unknown>
  const resolved = { ...DEFAULT_TABLE_LABELS }
  for (const key of Object.keys(DEFAULT_TABLE_LABELS) as Array<
    keyof TableLabels
  >) {
    const value = tableMap[key]
    if (typeof value === "string" && value.length > 0) {
      resolved[key] = value
    }
  }
  return resolved
}

function isTableSectionEnabled(controls: ControlsConfig | undefined): boolean {
  if (controls === undefined) return true
  if (typeof controls === "boolean") return controls
  return controls.table !== false
}

function isTableActionEnabled(
  controls: ControlsConfig | undefined,
  action: "copy" | "download" | "fullscreen"
): boolean {
  if (controls === undefined) return true
  if (typeof controls === "boolean") return controls
  const tableControls = controls.table
  if (tableControls === false) return false
  if (tableControls === true || tableControls === undefined) return true
  return tableControls[action] !== false
}

function getCsvSeparator(controls: ControlsConfig | undefined): CSVSeparator {
  if (typeof controls !== "object" || !controls) return ","
  const tableControls = controls.table
  if (typeof tableControls !== "object" || !tableControls) return ","
  return tableControls.csvSeparator ?? ","
}

function getTableDownloadFilename(
  controls: ControlsConfig | undefined
): string {
  if (typeof controls !== "object" || !controls) return "table"
  const tableControls = controls.table
  if (typeof tableControls !== "object" || !tableControls) return "table"
  const download = tableControls.download
  if (typeof download !== "object" || !download) return "table"
  return download.filename || "table"
}

function formatTableMaxHeight(
  maxHeight: number | string | undefined
): string | undefined {
  if (
    maxHeight === undefined ||
    maxHeight === 0 ||
    maxHeight === Number.POSITIVE_INFINITY ||
    maxHeight === "0" ||
    maxHeight === "none" ||
    maxHeight === "Infinity"
  ) {
    return undefined
  }
  if (typeof maxHeight === "number") {
    return Number.isFinite(maxHeight) && maxHeight > 0
      ? `${maxHeight}px`
      : undefined
  }
  return maxHeight
}

function resolvePortalTarget(portal: PortalTarget | undefined): HTMLElement {
  const target = typeof portal === "function" ? portal() : portal
  return target ?? document.body
}

let fullscreenLockCount = 0
let previousBodyOverflow = ""

function lockBodyScroll(): void {
  if (typeof document === "undefined") return
  if (fullscreenLockCount === 0) {
    previousBodyOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
  }
  fullscreenLockCount += 1
}

function unlockBodyScroll(): void {
  if (typeof document === "undefined") return
  if (fullscreenLockCount === 0) return
  fullscreenLockCount -= 1
  if (fullscreenLockCount === 0) {
    document.body.style.overflow = previousBodyOverflow
  }
}

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  ).filter((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"))
}

/**
 * Copy a table in Markdown, CSV, or TSV form.
 *
 * In secure contexts with `ClipboardItem` + `clipboard.write`, writes both
 * `text/plain` and `text/html` (matching Streamdown) and falls back to
 * `copyTextToClipboard` if rejected. In non-secure contexts (plain HTTP over
 * LAN/Tailscale), skips `clipboard.write` with zero prior awaits so the
 * legacy `execCommand("copy")` fallback executes inside the click gesture.
 */
export async function copyTableText(
  table: HTMLTableElement,
  format: "md" | "csv" | "tsv",
  csvSeparator: CSVSeparator = ","
): Promise<boolean> {
  const data = extractTableDataFromElement(table)
  const plain =
    format === "csv"
      ? tableDataToCSV(data, csvSeparator)
      : format === "tsv"
        ? tableDataToTSV(data)
        : tableDataToMarkdown(data)

  if (canCopyImageToClipboard()) {
    try {
      const item = new ClipboardItem({
        "text/plain": new Blob([plain], { type: "text/plain" }),
        "text/html": new Blob([table.outerHTML], { type: "text/html" }),
      })
      await navigator.clipboard.write([item])
      return true
    } catch {
      // Fall back to plain text / execCommand copy below.
    }
  }

  return copyTextToClipboard(plain)
}

const TOOLBAR_ICON_BUTTON_CLASS =
  "cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
const DROPDOWN_PANEL_CLASS =
  "absolute end-0 top-full z-20 mt-1 min-w-[120px] overflow-hidden rounded-md border border-border bg-background shadow-lg"
const DROPDOWN_ITEM_CLASS =
  "w-full cursor-pointer whitespace-nowrap px-3 py-2 text-start text-sm transition-colors hover:bg-muted/40"

function useDismissibleDropdown(
  containerRef: React.RefObject<HTMLDivElement | null>,
  isOpen: boolean,
  onClose: () => void
) {
  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (event: Event) => {
      const target = containerRef.current
      if (!target) return
      const path = event.composedPath()
      const inside =
        path.length > 0
          ? path.includes(target)
          : event.target instanceof Node && target.contains(event.target)
      if (!inside) {
        onClose()
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeyDown, true)
    }
  }, [containerRef, isOpen, onClose])
}

function TableCopyMenu({
  getTable,
  csvSeparator,
  disabled,
  labels,
}: {
  getTable: () => HTMLTableElement | null
  csvSeparator: CSVSeparator
  disabled: boolean
  labels: TableLabels
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const timeoutRef = useRef(0)
  const mountedRef = useRef(true)

  const close = useCallback(() => setOpen(false), [])
  useDismissibleDropdown(containerRef, open, close)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      window.clearTimeout(timeoutRef.current)
    }
  }, [])

  const handleCopy = (format: "md" | "csv" | "tsv") => {
    const table = getTable()
    if (!table) {
      setOpen(false)
      toast.error(labels.copyFailed)
      return
    }
    setOpen(false)
    void copyTableText(table, format, csvSeparator)
      .then((ok) => {
        if (!mountedRef.current) return
        if (!ok) {
          toast.error(labels.copyFailed)
          return
        }
        setCopied(true)
        toast.success(labels.copied)
        window.clearTimeout(timeoutRef.current)
        timeoutRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false)
        }, 2000)
      })
      .catch((err) => {
        console.error("[MarkdownTable] copy failed:", err)
        if (mountedRef.current) toast.error(labels.copyFailed)
      })
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={labels.copyTable}
        className={TOOLBAR_ICON_BUTTON_CLASS}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        title={labels.copyTable}
        type="button"
      >
        {copied ? (
          <Check aria-hidden="true" size={14} />
        ) : (
          <Copy aria-hidden="true" size={14} />
        )}
      </button>
      {copied && (
        <output aria-live="polite" className="sr-only">
          {labels.copied}
        </output>
      )}
      {open && (
        <div className={DROPDOWN_PANEL_CLASS} role="menu">
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => handleCopy("md")}
            role="menuitem"
            title={labels.copyTableAsMarkdown}
            type="button"
          >
            {labels.formatMarkdown}
          </button>
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => handleCopy("csv")}
            role="menuitem"
            title={labels.copyTableAsCsv}
            type="button"
          >
            {labels.formatCsv}
          </button>
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => handleCopy("tsv")}
            role="menuitem"
            title={labels.copyTableAsTsv}
            type="button"
          >
            {labels.formatTsv}
          </button>
        </div>
      )}
    </div>
  )
}

function TableCopyImageButton({
  getTable,
  downloadBaseName,
  disabled,
  labels,
}: {
  getTable: () => HTMLTableElement | null
  downloadBaseName: string
  disabled: boolean
  labels: TableLabels
}) {
  const [copying, setCopying] = useState(false)
  const [copied, setCopied] = useState(false)
  const [preview, setPreview] = useState<{
    dataUrl: string
    base64: string
  } | null>(null)
  const timeoutRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      window.clearTimeout(timeoutRef.current)
    }
  }, [])

  const handleCopyImage = () => {
    const table = getTable()
    if (!table || copying) return
    setCopying(true)
    void copyTableAsImage(table)
      .then((result) => {
        if (!mountedRef.current) return
        if (result.mode === "copied") {
          setCopied(true)
          toast.success(labels.copiedImage)
          window.clearTimeout(timeoutRef.current)
          timeoutRef.current = window.setTimeout(() => {
            if (mountedRef.current) setCopied(false)
          }, 2000)
        } else {
          setPreview({ dataUrl: result.dataUrl, base64: result.base64 })
          toast.info(labels.copyImagePreviewHint)
        }
      })
      .catch((err) => {
        console.error("[MarkdownTable] copy image failed:", err)
        if (mountedRef.current) toast.error(labels.copyImageFailed)
      })
      .finally(() => {
        if (mountedRef.current) setCopying(false)
      })
  }

  return (
    <>
      <button
        aria-label={labels.copyTableAsImage}
        className={TOOLBAR_ICON_BUTTON_CLASS}
        disabled={disabled || copying}
        onClick={handleCopyImage}
        title={labels.copyTableAsImage}
        type="button"
      >
        {copying ? (
          <Loader2 aria-hidden="true" className="animate-spin" size={14} />
        ) : copied ? (
          <Check aria-hidden="true" size={14} />
        ) : (
          <ImageIcon aria-hidden="true" size={14} />
        )}
      </button>
      {preview && (
        <ImagePreviewDialog
          alt={labels.tableImagePreviewAlt}
          downloadLabel={labels.downloadTableAsPng}
          onDownload={() => {
            void downloadImage({
              data: preview.base64,
              mime_type: "image/png",
              suggestedName: `${downloadBaseName}.png`,
            }).catch((err) => {
              console.error("[MarkdownTable] preview download failed:", err)
              toast.error(labels.downloadFailed)
            })
          }}
          onOpenChange={(next) => {
            if (!next) setPreview(null)
          }}
          open
          src={preview.dataUrl}
        />
      )}
    </>
  )
}

function TableDownloadMenu({
  getTable,
  csvSeparator,
  downloadBaseName,
  disabled,
  labels,
}: {
  getTable: () => HTMLTableElement | null
  csvSeparator: CSVSeparator
  downloadBaseName: string
  disabled: boolean
  labels: TableLabels
}) {
  const [open, setOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const close = useCallback(() => setOpen(false), [])
  useDismissibleDropdown(containerRef, open, close)

  const handleDownload = async (format: "csv" | "markdown" | "png") => {
    const table = getTable()
    setOpen(false)
    if (!table) {
      toast.error(labels.downloadFailed)
      return
    }
    if (downloading) return
    setDownloading(true)
    try {
      if (format === "png") {
        await downloadTableAsPng(table, downloadBaseName)
        return
      }
      const data = extractTableDataFromElement(table)
      if (format === "csv") {
        await saveTextFile({
          content: `\uFEFF${tableDataToCSV(data, csvSeparator)}`,
          suggestedName: `${downloadBaseName}.csv`,
          mimeType: "text/csv;charset=utf-8",
          filterName: "CSV",
          ext: "csv",
        })
      } else {
        await saveTextFile({
          content: tableDataToMarkdown(data),
          suggestedName: `${downloadBaseName}.md`,
          mimeType: "text/markdown;charset=utf-8",
          filterName: "Markdown",
          ext: "md",
        })
      }
    } catch (err) {
      console.error("[MarkdownTable] download failed:", err)
      if (mountedRef.current) toast.error(labels.downloadFailed)
    } finally {
      if (mountedRef.current) setDownloading(false)
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={labels.downloadTable}
        className={TOOLBAR_ICON_BUTTON_CLASS}
        disabled={disabled || downloading}
        onClick={() => setOpen((prev) => !prev)}
        title={labels.downloadTable}
        type="button"
      >
        {downloading ? (
          <Loader2 aria-hidden="true" className="animate-spin" size={14} />
        ) : (
          <Download aria-hidden="true" size={14} />
        )}
      </button>
      {open && (
        <div className={DROPDOWN_PANEL_CLASS} role="menu">
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => void handleDownload("csv")}
            role="menuitem"
            title={labels.downloadTableAsCsv}
            type="button"
          >
            {labels.formatCsv}
          </button>
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => void handleDownload("markdown")}
            role="menuitem"
            title={labels.downloadTableAsMarkdown}
            type="button"
          >
            {labels.formatMarkdown}
          </button>
          <button
            className={DROPDOWN_ITEM_CLASS}
            onClick={() => void handleDownload("png")}
            role="menuitem"
            title={labels.downloadTableAsPng}
            type="button"
          >
            {labels.formatPng}
          </button>
        </div>
      )}
    </div>
  )
}

function TableToolbarButtons({
  getTable,
  showCopy,
  showDownload,
  csvSeparator,
  downloadBaseName,
  disabled,
  labels,
  trailing,
}: {
  getTable: () => HTMLTableElement | null
  showCopy: boolean
  showDownload: boolean
  csvSeparator: CSVSeparator
  downloadBaseName: string
  disabled: boolean
  labels: TableLabels
  trailing?: ReactNode
}) {
  return (
    <>
      {showCopy && (
        <>
          <TableCopyMenu
            csvSeparator={csvSeparator}
            disabled={disabled}
            getTable={getTable}
            labels={labels}
          />
          <TableCopyImageButton
            disabled={disabled}
            downloadBaseName={downloadBaseName}
            getTable={getTable}
            labels={labels}
          />
        </>
      )}
      {showDownload && (
        <TableDownloadMenu
          csvSeparator={csvSeparator}
          disabled={disabled}
          downloadBaseName={downloadBaseName}
          getTable={getTable}
          labels={labels}
        />
      )}
      {trailing}
    </>
  )
}

function TableFullscreenControl({
  children,
  portal,
  showCopy,
  showDownload,
  csvSeparator,
  downloadBaseName,
  disabled,
  labels,
}: {
  children: ReactNode
  portal: PortalTarget | undefined
  showCopy: boolean
  showDownload: boolean
  csvSeparator: CSVSeparator
  downloadBaseName: string
  disabled: boolean
  labels: TableLabels
}) {
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const exitRef = useRef<HTMLButtonElement>(null)
  const fullscreenTableRef = useRef<HTMLTableElement>(null)

  const getFullscreenTable = useCallback(() => fullscreenTableRef.current, [])

  useEffect(() => {
    if (!isOpen) return

    const previousFocus =
      triggerRef.current ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null)

    lockBodyScroll()
    exitRef.current?.focus()

    const isTopmostDialog = () => {
      const dialog = dialogRef.current
      if (!dialog) return false
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'))
      return dialogs.length === 0 || dialogs[dialogs.length - 1] === dialog
    }

    const handleTabCapture = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return
      const dialog = dialogRef.current
      if (!dialog || !isTopmostDialog()) return
      const target = event.target as Node | null
      if (target !== document.body && (!target || !dialog.contains(target))) {
        return
      }
      const focusable = getFocusableElements(dialog)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      const inside = active instanceof Node && dialog.contains(active)
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault()
          last.focus()
        }
      } else if (!inside || active === last) {
        event.preventDefault()
        first.focus()
      }
    }

    const handleEscapeBubble = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        isTopmostDialog()
      ) {
        setIsOpen(false)
      }
    }

    document.addEventListener("keydown", handleTabCapture, true)
    document.addEventListener("keydown", handleEscapeBubble)
    return () => {
      document.removeEventListener("keydown", handleTabCapture, true)
      document.removeEventListener("keydown", handleEscapeBubble)
      unlockBodyScroll()
      if (previousFocus?.isConnected) {
        previousFocus.focus()
      }
    }
  }, [isOpen])

  return (
    <>
      <button
        aria-label={labels.viewFullscreen}
        className={TOOLBAR_ICON_BUTTON_CLASS}
        disabled={disabled}
        onClick={() => setIsOpen(true)}
        ref={triggerRef}
        title={labels.viewFullscreen}
        type="button"
      >
        <Maximize2 aria-hidden="true" size={14} />
      </button>
      {isOpen &&
        createPortal(
          <div
            aria-label={labels.viewFullscreen}
            aria-modal="true"
            className="fixed inset-0 z-50 flex flex-col bg-background"
            data-streamdown="table-fullscreen"
            onClick={() => setIsOpen(false)}
            onKeyDown={(event) => {
              if (
                event.key === "Escape" &&
                event.currentTarget.contains(event.target as Node)
              ) {
                event.stopPropagation()
                if (!event.defaultPrevented) {
                  const dialogs = Array.from(
                    document.querySelectorAll('[role="dialog"]')
                  )
                  if (
                    dialogs.length === 0 ||
                    dialogs[dialogs.length - 1] === event.currentTarget
                  ) {
                    setIsOpen(false)
                  }
                }
              }
            }}
            ref={dialogRef}
            role="dialog"
          >
            <div
              className="flex h-full flex-col"
              data-streamdown="table-wrapper"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key !== "Escape") {
                  event.stopPropagation()
                }
              }}
              role="presentation"
            >
              <div className="flex items-center justify-end gap-1 p-4">
                <TableToolbarButtons
                  csvSeparator={csvSeparator}
                  disabled={false}
                  downloadBaseName={downloadBaseName}
                  getTable={getFullscreenTable}
                  labels={labels}
                  showCopy={showCopy}
                  showDownload={showDownload}
                  trailing={
                    <button
                      aria-label={labels.exitFullscreen}
                      className="cursor-pointer rounded-md p-1 text-muted-foreground transition-all hover:bg-muted hover:text-foreground"
                      onClick={() => setIsOpen(false)}
                      ref={exitRef}
                      title={labels.exitFullscreen}
                      type="button"
                    >
                      <X aria-hidden="true" size={20} />
                    </button>
                  }
                />
              </div>
              <div className="flex-1 overflow-auto p-4 pt-0 [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10">
                <table
                  className="w-full border-collapse border border-border"
                  data-streamdown="table"
                  ref={fullscreenTableRef}
                >
                  {children}
                </table>
              </div>
            </div>
          </div>,
          resolvePortalTarget(portal)
        )}
    </>
  )
}

export type MarkdownTableProps = ComponentProps<"table"> & {
  node?: unknown
  ref?: Ref<HTMLTableElement>
}

function MarkdownTableImpl({
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  node,
  ref: propRef,
  children,
  className,
  ...rest
}: MarkdownTableProps) {
  const { controls, isAnimating, portal, tableMaxHeight } =
    useContext(StreamdownContext)
  const appMessages = useOptionalAppMessages()
  const labels = useMemo(() => resolveTableLabels(appMessages), [appMessages])

  const inlineTableRef = useRef<HTMLTableElement | null>(null)
  const getInlineTable = useCallback(() => inlineTableRef.current, [])

  const mergedTableRef = useCallback(
    (table: HTMLTableElement | null) => {
      inlineTableRef.current = table
      if (typeof propRef === "function") {
        return propRef(table)
      }
      if (propRef) {
        propRef.current = table
      }
      return undefined
    },
    [propRef]
  )

  const sectionEnabled = isTableSectionEnabled(controls)
  const showCopy = sectionEnabled && isTableActionEnabled(controls, "copy")
  const showDownload =
    sectionEnabled && isTableActionEnabled(controls, "download")
  const showFullscreen =
    sectionEnabled && isTableActionEnabled(controls, "fullscreen")
  const showToolbar = showCopy || showDownload || showFullscreen
  const csvSeparator = getCsvSeparator(controls)
  const downloadBaseName = getTableDownloadFilename(controls)
  const resolvedMaxHeight = formatTableMaxHeight(tableMaxHeight)

  return (
    <div
      className="my-4 flex flex-col gap-2 rounded-lg border border-border bg-sidebar p-2"
      data-streamdown="table-wrapper"
    >
      {showToolbar && (
        <div className="flex items-center justify-end gap-1">
          <TableToolbarButtons
            csvSeparator={csvSeparator}
            disabled={isAnimating}
            downloadBaseName={downloadBaseName}
            getTable={getInlineTable}
            labels={labels}
            showCopy={showCopy}
            showDownload={showDownload}
            trailing={
              showFullscreen ? (
                <TableFullscreenControl
                  csvSeparator={csvSeparator}
                  disabled={isAnimating}
                  downloadBaseName={downloadBaseName}
                  labels={labels}
                  portal={portal}
                  showCopy={showCopy}
                  showDownload={showDownload}
                >
                  {children}
                </TableFullscreenControl>
              ) : null
            }
          />
        </div>
      )}
      <div
        className="border-collapse overflow-x-auto overflow-y-auto rounded-md border border-border bg-background"
        style={resolvedMaxHeight ? { maxHeight: resolvedMaxHeight } : undefined}
      >
        <table
          className={cn("w-full divide-y divide-border", className)}
          data-streamdown="table"
          ref={mergedTableRef}
          {...rest}
        >
          {children}
        </table>
      </div>
    </div>
  )
}

function areTablePropsEqual(
  prevProps: MarkdownTableProps,
  nextProps: MarkdownTableProps
): boolean {
  const prevKeys = Object.keys(prevProps)
  const nextKeys = Object.keys(nextProps)
  if (prevKeys.length !== nextKeys.length) return false
  const prevRecord = prevProps as Record<string, unknown>
  const nextRecord = nextProps as Record<string, unknown>
  for (const key of prevKeys) {
    if (key === "node") continue
    if (!Object.is(prevRecord[key], nextRecord[key])) return false
  }
  return true
}

export const MarkdownTable = memo(MarkdownTableImpl, areTablePropsEqual)
MarkdownTable.displayName = "MarkdownTable"
