"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Columns2, Link2, Unlink } from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { useAttachAskConversation } from "@/components/conversations/use-attach-ask-conversation"
import { useDetachAskConversation } from "@/components/conversations/use-detach-ask-conversation"
import {
  OverlayHostHiddenProvider,
  useOverlayHostHidden,
} from "@/components/ui/overlay-host-hidden"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useTabStore } from "@/contexts/tab-context"
import {
  useWorkspaceActions,
  useWorkspaceFileTabs,
  type AskWorkspaceTab,
  type FileWorkspaceTab,
} from "@/contexts/workspace-context"
import { useLinkedConversations } from "@/hooks/use-ask-conversations"
import { formatConversationTitle } from "@/lib/conversation-title"
import type { ConversationStatus } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
import { useConversationUncheckedStore } from "@/stores/conversation-unchecked-store"

const LIVE_SURFACE_SOURCE = "file-ask-tabs"

/** Narrow predicate for docked ask/check conversation tabs in the file pane. */
export function isAskWorkspaceTab(
  tab: FileWorkspaceTab
): tab is AskWorkspaceTab {
  return tab.kind === "ask"
}

/**
 * Maintain a stable mount order for open docked ask tabs so reordering tabs
 * or switching back to hidden ask tabs never remounts live surfaces.
 */
export function nextKeptAskTabs(
  prev: readonly string[],
  activeId: string | null,
  openIds: ReadonlySet<string>
): readonly string[] {
  const kept = prev.filter((id) => openIds.has(id))
  if (activeId !== null && openIds.has(activeId) && !kept.includes(activeId)) {
    kept.push(activeId)
  }
  return sameIds(kept, prev) ? prev : kept
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

export function KeptAskTabs() {
  const {
    activeFileTab,
    fileTabs: visibleFileTabs,
    allFileTabs,
  } = useWorkspaceFileTabs()
  const hostHidden = useOverlayHostHidden()
  const { registerLiveSurfaceKeys, setActiveKey } = useAcpActions()
  const fileTabs = allFileTabs ?? visibleFileTabs
  const activeId =
    !hostHidden && activeFileTab && isAskWorkspaceTab(activeFileTab)
      ? activeFileTab.id
      : null
  const askTabs = useMemo(() => {
    const map = new Map<string, AskWorkspaceTab>()
    for (const tab of fileTabs) {
      if (isAskWorkspaceTab(tab)) map.set(tab.id, tab)
    }
    return map
  }, [fileTabs])

  const [kept, setKept] = useState<readonly string[]>([])
  const next = nextKeptAskTabs(kept, activeId, new Set(askTabs.keys()))
  if (next !== kept) setKept(next)

  const liveKeysSig = next
    .map((id) => {
      const tab = askTabs.get(id)
      return tab ? `file-ask-${tab.ask.conversationId}` : ""
    })
    .filter(Boolean)
    .join("\u0000")

  const activeContextKey = activeId
    ? (() => {
        const tab = askTabs.get(activeId)
        return tab ? `file-ask-${tab.ask.conversationId}` : null
      })()
    : null

  const activeAskConversationId = activeId
    ? (askTabs.get(activeId)?.ask.conversationId ?? null)
    : null

  useEffect(() => {
    useConversationUncheckedStore
      .getState()
      .setDockedAskConversationId(activeAskConversationId)
    return () => {
      useConversationUncheckedStore.getState().setDockedAskConversationId(null)
    }
  }, [activeAskConversationId])

  useEffect(() => {
    const keys = new Set(liveKeysSig ? liveKeysSig.split("\u0000") : [])
    registerLiveSurfaceKeys(LIVE_SURFACE_SOURCE, keys)
    return () => {
      registerLiveSurfaceKeys(LIVE_SURFACE_SOURCE, new Set())
    }
  }, [liveKeysSig, registerLiveSurfaceKeys])

  const restoreTimerRef = useRef<number | null>(null)
  const activeContextKeyRef = useRef<string | null>(null)
  useEffect(() => {
    activeContextKeyRef.current = activeContextKey
    if (!activeContextKey) return
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current)
      restoreTimerRef.current = null
    }
    return () => {
      activeContextKeyRef.current = null
      restoreTimerRef.current = window.setTimeout(() => {
        restoreTimerRef.current = null
        const activeTabId = useTabStore.getState().activeTabId
        if (
          activeTabId &&
          activeContextKeyRef.current == null &&
          useAskConversationDrawerStore.getState().target == null
        ) {
          setActiveKey(activeTabId)
        }
      }, 0)
    }
  }, [activeContextKey, setActiveKey])

  return (
    <>
      {next.map((id) => {
        const tab = askTabs.get(id)
        if (!tab) return null
        return <KeptAskTabView key={id} tab={tab} shown={id === activeId} />
      })}
    </>
  )
}

