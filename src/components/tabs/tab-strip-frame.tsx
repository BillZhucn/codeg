import type { ReactNode } from "react"
import { isDesktop } from "@/lib/platform"

/**
 * Keep native dragging outside Motion's reorder tree and scroll viewport.
 * The first ~5px on Windows resize the window. At 100% the 12px band leaves
 * ~7px for moving it and ends where the centered 16px close icons begin.
 * Tools start higher, so they sit above the band. Keep the whole frame a
 * single drop target, including when the pointer lands on the band.
 */
export function TabStripFrame({
  children,
  groupId,
}: {
  children: ReactNode
  groupId?: string
}) {
  return (
    <div
      className="relative isolate flex h-full min-w-0 flex-1"
      data-conv-group-strip={groupId}
    >
      {children}
      {isDesktop() && (
        <div
          aria-hidden
          data-tauri-drag-region
          data-tab-window-drag
          className="absolute inset-x-0 top-0 z-20 h-3"
        />
      )}
    </div>
  )
}

export function TabStripTools({
  children,
  lastTabActive,
  divider = false,
}: {
  children: ReactNode
  lastTabActive: boolean
  divider?: boolean
}) {
  return (
    <div
      data-tauri-drag-region="deep"
      data-adjacent-active={lastTabActive ? "after" : undefined}
      className={`relative z-30 flex h-full flex-1 items-stretch ws-strip-line${divider ? " tab-strip-tail" : ""}`}
    >
      {children}
    </div>
  )
}
