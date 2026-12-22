"use client"

import { useCallback, useMemo } from "react"
import { Maximize2, Minimize2, PanelTop, SquarePen, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { ConversationDetailHeader } from "@/components/conversations/conversation-detail-header"
import { ConversationTopBarOpenFilesPopover } from "@/components/files/file-workspace-tab-bar"
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  useWorkspaceActions,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { leafIds } from "@/lib/tab-group-layout"
import { cn } from "@/lib/utils"
import type { ConversationStatus } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useSessionViewModeStore } from "@/stores/session-view-mode-store"
import {
  groupOfTab,
  useVisibleConversationLayout,
  useVisibleConversationTabs,
} from "@/stores/tab-store"

const TOP_BAR_ICON_BTN =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"

export function FocusSessionTopBar({
  groupId,
  maximizeControl = false,
}: {
  /** Split-group header: track only this group's selected tab and target its
   *  new/split actions at the group. Omitted = unsplit single top bar. */
  groupId?: string
  maximizeControl?: boolean
}) {
  const t = useTranslations("Folder.conversationCard")
  const tConv = useTranslations("Folder.conversation")
  const tTabs = useTranslations("Folder.tabs")
  const { mode, conversationMaximized } = useWorkspaceView()
  const { toggleConversationMaximized } = useWorkspaceActions()
  const isMobile = useIsMobile()
  const showMaximize = maximizeControl && mode === "fusion" && !isMobile
  const showOpenFilesPopover =
    maximizeControl &&
    !isMobile &&
    (mode === "conversation" || conversationMaximized)
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const tabs = useVisibleConversationTabs()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const groupOf = useTabStore((s) => s.groupOf)
  const groupLayout = useTabStore((s) => s.groupLayout)
  const groupSelection = useTabStore((s) => s.groupSelection)
  const visibleLayout = useVisibleConversationLayout()
  const orderedLeaves = useMemo(() => leafIds(visibleLayout), [visibleLayout])
  const isSplit = orderedLeaves.length > 1
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const { activeFolder } = useActiveFolder()
  const {
    openNewConversationTab,
    openChatModeTab,
    switchTab,
    closeTab,
    dissolveGroup,
    unsplitAll,
    toggleGroupOrientation,
  } = useTabActions()
  const { openConversations } = useWorkbenchRoute()
  const setSessionViewMode = useSessionViewModeStore((s) => s.setMode)

  const groupTabs = useMemo(
    () =>
      groupId == null
        ? tabs
        : tabs.filter(
            (tab) => groupOfTab(groupOf, groupLayout, tab.id) === groupId
          ),
    [groupId, groupLayout, groupOf, tabs]
  )

  const displayTab =
    groupId == null
      ? (tabs.find((tab) => tab.id === activeTabId) ?? null)
      : (groupTabs.find((tab) => tab.id === groupSelection[groupId]) ??
        groupTabs[0] ??
        null)
  const displayTabFolder = displayTab
    ? allFolders.find((f) => f.id === displayTab.folderId)
    : undefined
  const isFocusedGroup = groupId == null || displayTab?.id === activeTabId
  const showSwitchToTabsButton = groupId == null || maximizeControl

  const handleSwitchToTabs = useCallback(
    () => setSessionViewMode("tabs"),
    [setSessionViewMode]
  )

  const handleFocusGroup = useCallback(() => {
    if (groupId == null || !displayTab) return
    const currentActiveId =
      typeof useTabStore.getState === "function"
        ? useTabStore.getState().activeTabId
        : activeTabId
    if (displayTab.id !== currentActiveId) {
      switchTab(displayTab.id)
    }
  }, [activeTabId, displayTab, groupId, switchTab])

  const handleNewConversation = useCallback(() => {
    openConversations()
    const groupOptions = groupId != null ? { targetGroup: groupId } : undefined
    if (displayTab) {
      if (displayTab.isChat || displayTabFolder?.kind === "chat") {
        openChatModeTab(groupOptions)
        return
      }
      if (displayTabFolder) {
        openNewConversationTab(
          displayTabFolder.id,
          displayTab.workingDir ?? displayTabFolder.path,
          groupOptions
            ? { inheritFromActive: true, ...groupOptions }
            : { inheritFromActive: true }
        )
        return
      }
    }
    if (activeFolder && activeFolder.kind !== "chat") {
      openNewConversationTab(activeFolder.id, activeFolder.path, groupOptions)
      return
    }
    openChatModeTab(groupOptions)
  }, [
    activeFolder,
    displayTab,
    displayTabFolder,
    groupId,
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

  const splitCloseButton =
    groupId != null && isSplit ? (
      <button
        type="button"
        onClick={() => {
          if (groupTabs.length <= 1 && displayTab) {
            closeTab(displayTab.id)
          } else {
            dissolveGroup(groupId)
          }
        }}
        className={TOP_BAR_ICON_BTN}
        aria-label={
          groupTabs.length <= 1 && displayTab
            ? tConv("closeConversation")
            : tTabs("unsplit")
        }
        title={
          groupTabs.length <= 1 && displayTab
            ? tConv("closeConversation")
            : tTabs("unsplit")
        }
      >
        <X className="h-3.5 w-3.5" />
      </button>
    ) : null

  const splitMenuItems =
    groupId != null && isSplit ? (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => toggleGroupOrientation(groupId)}>
          {tTabs("changeSplitterOrientation")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => dissolveGroup(groupId)}>
          {tTabs("unsplit")}
        </DropdownMenuItem>
        {orderedLeaves.length > 2 ? (
          <DropdownMenuItem onSelect={() => unsplitAll()}>
            {tTabs("unsplitAll")}
          </DropdownMenuItem>
        ) : null}
        {displayTab ? (
          <DropdownMenuItem onSelect={() => closeTab(displayTab.id)}>
            {tConv("closeConversation")}
          </DropdownMenuItem>
        ) : null}
      </>
    ) : null

  if (!displayTab) {
    return (
      <div
        data-tauri-drag-region="deep"
        className="flex h-full min-w-0 flex-1 items-center gap-0.5 px-3"
      >
        <div data-tauri-drag-region className="h-full min-w-10 flex-1" />
        {(tabsFollowFolder || activeFolder != null) && newConversationButton}
        {showSwitchToTabsButton ? switchToTabsButton : null}
        {showOpenFilesPopover ? (
          <ConversationTopBarOpenFilesPopover variant="focus" />
        ) : null}
        {splitCloseButton}
        {maximizeButton}
      </div>
    )
  }

  const header = (
    <ConversationDetailHeader
      tabId={displayTab.id}
      conversationId={displayTab.conversationId}
      runtimeConversationId={displayTab.runtimeConversationId ?? null}
      folderId={displayTab.folderId}
      folderPath={displayTabFolder?.path}
      title={displayTab.title}
      status={displayTab.status as ConversationStatus | undefined}
      embeddedInTopBar
      isFocusSessionMode
      onToggleSessionViewMode={handleSwitchToTabs}
      beforeMenuActions={
        <>
          {newConversationButton}
          {showSwitchToTabsButton ? switchToTabsButton : null}
        </>
      }
      afterMenuActions={
        <>
          {showOpenFilesPopover ? (
            <ConversationTopBarOpenFilesPopover variant="focus" />
          ) : null}
          {splitCloseButton}
          {maximizeButton}
        </>
      }
      extraMenuItems={splitMenuItems}
    />
  )

  if (groupId == null) {
    return header
  }

  return (
    <div
      data-tauri-drag-region="deep"
      className={cn(
        "flex h-full min-w-0 flex-1 items-stretch",
        !isFocusedGroup && "opacity-75 transition-opacity hover:opacity-100"
      )}
      onPointerDownCapture={handleFocusGroup}
    >
      {header}
    </div>
  )
}