const KeptAskTabView = memo(function KeptAskTabView({
  tab,
  shown,
}: {
  tab: AskWorkspaceTab
  shown: boolean
}) {
  const t = useTranslations("Folder.askConversations")
  const tCheck = useTranslations("Folder.checkConversations")
  const { closeFileTab } = useWorkspaceActions()
  const detach = useDetachAskConversation()
  const attach = useAttachAskConversation()

  const {
    kind,
    conversationId,
    parentConversationId,
    agentType,
    folderId,
    workingDir,
  } = tab.ask
  const contextKey = `file-ask-${conversationId}`

  const asks = useLinkedConversations(parentConversationId, kind)
  const listed = asks?.find((row) => row.id === conversationId)
  const unlinked = useAppWorkspaceStore(
    (s) => s.conversations.find((row) => row.id === conversationId) ?? null
  )
  const summary = listed ?? unlinked ?? null
  const status = summary?.status as ConversationStatus | undefined
  const title = formatConversationTitle(summary?.title || tab.title)
  const runFolderId = summary?.folder_id ?? folderId

  const draftTarget = useMemo(
    () => ({
      kind: "folder" as const,
      folderId: runFolderId,
      workingDir: workingDir ?? "",
    }),
    [runFolderId, workingDir]
  )
  const folderPickerOverride = useMemo(
    () => ({
      folderId: runFolderId,
      editable: false,
      onSelectFolder: () => {},
      onSelectChatMode: () => {},
    }),
    [runFolderId]
  )

  const handleOpenInSplitTab = useCallback(() => {
    const { openTab, splitTab } = useTabStore.getState()
    openTab(runFolderId, conversationId, agentType, true, title || undefined)
    const openedTabId = useTabStore.getState().activeTabId
    if (openedTabId) {
      splitTab(openedTabId, "right", { move: true })
    }
    closeFileTab(tab.id, { allScopes: true })
  }, [agentType, closeFileTab, conversationId, runFolderId, tab.id, title])

  return (
    <div
      className={cn(
        "absolute inset-0 flex min-h-0 flex-col",
        !shown && "conversation-tab-hidden invisible"
      )}
      aria-hidden={!shown || undefined}
      inert={!shown || undefined}
    >
      <OverlayHostHiddenProvider hidden={!shown}>
        <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border/50 px-3">
          <AgentIcon agentType={agentType} className="size-4 shrink-0" />
          {status && (
            <ConversationStatusDot
              status={status}
              size="sm"
              className={cn(
                status === "in_progress" && "motion-safe:animate-pulse"
              )}
            />
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">
            {title || (kind === "check" ? tCheck("untitled") : t("untitled"))}
          </span>
          <button
            type="button"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
            aria-label={t("openInSplitTab")}
            title={t("openInSplitTab")}
            onClick={handleOpenInSplitTab}
          >
            <Columns2 className="size-4" />
          </button>
          {listed && (
            <button
              type="button"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              aria-label={t("convertToRegular")}
              title={t("convertToRegular")}
              onClick={() => void detach(listed.id)}
            >
              <Unlink className="size-4" />
            </button>
          )}
          {!listed &&
            unlinked &&
            parentConversationId != null &&
            kind === "ask" && (
              <button
                type="button"
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                aria-label={t("relinkToParent")}
                title={t("relinkToParent")}
                onClick={() =>
                  void attach(conversationId, parentConversationId)
                }
              >
                <Link2 className="size-4" />
              </button>
            )}
        </div>
        <CanvasConversationSurface
          contextKey={contextKey}
          conversationId={conversationId}
          agentType={agentType}
          draftTarget={draftTarget}
          folderPickerOverride={folderPickerOverride}
          checksOpenInDrawer
          isActive={shown}
          className="min-h-0 flex-1"
        />
      </OverlayHostHiddenProvider>
    </div>
  )
})
