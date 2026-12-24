"use client"

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react"

export interface AuxTabRefreshBus {
  subscribe(tab: string, listener: () => void): () => void
  emit(tab: string): void
}

export function createAuxTabRefreshBus(): AuxTabRefreshBus {
  const listeners = new Map<string, Set<() => void>>()
  return {
    subscribe(tab, listener) {
      let set = listeners.get(tab)
      if (!set) {
        set = new Set()
        listeners.set(tab, set)
      }
      set.add(listener)
      return () => {
        const current = listeners.get(tab)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) {
          listeners.delete(tab)
        }
      }
    },
    emit(tab) {
      const set = listeners.get(tab)
      if (!set || set.size === 0) return
      for (const listener of [...set]) {
        listener()
      }
    },
  }
}

const AuxPanelRefreshContext = createContext<AuxTabRefreshBus | null>(null)

export function AuxPanelRefreshProvider({
  bus,
  children,
}: {
  bus: AuxTabRefreshBus
  children: ReactNode
}) {
  return (
    <AuxPanelRefreshContext.Provider value={bus}>
      {children}
    </AuxPanelRefreshContext.Provider>
  )
}

/**
 * Runs `onRefresh` whenever the user clicks (or taps on mobile) the already
 * selected aux-panel tab button for `tab`.
 *
 * `onRefresh` is read when the event fires, so callers may pass a fresh
 * closure on every render without resubscribing. Outside an
 * `AuxPanelRefreshProvider` (e.g. standalone unit tests) this is a no-op.
 */
export function useAuxTabRefresh(tab: string, onRefresh: () => void): void {
  const bus = useContext(AuxPanelRefreshContext)
  const onRefreshRef = useRef(onRefresh)
  useEffect(() => {
    onRefreshRef.current = onRefresh
  })
  useEffect(() => {
    if (!bus) return
    return bus.subscribe(tab, () => onRefreshRef.current())
  }, [bus, tab])
}
