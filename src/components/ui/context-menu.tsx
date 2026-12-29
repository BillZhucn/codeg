"use client"

import * as React from "react"
import { createPortal } from "react-dom"
import { ContextMenu as ContextMenuPrimitive, Slot } from "radix-ui"

import { cn } from "@/lib/utils"
import { ChevronRightIcon } from "lucide-react"
import { acquireNativeSurfaceOcclusionFor } from "@/lib/browser/native-surface-occlusion"
import { attachRef } from "@/lib/attach-ref"

export const LONG_PRESS_OPEN_DELAY_MS = 700

interface ContextMenuLazyState {
  dir: React.ComponentProps<typeof ContextMenuPrimitive.Root>["dir"]
  modal: boolean
  effectiveOpen: boolean
  keepMounted: boolean
  openSeq: number
  pointRef: React.RefObject<{ x: number; y: number }>
  openSeqRef: React.RefObject<number>
  requestOpen: (x: number, y: number) => void
  requestClose: () => void
  notifyContentMounted: (mounted: boolean) => void
}

const ContextMenuLazyContext = React.createContext<ContextMenuLazyState | null>(
  null
)

/**
 * Lazy-mounted, non-modal-by-default wrapper around Radix `ContextMenu`.
 *
 * Why both optimizations matter in Codeg:
 * 1. Idle mount cost: lists, file trees, sidebar cards, and transcript badges
 *    can render 1,000+ `<ContextMenu>` roots simultaneously. Mounting Radix
 *    `MenuPrimitive.Root` for closed menus attaches a permanent capture-phase
 *    `keydown` listener to `document` per instance (each of which attaches two
 *    more `pointerdown`/`pointermove` document listeners on every keystroke).
 *    Keeping Radix unmounted until a trigger is actually activated drops closed
 *    menus to zero global listeners and zero Popper/Collection context trees.
 * 2. Open/close frame cost: Radix's default `modal={true}` mutates
 *    `document.body.style.pointerEvents = "none"` (an inherited CSS property,
 *    forcing synchronous full-document `StyleRecalc` across all keep-alive
 *    conversation tabs), mounts `react-remove-scroll` (`<style>` injection +
 *    layout read), and runs `aria-hidden`'s `hideOthers` (forcing a synchronous
 *    WebView2 UIAutomation tree rebuild on Windows). Defaulting `modal` to
 *    `false` and shielding outside pointer/wheel interactions with a single
 *    `position: fixed; inset: 0` portal leaf keeps menu open/close O(1).
 */
function ContextMenu({
  children,
  open: openProp,
  onOpenChange,
  dir,
  modal = false,
}: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false)
  const [keepMounted, setKeepMounted] = React.useState(false)
  const [openSeq, setOpenSeq] = React.useState(0)
  const pointRef = React.useRef({ x: 0, y: 0 })
  const openSeqRef = React.useRef(0)

  const controlled = openProp !== undefined
  const effectiveOpen = openProp ?? uncontrolledOpen

  const requestOpen = React.useCallback(
    (x: number, y: number) => {
      pointRef.current = { x, y }
      openSeqRef.current += 1
      const nextSeq = openSeqRef.current
      if (!controlled) {
        setUncontrolledOpen(true)
        setOpenSeq(nextSeq)
      } else if (effectiveOpen) {
        setOpenSeq(nextSeq)
      }
      onOpenChange?.(true)
    },
    [controlled, effectiveOpen, onOpenChange]
  )

  const requestClose = React.useCallback(() => {
    if (!controlled) {
      setUncontrolledOpen(false)
    }
    onOpenChange?.(false)
  }, [controlled, onOpenChange])

  const notifyContentMounted = React.useCallback((mounted: boolean) => {
    setKeepMounted(mounted)
  }, [])

  const state = React.useMemo<ContextMenuLazyState>(
    () => ({
      dir,
      modal,
      effectiveOpen,
      keepMounted,
      openSeq,
      pointRef,
      openSeqRef,
      requestOpen,
      requestClose,
      notifyContentMounted,
    }),
    [
      dir,
      modal,
      effectiveOpen,
      keepMounted,
      openSeq,
      requestOpen,
      requestClose,
      notifyContentMounted,
    ]
  )

  return (
    <ContextMenuLazyContext.Provider value={state}>
      {children}
    </ContextMenuLazyContext.Provider>
  )
}

