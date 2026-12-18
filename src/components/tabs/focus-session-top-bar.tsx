"use client"

import { useCallback } from "react"
import { Maximize2, Minimize2, PanelTop, SquarePen } from "lucide-react"
import { useTranslations } from "next-intl"
import { ConversationDetailHeader } from "@/components/conversations/conversation-detail-header"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  useWorkspaceActions,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import type { ConversationStatus } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useSessionViewModeStore } from "@/stores/session-view-mode-store"
import { useVisibleConversationTabs } from "@/stores/tab-store"

const TOP_BAR_ICON_BTN =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"

export function FocusSessionTopBar({
  maximizeControl = false,
}: {
  maximizeControl?: boolean
}) {
  const t = useTranslations("Folder.conversationCard")
  const { mode, conversationMaximized } = useWorkspaceView()
  const { toggleConversationMaximized } = useWorkspaceActions()
  const isMobile = useIsMobile()
  const showMaximize = maximizeControl && mode === "fusion" && !isMobile
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const tabs = useVisibleConversationTabs()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const { activeFolder } = useActiveFolder()
  const { openNewConversationTab, openChatModeTab } = useTabActions()
  const { openConversations } = useWorkbenchRoute()
  const setSessionViewMode = useSessionViewModeStore((s) => s.setMode)

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const activeTabFolder = activeTab
    ? allFolders.find((f) => f.id === activeTab.folderId)
    : undefined

  const handleSwitchToTabs = useCallback(
    () => setSessionViewMode("tabs"),
    [setSessionViewMode]
  )

  const handleNewConversation = useCallback(() => {
    openConversations()
    if (activeTab) {
      if (activeTab.isChat || activeTabFolder?.kind === "chat") {
        openChatModeTab()
        return
      }
      if (activeTabFolder) {
        openNewConversationTab(
          activeTabFolder.id,
          activeTab.workingDir ?? activeTabFolder.path,
          { inheritFromActive: true }
        )
        return
      }
    }
    if (activeFolder && activeFolder.kind !== "chat") {
      openNewConversationTab(activeFolder.id, activeFolder.path)
      return
    }
    openChatModeTab()
  }, [
    activeFolder,
    activeTab,
    activeTabFolder,
    openChatModeTab,
    openConversations,
    openNewConversationTab,
  ])

  const maximizeButton = showMaximize ? (
    <button
      type="button"
      onClick={toggleConversationMaximized}
      className={cn(TOP_BAR_ICON_BTN, conversationMaximized && "text-primary")}
      aria-label={conversationMaximized ? t("restore") : t("maximize")}
      aria-pressed={conversationMaximized}
      title={conversationMaximized ? t("restore") : t("maximize")}
    >
      {conversationMaximized ? (
        <Minimize2 className="h-3.5 w-3.5" />
      ) : (
        <Maximize2 className="h-3.5 w-3.5" />
      )}
    </button>
  ) : null

  const newConversationButton = (
    <button
      type="button"
      onClick={handleNewConversation}
      className={TOP_BAR_ICON_BTN}
      aria-label={t("newConversation")}
      title={t("newConversation")}
    >
      <SquarePen className="h-3.5 w-3.5" />
    </button>
  )

  const switchToTabsButton = (
    <button
      type="button"
      onClick={handleSwitchToTabs}
      className={TOP_BAR_ICON_BTN}
      aria-label={t("switchToTabsMode")}
      title={t("switchToTabsMode")}
    >
      <PanelTop className="h-3.5 w-3.5" />
    </button>
  )

  if (!activeTab) {
    return (
      <div
        data-tauri-drag-region
        className="flex h-full min-w-0 flex-1 items-center gap-0.5 px-3"
      >
        <div data-tauri-drag-region className="h-full min-w-10 flex-1" />
        {(tabsFollowFolder || activeFolder != null) && newConversationButton}
        {switchToTabsButton}
        {maximizeButton}
      </div>
    )
  }

  return (
    <ConversationDetailHeader
      tabId={activeTab.id}
      conversationId={activeTab.conversationId}
      runtimeConversationId={activeTab.runtimeConversationId ?? null}
      folderId={activeTab.folderId}
      folderPath={activeTabFolder?.path}
      title={activeTab.title}
      status={activeTab.status as ConversationStatus | undefined}
      embeddedInTopBar
      isFocusSessionMode
      onToggleSessionViewMode={handleSwitchToTabs}
      beforeMenuActions={
        <>
          {newConversationButton}
          {switchToTabsButton}
        </>
      }
      afterMenuActions={maximizeButton}
    />
  )
}
