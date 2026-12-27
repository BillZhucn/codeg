"use client"

import { useEffect, useSyncExternalStore, type SVGProps } from "react"
import { AppWindow, FileCode2, SquareTerminal } from "lucide-react"

import { VSCodeIcon } from "@/components/vscode-icon"
import { listExternalOpenApps } from "@/lib/api"
import type { DetectedExternalApp } from "@/lib/types"
import { cn } from "@/lib/utils"

export const DEFAULT_APP_TARGET_ID = "default-app"
const PREFERRED_OPEN_APP_KEY = "codeg:preferred-open-app:v1"

let cachedApps: DetectedExternalApp[] | null = null
let fetchPromise: Promise<DetectedExternalApp[]> | null = null
let preferredAppIdCache: string | null | undefined = undefined
const storeListeners = new Set<() => void>()

function emitStore(): void {
  for (const listener of [...storeListeners]) listener()
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

function readPreferredAppId(): string | null {
  if (preferredAppIdCache !== undefined) return preferredAppIdCache
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(PREFERRED_OPEN_APP_KEY)
    preferredAppIdCache = raw && raw.trim() ? raw.trim() : null
  } catch {
    preferredAppIdCache = null
  }
  return preferredAppIdCache
}

export function setPreferredExternalOpenAppId(appId: string): void {
  const normalized = appId.trim()
  if (!normalized) return
  preferredAppIdCache = normalized
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PREFERRED_OPEN_APP_KEY, normalized)
    } catch {
      // Ignore storage quota / private-mode write failures.
    }
  }
  emitStore()
}

function ensureAppsLoaded(force = false): void {
  if (!force && (cachedApps !== null || fetchPromise !== null)) return
  if (typeof listExternalOpenApps !== "function") {
    cachedApps = []
    emitStore()
    return
  }
  const promise = listExternalOpenApps(force)
    .then((apps) => {
      cachedApps = Array.isArray(apps) ? apps : []
      emitStore()
      return cachedApps
    })
    // A transient error is not a successful scan with no installed apps.
    // Keep any good result and let the next menu open retry a failed load.
    .catch(() => cachedApps ?? [])
    .finally(() => {
      if (fetchPromise === promise) {
        fetchPromise = null
      }
    })
  fetchPromise = promise
}

const EMPTY_APPS: readonly DetectedExternalApp[] = []

export function useExternalOpenApps(enabled: boolean): {
  apps: readonly DetectedExternalApp[]
  preferredAppId: string | null
  retryIfNeeded: () => void
  refresh: () => void
} {
  useEffect(() => {
    if (!enabled) return
    ensureAppsLoaded(false)
  }, [enabled])

  const apps = useSyncExternalStore(
    subscribeStore,
    () => (enabled ? (cachedApps ?? EMPTY_APPS) : EMPTY_APPS),
    () => EMPTY_APPS
  )
  const preferredAppId = useSyncExternalStore(
    subscribeStore,
    readPreferredAppId,
    () => null
  )

  return {
    apps,
    preferredAppId,
    retryIfNeeded: () => {
      if (enabled) ensureAppsLoaded()
    },
    refresh: () => {
      if (enabled) ensureAppsLoaded(true)
    },
  }
}

/** Tests only. */
export function resetExternalOpenAppsForTests(
  seedApps: DetectedExternalApp[] | null = null
): void {
  cachedApps = seedApps
  fetchPromise = null
  preferredAppIdCache = undefined
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PREFERRED_OPEN_APP_KEY)
    } catch {
      // Ignore
    }
  }
  emitStore()
}

const JETBRAINS_BADGE: Record<string, { letters: string; accent: string }> = {
  rustrover: { letters: "RR", accent: "#f97316" },
  idea: { letters: "IJ", accent: "#3b82f6" },
  webstorm: { letters: "WS", accent: "#06b6d4" },
  pycharm: { letters: "PC", accent: "#22c55e" },
  goland: { letters: "GO", accent: "#a855f7" },
}