function ContextMenuTrigger({
  asChild = false,
  disabled = false,
  style,
  onContextMenu,
  onPointerDown,
  onPointerMove,
  onPointerCancel,
  onPointerUp,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  const ctx = React.useContext(ContextMenuLazyContext)
  const longPressTimerRef = React.useRef<number | null>(null)

  const clearLongPress = React.useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }, [])

  React.useEffect(() => clearLongPress, [clearLongPress])
  React.useEffect(() => {
    if (disabled) clearLongPress()
  }, [disabled, clearLongPress])

  const Comp = asChild ? Slot.Root : "span"
  const isOpen = ctx?.effectiveOpen ?? false

  return (
    <Comp
      data-slot="context-menu-trigger"
      data-state={isOpen ? "open" : "closed"}
      data-disabled={disabled ? "" : undefined}
      {...props}
      style={{ WebkitTouchCallout: "none", ...style }}
      onContextMenu={
        disabled
          ? onContextMenu
          : (event: React.MouseEvent<HTMLSpanElement>) => {
              onContextMenu?.(event)
              if (event.defaultPrevented) return
              clearLongPress()
              ctx?.requestOpen(event.clientX, event.clientY)
              event.preventDefault()
            }
      }
      onPointerDown={
        disabled
          ? onPointerDown
          : (event: React.PointerEvent<HTMLSpanElement>) => {
              onPointerDown?.(event)
              if (event.defaultPrevented || event.pointerType === "mouse") {
                return
              }
              clearLongPress()
              if (ctx?.effectiveOpen) {
                ctx.requestClose()
              }
              const x = event.clientX
              const y = event.clientY
              longPressTimerRef.current = window.setTimeout(() => {
                longPressTimerRef.current = null
                ctx?.requestOpen(x, y)
              }, LONG_PRESS_OPEN_DELAY_MS)
            }
      }
      onPointerMove={
        disabled
          ? onPointerMove
          : (event: React.PointerEvent<HTMLSpanElement>) => {
              onPointerMove?.(event)
              if (event.defaultPrevented || event.pointerType === "mouse") {
                return
              }
              clearLongPress()
            }
      }
      onPointerCancel={
        disabled
          ? onPointerCancel
          : (event: React.PointerEvent<HTMLSpanElement>) => {
              onPointerCancel?.(event)
              if (event.defaultPrevented || event.pointerType === "mouse") {
                return
              }
              clearLongPress()
            }
      }
      onPointerUp={
        disabled
          ? onPointerUp
          : (event: React.PointerEvent<HTMLSpanElement>) => {
              onPointerUp?.(event)
              if (event.defaultPrevented || event.pointerType === "mouse") {
                return
              }
              clearLongPress()
            }
      }
    />
  )
}

