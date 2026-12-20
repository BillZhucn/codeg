"use client"

import * as React from "react"

const holdsByTabId = new Map<string, Set<symbol>>()

const TabHibernationHoldContext = React.createContext<string | null>(null)

export function acquireTabHibernationHold(tabId: string): () => void {
  const token = Symbol()
  let tokens = holdsByTabId.get(tabId)
  if (!tokens) {
    tokens = new Set<symbol>()
    holdsByTabId.set(tabId, tokens)
  }
  tokens.add(token)

  let released = false
  return () => {
    if (released) return
    released = true
    const current = holdsByTabId.get(tabId)
    if (!current) return
    current.delete(token)
    if (current.size === 0) {
      holdsByTabId.delete(tabId)
    }
  }
}

export function hasTabHibernationHold(tabId: string): boolean {
  return (holdsByTabId.get(tabId)?.size ?? 0) > 0
}

export function clearTabHibernationHolds(tabId?: string): void {
  if (tabId === undefined) {
    holdsByTabId.clear()
    return
  }
  holdsByTabId.delete(tabId)
}

export function TabHibernationHoldProvider({
  tabId,
  children,
}: {
  tabId: string | null
  children: React.ReactNode
}) {
  return (
    <TabHibernationHoldContext.Provider value={tabId}>
      {children}
    </TabHibernationHoldContext.Provider>
  )
}

export function useTabHibernationHold(active: boolean): void {
  const tabId = React.useContext(TabHibernationHoldContext)
  React.useLayoutEffect(() => {
    if (!tabId || !active) return
    return acquireTabHibernationHold(tabId)
  }, [tabId, active])
}
