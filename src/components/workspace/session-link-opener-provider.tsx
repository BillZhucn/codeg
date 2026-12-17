"use client"

import type { ReactNode } from "react"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { useSessionLinkOpener } from "@/hooks/use-session-link-opener"

/**
 * Provides the workspace session link opener (`codeg://session/<id>`) to all
 * transcript and UI surfaces inside the workbench shell.
 */
export function SessionLinkOpenerProvider({
  children,
}: {
  children: ReactNode
}) {
  const openSession = useSessionLinkOpener()
  return (
    <SessionLinkOpenerContext.Provider value={openSession}>
      {children}
    </SessionLinkOpenerContext.Provider>
  )
}
