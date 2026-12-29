"use client"

import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { Copy, Download, X } from "lucide-react"
import { useMobileUi } from "@/contexts/mobile-ui-context"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { usePictureZoom } from "@/hooks/use-picture-zoom"
import { cn } from "@/lib/utils"
import { LONG_PRESS_OPEN_DELAY_MS } from "./context-menu"

interface ImagePreviewDialogProps {
  src: string
  alt: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * When provided, render a download icon button next to the close button.
   * The handler is invoked on click; the dialog stays open so the caller
   * can show its own progress/toast feedback.
   */
  onDownload?: () => void
  downloadLabel?: string
  onCopy?: () => void
  copyLabel?: string
  /**
   * Wrap the desktop image in its right-click menu. The phone preview
   * offers the same actions in its toolbar without a long-press menu.
   */
  renderImage?: (image: ReactNode) => ReactNode
}

/** How long a tap on the picture waits for a second one. */
const DOUBLE_TAP_MS = 300

/**
 * A picture at full size, over everything. Two fingers, the wheel or a double
 * tap zoom it, and a drag moves it once it is larger (`usePictureZoom`).
 *
 * The page is drawn under the phone's status bar and home indicator, where a
 * tap does not reach it, so the buttons keep clear of both (`--safe-*`, zero
 * on a desktop). In the phone UI the picture is also laid out below the
 * buttons, and a tap on it closes the preview as one beside it does: an upright
 * picture leaves next to nothing beside it to tap. A back closes the preview,
 * not the screen it was opened from.
 */
