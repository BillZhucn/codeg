import { useSyncExternalStore } from "react"

export const SIDE_PANEL_WIDTH_STORAGE_KEY = "codeg.sidePanel.width"
// Minimum automatic reading width. Manual resizing can go narrower.
export const DEFAULT_SIDE_PANEL_WIDTH = 576
const MAX_AUTO_WIDTH = 960
export const MIN_SIDE_PANEL_WIDTH = 420
export const MAX_SIDE_PANEL_WIDTH = 1280
export const SIDE_PANEL_VIEWPORT_MARGIN = 32

// Keep the preference separate from what fits right now. Shrinking the
// window must not lose the user's width, even on the first read from storage.
// undefined = not read yet, null = follow the window.
let preferredWidth: number | null | undefined
const listeners = new Set<() => void>()

export function clampSidePanelWidth(
  width: number,
  viewportWidth?: number
): number {
  const rawViewport =
    viewportWidth ??
    (typeof window !== "undefined" ? window.innerWidth : MAX_SIDE_PANEL_WIDTH)
  const effectiveViewport =
    Number.isFinite(rawViewport) && rawViewport > 0
      ? rawViewport
      : MAX_SIDE_PANEL_WIDTH
  const viewportCap = Math.max(
    MIN_SIDE_PANEL_WIDTH,
    Math.min(
      MAX_SIDE_PANEL_WIDTH,
      effectiveViewport - SIDE_PANEL_VIEWPORT_MARGIN
    )
  )
  const normalized = Number.isFinite(width)
    ? Math.round(width)
    : DEFAULT_SIDE_PANEL_WIDTH
  return Math.min(viewportCap, Math.max(MIN_SIDE_PANEL_WIDTH, normalized))
}

function readStoredWidth(): number | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function emitChange(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("resize", emitChange)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener("resize", emitChange)
  }
}

const inactive = () => () => {}

function getServerSnapshot(): number {
  return DEFAULT_SIDE_PANEL_WIDTH
}

export function getSidePanelWidth(): number {
  if (typeof window === "undefined") return DEFAULT_SIDE_PANEL_WIDTH
  if (preferredWidth === undefined) preferredWidth = readStoredWidth()
  // Leave part of the list visible while giving prose and diffs more room.
  const auto = Math.min(
    MAX_AUTO_WIDTH,
    Math.max(DEFAULT_SIDE_PANEL_WIDTH, window.innerWidth * 0.54)
  )
  return clampSidePanelWidth(preferredWidth ?? auto)
}

export function useSidePanelWidth(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribe : inactive,
    getSidePanelWidth,
    getServerSnapshot
  )
}

export function setSidePanelWidth(
  width: number,
  options?: { persist?: boolean }
): number {
  const prev = getSidePanelWidth()
  const next = clampSidePanelWidth(width)
  preferredWidth = next
  if (options?.persist && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SIDE_PANEL_WIDTH_STORAGE_KEY, String(next))
    } catch {
      // ignore storage quota errors
    }
  }
  if (prev !== next) {
    emitChange()
  }
  return next
}

export function resetSidePanelWidth(): number {
  const prev = getSidePanelWidth()
  preferredWidth = null
  const next = getSidePanelWidth()
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(SIDE_PANEL_WIDTH_STORAGE_KEY)
    } catch {
      // ignore storage errors
    }
  }
  if (prev !== next) {
    emitChange()
  }
  return next
}

/** Test-only: clear cached width and listeners between Vitest runs. */
export function __resetSidePanelWidthStoreForTests(): void {
  preferredWidth = undefined
  window.removeEventListener("resize", emitChange)
  listeners.clear()
}
