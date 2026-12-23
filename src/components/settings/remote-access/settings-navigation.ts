"use client"

import { createContext, createElement, useCallback, useContext } from "react"
import type { ReactNode } from "react"
import { useRouter } from "next/navigation"

/** Where the SpaceRing account is managed: its card heads Settings →
 *  System. */
export const SRN_ACCOUNT_SETTINGS_HREF = "/settings/system"

const SettingsNavigationContext = createContext<
  ((href: string) => void) | null
>(null)

export function SettingsNavigationProvider({
  onNavigate,
  children,
}: {
  onNavigate: (href: string) => void
  children: ReactNode
}) {
  return createElement(
    SettingsNavigationContext.Provider,
    { value: onNavigate },
    children
  )
}

function isWindowsRuntime(): boolean {
  if (typeof navigator === "undefined") return false
  const platform = navigator.platform.toLowerCase()
  const userAgent = navigator.userAgent.toLowerCase()
  return platform.includes("win") || userAgent.includes("windows")
}

/**
 * Goes to another page of the Settings window the way its nav does: the
 * query string (a remote workspace's `?remoteConnectionId=`) carries over,
 * and Windows takes a full load (as `settings-shell.tsx` does).
 */
export function useSettingsNavigate(): (href: string) => void {
  const router = useRouter()
  const modalNavigate = useContext(SettingsNavigationContext)
  return useCallback(
    (href: string) => {
      if (modalNavigate) {
        modalNavigate(href)
        return
      }
      if (typeof window === "undefined") return
      const search = window.location.search
      const target = search ? `${href}${search}` : href
      if (isWindowsRuntime()) {
        window.location.assign(target)
        return
      }
      router.push(target)
    },
    [modalNavigate, router]
  )
}