function ImagePreviewDialog(props: ImagePreviewDialogProps) {
  const { open, onOpenChange } = props
  useHistoryBackDismiss(open, () => onOpenChange(false))
  // The picture's own menu, open over the preview, takes the preview out of
  // reach (Radix sets `pointer-events: none` on it), so a press that puts the
  // menu away lands on the overlay behind. By the time its click comes the menu
  // is gone and the click finds the preview: it is not one for the preview.
  const pressedOverlayRef = useRef(false)
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          onPointerDown={() => {
            pressedOverlayRef.current = true
          }}
          className={cn(
            "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0",
            "fixed inset-0 z-50 bg-black/80 duration-100 supports-backdrop-filter:backdrop-blur-xs"
          )}
        />
        {/* Keep stable positional keys on direct children of DialogPortal:
            a dynamic `key={src}` creates a fresh Presence that mounts its
            portal before Overlay's reused Presence, putting Overlay on top.
            Zoom and tap state reset via `src` inside PreviewContent instead. */}
        <PreviewContent {...props} pressedOverlayRef={pressedOverlayRef} />
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

type PreviewContentProps = ImagePreviewDialogProps & {
  pressedOverlayRef: RefObject<boolean>
}

/** Mounted only while open, and anew for another picture: each opens whole. */
function PreviewContent(props: PreviewContentProps) {
  return <PicturePreview key={props.src} {...props} />
}

function PicturePreview({
  src,
  alt,
  onOpenChange,
  onDownload,
  downloadLabel,
  onCopy,
  copyLabel,
  renderImage,
  pressedOverlayRef,
  ref,
}: ImagePreviewDialogProps & {
  pressedOverlayRef: RefObject<boolean>
  ref?: Ref<HTMLDivElement>
}) {
  const mobileUi = useMobileUi()
  const { view, frameRef, pictureRef, frameProps, toggle, wasDragged } =
    usePictureZoom(src)
  const setContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      frameRef(node)
      if (typeof ref === "function") {
        const cleanup = ref(node)
        if (typeof cleanup === "function") {
          return () => {
            cleanup()
            frameRef(null)
          }
        }
      } else if (ref) {
        ref.current = node
      }
    },
    [frameRef, ref]
  )
  const lastTapRef = useRef(-Infinity)
  const sawClickRef = useRef(false)
  const ignoreClickRef = useRef(false)
  const touchStartRef = useRef<number | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    lastTapRef.current = -Infinity
    sawClickRef.current = false
    ignoreClickRef.current = false
    clearTimeout(closeTimerRef.current)
    return () => clearTimeout(closeTimerRef.current)
  }, [src])

  const hasOpenContextMenu = () =>
    typeof document !== "undefined" &&
    document.querySelector(
      '[data-slot="context-menu-content"][data-state="open"]'
    ) !== null

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const ignoreClick =
      pressedOverlayRef.current ||
      ignoreClickRef.current ||
      event.currentTarget.style.pointerEvents === "none" ||
      hasOpenContextMenu()
    pressedOverlayRef.current = false
    ignoreClickRef.current = false
    if (ignoreClick || wasDragged()) return
    // Ignore the trailing click of a double-click on a thumbnail that just
    // opened this preview so it does not immediately dismiss it.
    if (!sawClickRef.current && event.detail >= 2) return
    sawClickRef.current = true
    if (event.target !== pictureRef.current) {
      onOpenChange(false)
      return
    }
    clearTimeout(closeTimerRef.current)
    const sinceLastTap = event.timeStamp - lastTapRef.current
    if (sinceLastTap < DOUBLE_TAP_MS) {
      lastTapRef.current = -Infinity
      toggle(event.clientX, event.clientY)
      return
    }
    lastTapRef.current = event.timeStamp
    if (mobileUi) {
      closeTimerRef.current = setTimeout(
        () => onOpenChange(false),
        DOUBLE_TAP_MS
      )
    }
  }

  const buttonClass = cn(
    "rounded-4xl bg-background/60 text-foreground/80 hover:bg-background/80 hover:text-foreground",
    mobileUi ? "p-3" : "p-1.5"
  )
  const zoomed = view.scale > 1
  const image = src ? (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      ref={pictureRef}
      src={src}
      alt={alt}
      // A drag moves a zoomed picture; the browser's own would carry it off.
      draggable={mobileUi || zoomed ? false : undefined}
      onPointerDown={(event) => {
        if (!mobileUi || event.pointerType === "mouse") return
        // Zoom already saw the press in capture. Don't arm the conversation
        // menu through the portal now that the image has no menu of its own.
        event.stopPropagation()
        touchStartRef.current = performance.now()
      }}
      onPointerUp={() => {
        const start = touchStartRef.current
        touchStartRef.current = null
        // A click on release after a hold is not a tap to dismiss.
        if (
          start !== null &&
          performance.now() - start >= LONG_PRESS_OPEN_DELAY_MS
        ) {
          ignoreClickRef.current = true
        }
      }}
      onContextMenu={(event) => {
        if (!mobileUi) return
        event.preventDefault()
        event.stopPropagation()
        ignoreClickRef.current = true
      }}
      style={{
        WebkitTouchCallout: mobileUi ? "none" : undefined,
        transform:
          zoomed || view.eased
            ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
            : undefined,
      }}
      className={cn(
        "block rounded-lg object-contain select-none",
        view.eased &&
          "transition-transform duration-200 motion-reduce:transition-none",
        zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
        mobileUi
          ? "max-h-[calc(100dvh-var(--safe-top,0px)-var(--safe-bottom,0px)-4.25rem)] max-w-[calc(100vw-var(--safe-left,0px)-var(--safe-right,0px)-1rem)]"
          : "max-h-[90vh] max-w-[90vw]"
      )}
    />
  ) : null
  return (
    <DialogPrimitive.Content
      ref={setContentRef}
      className={cn(
        "fixed inset-0 z-50 flex touch-none items-center justify-center overflow-hidden outline-none",
        // Above the picture, the row of buttons: 0.5rem, 2.75rem, 0.5rem.
        mobileUi &&
          "pt-[calc(var(--safe-top,0px)+3.75rem)] pr-[calc(var(--safe-right,0px)+0.5rem)] pb-[calc(var(--safe-bottom,0px)+0.5rem)] pl-[calc(var(--safe-left,0px)+0.5rem)]"
      )}
      aria-describedby={undefined}
      // It covers the screen and closes on its own clicks; a press outside it is
      // one for a layer above, the picture's menu.
      onPointerDownOutside={(event) => event.preventDefault()}
      {...frameProps}
      onPointerDownCapture={(event) => {
        pressedOverlayRef.current = false
        ignoreClickRef.current = hasOpenContextMenu()
        // Perhaps the second tap, or a drag: its own click decides.
        clearTimeout(closeTimerRef.current)
        frameProps.onPointerDownCapture(event)
      }}
      onClick={onClick}
    >
      <DialogPrimitive.Title className="sr-only">{alt}</DialogPrimitive.Title>
      <div
        className={cn(
          "absolute z-10 flex items-center gap-2",
          mobileUi
            ? "top-[calc(var(--safe-top,0px)+0.5rem)] right-[calc(var(--safe-right,0px)+0.5rem)]"
            : "top-[calc(var(--safe-top,0px)+1rem)] right-[calc(var(--safe-right,0px)+1rem)]"
        )}
      >
        {onCopy && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onCopy()
            }}
            className={buttonClass}
            aria-label={copyLabel ?? "Copy image"}
            title={copyLabel ?? "Copy image"}
          >
            <Copy className="h-5 w-5" />
          </button>
        )}
        {onDownload && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onDownload()
            }}
            className={buttonClass}
            aria-label={downloadLabel ?? "Download"}
            title={downloadLabel ?? "Download"}
          >
            <Download className="h-5 w-5" />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onOpenChange(false)
          }}
          className={buttonClass}
          aria-label="Close"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      {image && !mobileUi && renderImage ? renderImage(image) : image}
    </DialogPrimitive.Content>
  )
}

export { ImagePreviewDialog }