function ActivatedContextMenuContent({
  ctx,
  className,
  forceMount,
  ref,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Content> & {
  ctx: ContextMenuLazyState
}) {
  const [primitiveOpen, setPrimitiveOpen] = React.useState(false)
  const internalTriggerRef = React.useRef<HTMLSpanElement | null>(null)
  const appliedSeqRef = React.useRef(-1)
  const syncingOpenRef = React.useRef(false)
  const isMenuOpen = ctx.effectiveOpen && primitiveOpen

  const notifyContentMounted = ctx.notifyContentMounted
  // Occlusion lease for the built-in browser, held while the menu's DOM
  // exists (see dialog.tsx).
  const contentRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      if (node) notifyContentMounted(true)
      const detach = attachRef(ref, node)
      const release = acquireNativeSurfaceOcclusionFor("context-menu", true)
      return () => {
        release()
        detach()
        notifyContentMounted(false)
      }
    },
    [ref, notifyContentMounted]
  )

  React.useLayoutEffect(() => {
    if (!ctx.effectiveOpen) {
      return
    }
    const currentSeq = ctx.openSeqRef.current
    const triggerEl = internalTriggerRef.current
    if (triggerEl && (appliedSeqRef.current !== currentSeq || !primitiveOpen)) {
      appliedSeqRef.current = currentSeq
      const { x, y } = ctx.pointRef.current
      syncingOpenRef.current = true
      try {
        triggerEl.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: x,
            clientY: y,
          })
        )
      } finally {
        syncingOpenRef.current = false
      }
    }
  }, [ctx, ctx.effectiveOpen, ctx.openSeq, primitiveOpen])

  const handlePrimitiveOpenChange = React.useCallback(
    (next: boolean) => {
      if (next) {
        setPrimitiveOpen(true)
        if (!syncingOpenRef.current && !ctx.effectiveOpen) {
          ctx.requestOpen(ctx.pointRef.current.x, ctx.pointRef.current.y)
        }
        return
      }
      setPrimitiveOpen(false)
      ctx.requestClose()
    },
    [ctx]
  )

  const portalBody = typeof document !== "undefined" ? document.body : null

  return (
    <ContextMenuPrimitive.Root
      data-slot="context-menu"
      dir={ctx.dir}
      modal={ctx.modal}
      open={isMenuOpen}
      onOpenChange={handlePrimitiveOpenChange}
    >
      {portalBody
        ? createPortal(
            <span
              aria-hidden="true"
              style={{ display: "none" }}
              onContextMenu={(event) => event.stopPropagation()}
            >
              <ContextMenuPrimitive.Trigger ref={internalTriggerRef} />
            </span>,
            portalBody
          )
        : null}
      {portalBody && !ctx.modal
        ? createPortal(
            <span aria-hidden="true" style={{ display: "contents" }}>
              {isMenuOpen ? (
                <div
                  aria-hidden="true"
                  data-slot="context-menu-backdrop"
                  className="pointer-events-auto fixed inset-0 z-50"
                  style={{ pointerEvents: "auto" }}
                  onMouseDown={(event) => event.preventDefault()}
                  onTouchStart={(event) => event.preventDefault()}
                  onContextMenu={(event) => event.preventDefault()}
                  onWheel={(event) => event.preventDefault()}
                />
              ) : null}
            </span>,
            portalBody
          )
        : null}
      <ContextMenuPrimitive.Portal forceMount={forceMount}>
        <ContextMenuPrimitive.Content
          ref={contentRef}
          forceMount={forceMount}
          data-slot="context-menu-content"
          className={cn(
            "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 ring-foreground/5 bg-popover text-popover-foreground min-w-36 rounded-2xl p-1 shadow-2xl ring-1 duration-100 z-50 overflow-hidden",
            className
          )}
          {...props}
        />
      </ContextMenuPrimitive.Portal>
    </ContextMenuPrimitive.Root>
  )
}

function ContextMenuContent(
  props: React.ComponentProps<typeof ContextMenuPrimitive.Content>
) {
  const ctx = React.useContext(ContextMenuLazyContext)
  if (!ctx) return null
  if (!ctx.effectiveOpen && !ctx.keepMounted && !props.forceMount) {
    return null
  }
  return <ActivatedContextMenuContent ctx={ctx} {...props} />
}

function ContextMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 dark:data-[variant=destructive]:focus:bg-destructive/20 data-[variant=destructive]:focus:text-destructive gap-2.5 rounded-xl px-3 py-2 text-sm data-inset:pl-9.5 [&_svg:not([class*='size-'])]:size-4 relative flex cursor-default items-center outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSub({
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  return <ContextMenuPrimitive.Sub data-slot="context-menu-sub" {...props} />
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.SubTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground gap-2.5 rounded-xl px-3 py-2 text-sm data-inset:pl-9.5 [&_svg:not([class*='size-'])]:size-4 relative flex cursor-default items-center outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-4" />
    </ContextMenuPrimitive.SubTrigger>
  )
}

function ContextMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        data-slot="context-menu-sub-content"
        className={cn(
          "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 ring-foreground/5 bg-popover text-popover-foreground min-w-36 rounded-2xl p-1 shadow-2xl ring-1 duration-100 z-50 overflow-hidden",
          className
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn("bg-border/50 -mx-1 my-1 h-px", className)}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuSeparator,
}
