// Opening one of the app's own pages in another window.
//
// In a browser the app opens some of its pages (settings, commit, push, the
// project launcher, …) as tabs of their own. Inside the relay Shell such a tab
// would be a top-level page on the relay's origin with no Shell around it: no
// tunnel for its live events, and to the Shell's service worker a second
// Shell competing for the one Host this browser may serve at a time. There the
// page replaces the app in the Shell's frame instead.

import { isNativeShell } from "../transport/detect"
import { isRelayEmbedded } from "./embedded"

const IN_PLACE_RETURN_PATH_KEY = "codeg_in_place_return_path"

const AUXILIARY_PATH_PREFIXES = [
  "/settings",
  "/commit",
  "/push",
  "/merge",
  "/import-sessions",
  "/stash",
  "/project-boot",
] as const

function normalizeAppPathname(pathname: string): string {
  const noHtml = pathname.replace(/\/index\.html$/, "").replace(/\.html$/, "")
  const trimmed = noHtml.replace(/\/+$/, "")
  return trimmed || "/"
}

/** Whether `pathname` is one of the auxiliary pages that normally open in a separate window/tab. */
export function isAuxiliaryAppPathname(pathname: string): boolean {
  const normalized = normalizeAppPathname(pathname)
  return AUXILIARY_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  )
}

function isSavableWorkspacePathname(pathname: string): boolean {
  const normalized = normalizeAppPathname(pathname)
  return (
    normalized !== "/" &&
    normalized !== "/login" &&
    !isAuxiliaryAppPathname(normalized)
  )
}

function rememberInPlaceReturnPath(destPath: string): void {
  if (typeof window === "undefined") return
  try {
    const dest = new URL(destPath, window.location.href)
    if (isAuxiliaryAppPathname(dest.pathname)) {
      if (isSavableWorkspacePathname(window.location.pathname)) {
        const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
        sessionStorage.setItem(IN_PLACE_RETURN_PATH_KEY, current)
      }
    } else {
      sessionStorage.removeItem(IN_PLACE_RETURN_PATH_KEY)
    }
  } catch {
    // Ignore storage or URL parsing errors
  }
}

/** Where in-place navigation goes; replaceable so tests can watch it (jsdom
 *  can neither navigate nor let `location.assign` be spied on). */
export const appNavigation = {
  assign(url: string): void {
    window.location.assign(url)
  },
}

/** Whether `path` (absolute, or relative to this page) is on this origin. */
export function isAppPath(path: string): boolean {
  try {
    return new URL(path, window.location.href).origin === window.location.origin
  } catch {
    return false
  }
}

/**
 * Whether app pages open in this frame rather than in a tab of their own:
 * inside the relay Shell, and inside the Codeg mobile app (one WebView: a
 * new window opens nothing on iOS, and replaces the page on Android).
 * Callers that must reserve a window before an await (popup blockers) ask
 * this first, since there is then nothing to reserve.
 */
export function opensAppPagesInPlace(): boolean {
  return isRelayEmbedded() || isNativeShell()
}

/**
 * Return from an auxiliary page that replaced the workspace in place inside
 * the relay Shell, restoring the saved workspace URL or `/workspace`.
 */
export function returnFromInPlaceAppPage(fallback = "/workspace"): void {
  let target = fallback
  if (typeof window !== "undefined") {
    try {
      const saved = sessionStorage.getItem(IN_PLACE_RETURN_PATH_KEY)
      sessionStorage.removeItem(IN_PLACE_RETURN_PATH_KEY)
      if (saved && isAppPath(saved)) {
        const parsed = new URL(saved, window.location.href)
        if (isSavableWorkspacePathname(parsed.pathname)) {
          target = `${parsed.pathname}${parsed.search}${parsed.hash}`
        }
      }
    } catch {
      // Fall back to /workspace
    }
  }
  appNavigation.assign(target)
}

/**
 * Open the app page at `path` in the window named `target` (a new tab for
 * `_blank`) — or, inside the relay Shell, in this frame. An address on another
 * origin is not an app page and always opens as asked.
 *
 * Returns the opened window where one was opened, `null` when navigating in
 * place or when the browser refused the popup.
 */
export function openAppPath(
  path: string,
  target = "_blank",
  features?: string
): Window | null {
  if (opensAppPagesInPlace() && isAppPath(path)) {
    rememberInPlaceReturnPath(path)
    appNavigation.assign(path)
    return null
  }
  return window.open(path, target, features)
}