export function ExternalAppIcon({
  appId,
  className,
  ...props
}: SVGProps<SVGSVGElement> & { appId: string }) {
  const sizeClass = cn("h-4 w-4 shrink-0", className)

  if (appId === "vscode") {
    return <VSCodeIcon className={sizeClass} {...props} />
  }
  if (appId === "vscode-insiders") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <path
          fill="#14b8a6"
          d="M11.5 11.19V4.8L7.3 7.99M1.17 6.07a.6.6 0 0 1-.01-.81L2 4.48c.14-.13.48-.18.73 0l2.39 1.83 5.55-5.09c.22-.22.61-.32 1.05-.08l2.8 1.34c.25.15.49.38.49.81v9.49c0 .28-.2.58-.42.7l-3.08 1.48c-.22.09-.64 0-.79-.14L5.11 9.69l-2.38 1.83c-.27.18-.6.13-.74 0l-.84-.77c-.22-.23-.2-.61.04-.84l2.1-1.9"
        />
      </svg>
    )
  }
  if (appId === "cursor") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <rect
          x="1.25"
          y="1.25"
          width="13.5"
          height="13.5"
          rx="3.5"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeOpacity="0.45"
          strokeWidth="1.2"
        />
        <path
          d="M4.8 11.2L11.2 4.8M6.4 4.8h4.8v4.8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (appId === "windsurf") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <path
          d="M2 10.5c2.2-3.5 4.8-3.5 6.5-1.2 1.5 2 3.6 1.8 5.5-1.8"
          stroke="#06b6d4"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M2 6.8c2.2-2.8 4.6-2.8 6.3-.9"
          stroke="#38bdf8"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (appId === "antigravity") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <path
          d="M8 2.2L13.2 13H10.8L9.7 10.5H6.3L5.2 13H2.8L8 2.2Zm0 3.4L7 8.5h2L8 5.6Z"
          fill="#60a5fa"
        />
      </svg>
    )
  }
  if (appId === "zed") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <rect
          x="1.25"
          y="1.25"
          width="13.5"
          height="13.5"
          rx="3.5"
          fill="#14b8a6"
          fillOpacity="0.14"
          stroke="#2dd4bf"
          strokeOpacity="0.6"
          strokeWidth="1.2"
        />
        <path
          d="M4.8 5.2h6.4l-6.4 5.6h6.4"
          stroke="#2dd4bf"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (appId === "trae") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <rect
          x="1.5"
          y="1.5"
          width="13"
          height="13"
          rx="3.5"
          fill="#10b981"
          fillOpacity="0.16"
          stroke="#34d399"
          strokeOpacity="0.65"
          strokeWidth="1.2"
        />
        <path
          d="M4.8 5.3h6.4M8 5.3v6"
          stroke="#34d399"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (appId === "sublime") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <path
          d="M12.5 3.2L3.5 6v2.2l9-2.8V3.2Zm-9 4.9l9 2.8V8.7l-9-2.8v2.2Zm9 1.9l-9 2.8V15l9-2.8V10Z"
          fill="#f59e0b"
        />
      </svg>
    )
  }
  if (appId in JETBRAINS_BADGE) {
    const jb = JETBRAINS_BADGE[appId]
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={sizeClass}
        {...props}
      >
        <rect
          x="1.25"
          y="1.25"
          width="13.5"
          height="13.5"
          rx="3"
          fill="#18181b"
          stroke={jb.accent}
          strokeWidth="1.3"
        />
        <text
          x="8"
          y="10.8"
          textAnchor="middle"
          fill="#f8fafc"
          fontSize="6.8"
          fontWeight="700"
          fontFamily="system-ui, sans-serif"
        >
          {jb.letters}
        </text>
      </svg>
    )
  }
  if (appId === DEFAULT_APP_TARGET_ID) {
    return <AppWindow className={sizeClass} />
  }
  if (
    appId === "wt" ||
    appId === "pwsh" ||
    appId === "powershell" ||
    appId === "iterm2" ||
    appId === "ghostty" ||
    appId === "warp" ||
    appId === "terminal-app" ||
    appId === "gnome-terminal" ||
    appId === "konsole" ||
    appId === "kitty" ||
    appId === "alacritty" ||
    appId === "wezterm"
  ) {
    return <SquareTerminal className={sizeClass} />
  }
  return <FileCode2 className={sizeClass} />
}
