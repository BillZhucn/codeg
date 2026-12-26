"use client"

import { createContext, useContext } from "react"

/**
 * In-tree portal target overlaying a conversation's composer dock.
 *
 * Touch devices (iOS / Android) render their native text-selection Edit Menu
 * in an OS overlay layer above the webview, so a floating HTML bubble above
 * the selection is buried behind it. When a `ConversationShell` exposes this
 * slot, `SelectionActionBubble` renders its touch action bar here to
 * temporarily take over the composer dock — zero occlusion of transcript text,
 * selection handles, scroll button, or OS menu, and zero layout shift.
 *
 * Because the slot lives inside the same `ConversationShell` subtree as the
 * transcript (never `document.body`), inactive keep-alive tabs hide the bar
 * automatically via inherited `visibility: hidden` and `inert`.
 */
const SelectionActionDockContext = createContext<HTMLElement | null>(null)

export const SelectionActionDockProvider = SelectionActionDockContext.Provider

export function useSelectionActionDock(): HTMLElement | null {
  return useContext(SelectionActionDockContext)
}
