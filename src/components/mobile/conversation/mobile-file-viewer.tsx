"use client"

import { useEffect, useState } from "react"

import { FileWorkspaceHeader } from "@/components/files/file-workspace-header"
import { FileWorkspacePanel } from "@/components/files/file-workspace-panel"
import {
  useWorkspaceActions,
  useWorkspaceFileTabs,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"

import { MobileTopBar } from "../mobile-top-bar"

/**
 * Whether the file viewer is up: the workspace's file pane is the active one
 * and has a tab to show, over a pushed screen (a tab root opens no files).
 * The pane swap is no navigation, so while it is up it holds one history
 * entry for back to take, which goes to the conversation pane again. Called
 * once, by the shell, which also hides what the viewer covers; `place` is
 * the address of what is on screen.
 */
export function useMobileFileViewerOpen(
  enabled: boolean,
  place: string
): boolean {
  const { mode, activePane } = useWorkspaceView()
  const { activateConversationPane } = useWorkspaceActions()
  const [settledPlace, setSettledPlace] = useState(place)
  const open =
    enabled &&
    settledPlace === place &&
    mode === "fusion" &&
    activePane === "files"
  useHistoryBackDismiss(open, activateConversationPane)
  // A tab root opens no files: disarm any background `activePane === "files"`
  // (e.g. an office auto-preview while on the conversation list) at once so
  // entering a conversation never inherits an armed file viewer.
  useEffect(() => {
    if (!enabled && activePane === "files") activateConversationPane()
  }, [enabled, activePane, activateConversationPane])
  // Another place on the address (a row beside the list, a tab on the
  // rail) with a file up: the file goes — it was the last screen's. The
  // entry it held is left for back to step over.
  useEffect(() => {
    if (settledPlace === place) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- holds open=false across the place transition render until activateConversationPane commits
    setSettledPlace(place)
    if (activePane === "files") activateConversationPane()
  }, [place, settledPlace, activePane, activateConversationPane])
  return open
}

/**
 * Where a file or a diff opens on the phone — from a link in a conversation,
 * the file tree, a change in "files & changes": the desktop's file column
 * (its header and panel, as the workspace's own small-screen layout shows
 * them), over the screen it was opened from. Back (the gesture, or ←) puts
 * that screen on top again; the file tabs stay open behind it.
 */
export function MobileFileViewer({ open }: { open: boolean }) {
  const { activeFileTab } = useWorkspaceFileTabs()
  if (!open) return null
  return (
    <section className="absolute inset-0 z-10 flex flex-col bg-background pb-[max(var(--safe-bottom),var(--kb-inset,0px))]">
      <MobileTopBar
        title={activeFileTab?.title ?? ""}
        // Through history, so the entry above goes with the pane.
        onBack={() => window.history.back()}
      />
      <FileWorkspaceHeader />
      <div className="min-h-0 flex-1 overflow-hidden">
        <FileWorkspacePanel />
      </div>
    </section>
  )
}
