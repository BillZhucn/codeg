"use client"

import { lazy, Suspense, useEffect, useSyncExternalStore } from "react"
import {
  getSettingsModalState,
  registerSettingsModalHost,
  subscribeSettingsModal,
} from "@/lib/settings-modal"
import { isDesktop } from "@/lib/transport"

const SettingsModalDialog = lazy(() =>
  import("./settings-modal-dialog").then((m) => ({
    default: m.SettingsModalDialog,
  }))
)

export function SettingsModalHost() {
  const state = useSyncExternalStore(
    subscribeSettingsModal,
    getSettingsModalState,
    getSettingsModalState
  )

  useEffect(() => {
    if (isDesktop()) return
    return registerSettingsModalHost()
  }, [])

  if (isDesktop() || state.requestId === 0) return null

  return (
    <Suspense fallback={null}>
      <SettingsModalDialog state={state} />
    </Suspense>
  )
}
