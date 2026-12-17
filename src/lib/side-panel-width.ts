import { useSyncExternalStore } from "react"

export const SIDE_PANEL_WIDTH_STORAGE_KEY = "codeg.sidePanel.width"
export const DEFAULT_SIDE_PANEL_WIDTH = 576
export const MIN_SIDE_PANEL_WIDTH = 420
export const MAX_SIDE_PANEL_WIDTH = 1280
export const SIDE_PANEL_VIEWPORT_MARGIN = 32

let cachedWidth: number | null = null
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

function readStoredWidth(): number {
  if (typeof window === "undefined") return DEFAULT_SIDE_PANEL_WIDTH
  try {
    const raw = window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)
    if (!raw) return DEFAULT_SIDE_PANEL_WIDTH
    const parsed = Number(raw)
    return Number.isFinite(parsed)
      ? clampSidePanelWidth(parsed)
      : DEFAULT_SIDE_PANEL_WIDTH
  } catch {
    return DEFAULT_SIDE_PANEL_WIDTH
  }
}

function ensureLoaded(): number {
  if (cachedWidth === null) {
    cachedWidth = readStoredWidth()
  }
  return cachedWidth
}

function emitChange(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getServerSnapshot(): number {
  return DEFAULT_SIDE_PANEL_WIDTH
}

export function getSidePanelWidth(): number {
  return ensureLoaded()
}

export function useSidePanelWidth(): number {
  return useSyncExternalStore(subscribe, getSidePanelWidth, getServerSnapshot)
}

export function setSidePanelWidth(
  width: number,
  options?: { persist?: boolean }
): number {
  const prev = ensureLoaded()
  const next = clampSidePanelWidth(width)
  cachedWidth = next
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
  const prev = ensureLoaded()
  const next = DEFAULT_SIDE_PANEL_WIDTH
  cachedWidth = next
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
  cachedWidth = null
  listeners.clear()
}
