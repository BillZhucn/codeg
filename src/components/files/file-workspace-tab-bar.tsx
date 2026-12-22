"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Reorder } from "motion/react"
import {
  Bot,
  FileText,
  GitCompare,
  Layers,
  Maximize2,
  MessageCircleQuestionMark,
  Minimize2,
  Plus,
  ServerCog,
  ShieldCheck,
  X,
  Globe,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { formatConversationTitle } from "@/lib/conversation-title"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  sessionScopeForTab,
  useSessionFileTabsStore,
  type SessionFileScope,
} from "@/stores/session-file-tabs-store"
import { useTabStore, type TabItem } from "@/stores/tab-store"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  useOptionalWorkspaceActions,
  useOptionalWorkspaceFileTabs,
  useWorkspaceActions,
  useWorkspaceFileTabs,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import type { AgentType } from "@/lib/types"
import { AGENT_MARK } from "@/components/browser/browser-agent-access"
import { browserListServices } from "@/lib/browser/browser-api"
import { useBrowserTabState } from "@/lib/browser/browser-tab-store"
import {
  BLANK_PAGE_URL,
  displayHostPort,
  isBlankPageUrl,
} from "@/lib/browser/browser-url"
import type { DetectedService } from "@/lib/browser/types"
import { useBrowserCapabilities } from "@/lib/browser/use-browser-capabilities"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"
import { useIsCoarsePointer } from "@/hooks/use-is-coarse-pointer"
import { useLinkedConversations } from "@/hooks/use-ask-conversations"
import { useLongPressDrag } from "@/hooks/use-long-press-drag"
import { normalizeAbsPath } from "@/lib/file-open-target"
import { extractHtmlTitle } from "@/lib/html-preview-inline"
import { isHtmlPreviewable } from "@/lib/language-detect"
import { openFileDialog } from "@/lib/platform"
import { isDesktop, isRemoteDesktopMode } from "@/lib/transport"
import { cn, handleMiddleClickClose } from "@/lib/utils"
import { STRIP_ICON_BTN } from "@/components/tabs/strip-icon-button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

interface FileSessionGroup {
  key: string
  sessionScope?: SessionFileScope
  title: string
  isCurrent: boolean
  isUngrouped: boolean
  tabs: FileWorkspaceTab[]
  sessionTabIds: readonly string[]
  otherSessionTabIds: readonly string[]
}

const EMPTY_TAB_IDS: readonly string[] = []

function convGroupKey(tab: TabItem): string {
  return tab.conversationId != null
    ? `conv:${tab.agentType}:${tab.conversationId}`
    : `tab:${tab.id}`
}

function activateSessionGroupScope(
  group: FileSessionGroup,
  openConversations: (() => void) | null
): boolean {
  openConversations?.()
  const scope = group.sessionScope
  if (!scope) return false
  const tabState = useTabStore.getState()
  if (scope.startsWith("draft:")) {
    const tabId = scope.slice(6)
    const exists =
      tabState.rawTabs.some((t) => t.id === tabId) ||
      tabState.tabs.some((t) => t.id === tabId)
    if (!exists) return false
    tabState.switchTab(tabId)
    return true
  }
  if (scope.startsWith("conv:")) {
    const convId = Number(scope.slice(5))
    if (!Number.isInteger(convId) || convId <= 0) return false
    const existing =
      tabState.rawTabs.find((t) => t.conversationId === convId) ??
      tabState.tabs.find((t) => t.conversationId === convId)
    if (existing) {
      tabState.openTab(existing.folderId, convId, existing.agentType, false)
      return true
    }
    const wsState = useAppWorkspaceStore.getState()
    const dbConv = wsState.conversations.find((c) => c.id === convId)
    if (dbConv) {
      tabState.openTab(
        dbConv.folder_id,
        dbConv.id,
        dbConv.agent_type,
        false,
        dbConv.title ?? undefined
      )
      return true
    }
    const childConv = tabState.childSummaries.get(convId)
    if (childConv) {
      tabState.openTab(
        childConv.folder_id,
        childConv.id,
        childConv.agent_type,
        false,
        childConv.title ?? undefined
      )
      return true
    }
    const askTab = group.tabs.find((tab) => tab.kind === "ask")
    if (askTab && askTab.kind === "ask") {
      tabState.openTab(
        askTab.ask.folderId,
        convId,
        askTab.ask.agentType,
        false,
        group.title
      )
      return true
    }
    const hintedTab =
      group.tabs.find(
        (tab) =>
          tab.folderId != null &&
          tab.openedByConversationId === convId &&
          tab.openedByAgentType != null
      ) ??
      group.tabs.find(
        (tab) => tab.folderId != null && tab.openedByAgentType != null
      )
    if (
      hintedTab &&
      hintedTab.folderId != null &&
      hintedTab.openedByAgentType
    ) {
      tabState.openTab(
        hintedTab.folderId,
        convId,
        hintedTab.openedByAgentType as AgentType,
        false,
        group.title
      )
      return true
    }
  }
  return false
}

function useFileTabSessionPopoverHandlers({
  fileTabs,
  allFileTabs,
  scopedBySession,
  switchFileTab,
  closeFileTab,
  closeAllFileTabs,
  closeFileTabsByIds,
  activateFilePane,
}: {
  fileTabs: readonly FileWorkspaceTab[]
  allFileTabs?: readonly FileWorkspaceTab[]
  scopedBySession: boolean
  switchFileTab: (tabId: string) => void
  closeFileTab: (
    tabId: string,
    options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
  ) => void
  closeAllFileTabs: () => void
  closeFileTabsByIds?: (
    tabIds: readonly string[],
    options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
  ) => void
  activateFilePane?: () => void
}) {
  const openConversations =
    useOptionalWorkbenchRoute()?.openConversations ?? null

  const handleCloseBatch = useCallback(
    (
      tabIds: readonly string[],
      options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
    ) => {
      if (tabIds.length === 0) return
      if (closeFileTabsByIds) {
        if (options) closeFileTabsByIds(tabIds, options)
        else closeFileTabsByIds(tabIds)
        return
      }
      for (const id of tabIds) {
        if (options) closeFileTab(id, options)
        else closeFileTab(id)
      }
    },
    [closeFileTabsByIds, closeFileTab]
  )

  const handleCloseTabInScope = useCallback(
    (tabId: string, sessionScope?: SessionFileScope) => {
      if (sessionScope) closeFileTab(tabId, { sessionScope })
      else closeFileTab(tabId)
    },
    [closeFileTab]
  )

  const handleSelectSession = useCallback(
    (group: FileSessionGroup) => {
      activateSessionGroupScope(group, openConversations)
    },
    [openConversations]
  )

  const handleSelectTabInGroup = useCallback(
    (tabId: string, group: FileSessionGroup) => {
      if (
        group.sessionScope &&
        activateSessionGroupScope(group, openConversations)
      ) {
        useSessionFileTabsStore.getState().selectFile(tabId, group.sessionScope)
        activateFilePane?.()
        return
      }
      switchFileTab(tabId)
    },
    [openConversations, activateFilePane, switchFileTab]
  )

  const handleCloseAllFromPopover = useCallback(() => {
    if (scopedBySession) {
      const ids = [...new Set((allFileTabs ?? fileTabs).map((tab) => tab.id))]
      handleCloseBatch(ids, { allScopes: true })
      return
    }
    closeAllFileTabs()
  }, [
    scopedBySession,
    allFileTabs,
    fileTabs,
    handleCloseBatch,
    closeAllFileTabs,
  ])

  return {
    handleCloseBatch,
    handleCloseTabInScope,
    handleSelectSession,
    handleSelectTabInGroup,
    handleCloseAllFromPopover,
  }
}

function useFileTabSessionGroups(
  fileTabs: readonly FileWorkspaceTab[],
  allFileTabs?: readonly FileWorkspaceTab[]
) {
  const t = useTranslations("Folder.fileWorkspace")
  const conversationTabs = useTabStore((s) => s.tabs)
  const rawConversationTabs = useTabStore((s) => s.rawTabs)
  const activeConvTabId = useTabStore((s) => s.activeTabId)
  const filesFollowSession = useSessionFileTabsStore((s) => s.enabled)
  const sessionFileRefs = useSessionFileTabsStore((s) => s.fileRefs)

  const convTabById = useMemo(() => {
    const map = new Map<string, TabItem>()
    for (const ct of rawConversationTabs) map.set(ct.id, ct)
    for (const ct of conversationTabs) map.set(ct.id, ct)
    return map
  }, [rawConversationTabs, conversationTabs])

  const activeConvTab = activeConvTabId
    ? (convTabById.get(activeConvTabId) ?? null)
    : null
  const sessionMode =
    filesFollowSession &&
    allFileTabs != null &&
    (activeConvTab != null || Object.keys(sessionFileRefs).length > 0)

  const unresolvedConvIds = useMemo(() => {
    const ids = new Set<number>()
    if (sessionMode && allFileTabs != null) {
      const openConvIds = new Set<number>()
      for (const ct of convTabById.values()) {
        if (ct.conversationId != null) openConvIds.add(ct.conversationId)
      }
      for (const [scope, refs] of Object.entries(sessionFileRefs)) {
        if (!refs.length || !scope.startsWith("conv:")) continue
        const convId = Number(scope.slice(5))
        if (
          Number.isInteger(convId) &&
          convId > 0 &&
          !openConvIds.has(convId)
        ) {
          ids.add(convId)
        }
      }
      for (const tab of allFileTabs) {
        const hasOriginTab =
          tab.openedByTabId != null && convTabById.has(tab.openedByTabId)
        if (!hasOriginTab && tab.openedByConversationId != null) {
          ids.add(tab.openedByConversationId)
        }
      }
      return ids
    }
    for (const tab of fileTabs) {
      const hasOriginTab =
        tab.openedByTabId != null && convTabById.has(tab.openedByTabId)
      if (!hasOriginTab && tab.openedByConversationId != null) {
        ids.add(tab.openedByConversationId)
      }
    }
    return ids
  }, [fileTabs, allFileTabs, sessionMode, sessionFileRefs, convTabById])

  // Subscribe only to conversations referenced by restored file tabs that lack
  // an open origin conversation tab, so unrelated conversation mutations never
  // re-render the file tab bar.
  const resolvedConvKey = useAppWorkspaceStore((s) => {
    if (unresolvedConvIds.size === 0) return ""
    const rows: string[] = []
    for (const c of s.conversations) {
      if (unresolvedConvIds.has(c.id)) {
        rows.push(`${c.id}\u0000${c.agent_type}\u0000${c.title ?? ""}`)
      }
    }
    return rows.join("\u0001")
  })

  return useMemo(() => {
    const resolvedConvs: Array<{
      id: number
      agent_type: string
      title: string
    }> = resolvedConvKey
      ? resolvedConvKey.split("\u0001").map((row) => {
          const [idStr, agentType, ...titleParts] = row.split("\u0000")
          return {
            id: Number(idStr),
            agent_type: agentType ?? "",
            title: titleParts.join("\u0000"),
          }
        })
      : []

    if (sessionMode && allFileTabs != null) {
      const currentSessionScope = sessionScopeForTab(activeConvTab)
      const byId = new Map(allFileTabs.map((tab) => [tab.id, tab]))
      const convTabByConvId = new Map<number, TabItem>()
      for (const ct of convTabById.values()) {
        if (ct.conversationId != null) {
          convTabByConvId.set(ct.conversationId, ct)
        }
      }

      const groups: FileSessionGroup[] = []
      const groupByTabId = new Map<string, FileSessionGroup>()
      const coveredIds = new Set<string>()

      for (const [scope, refs] of Object.entries(sessionFileRefs)) {
        const tabs = refs.flatMap((id) => {
          const tab = byId.get(id)
          if (!tab) return []
          coveredIds.add(id)
          return [tab]
        })
        if (tabs.length === 0) continue

        let title = t("ungroupedFiles")
        if (scope.startsWith("conv:")) {
          const convId = Number(scope.slice(5))
          const openTab = convTabByConvId.get(convId)
          const dbConv = resolvedConvs.find((c) => c.id === convId)
          const fallbackTitle = tabs.find(
            (item) => item.openedBySessionTitle
          )?.openedBySessionTitle
          title =
            openTab?.title || dbConv?.title || fallbackTitle || `#${convId}`
        } else if (scope.startsWith("draft:")) {
          const tabId = scope.slice(6)
          const openTab = convTabById.get(tabId)
          const fallbackTitle = tabs.find(
            (item) => item.openedBySessionTitle
          )?.openedBySessionTitle
          title = openTab?.title || fallbackTitle || t("ungroupedFiles")
        }

        const isCurrent = scope === currentSessionScope
        const group: FileSessionGroup = {
          key: scope,
          sessionScope: scope as SessionFileScope,
          title,
          isCurrent,
          isUngrouped: false,
          tabs,
          sessionTabIds: tabs.map((item) => item.id),
          otherSessionTabIds: EMPTY_TAB_IDS,
        }
        groups.push(group)
        if (isCurrent) {
          for (const item of tabs) {
            groupByTabId.set(item.id, group)
          }
        }
      }

      const ungroupedTabs = allFileTabs.filter((tab) => !coveredIds.has(tab.id))
      if (ungroupedTabs.length > 0) {
        groups.push({
          key: "ungrouped",
          title: t("ungroupedFiles"),
          isCurrent: false,
          isUngrouped: true,
          tabs: ungroupedTabs,
          sessionTabIds: EMPTY_TAB_IDS,
          otherSessionTabIds: EMPTY_TAB_IDS,
        })
      }

      groups.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
        if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1
        return 0
      })

      return {
        groups,
        groupByTabId,
        totalCount: allFileTabs.length,
        scopedBySession: true,
      }
    }

    const currentKey = activeConvTab ? convGroupKey(activeConvTab) : null

    const groupsMap = new Map<string, FileSessionGroup>()
    const groupByTabId = new Map<string, FileSessionGroup>()

    for (const tab of fileTabs) {
      let key = "ungrouped"
      let title = t("ungroupedFiles")
      let isUngrouped = true

      const originTab = tab.openedByTabId
        ? convTabById.get(tab.openedByTabId)
        : undefined
      if (originTab) {
        key = convGroupKey(originTab)
        title =
          originTab.title || tab.openedBySessionTitle || t("ungroupedFiles")
        isUngrouped = false
      } else if (tab.openedByConversationId != null) {
        const dbConv = resolvedConvs.find(
          (c) =>
            c.id === tab.openedByConversationId &&
            (!tab.openedByAgentType || c.agent_type === tab.openedByAgentType)
        )
        const agent = tab.openedByAgentType ?? dbConv?.agent_type ?? ""
        key = `conv:${agent}:${tab.openedByConversationId}`
        title =
          dbConv?.title ||
          tab.openedBySessionTitle ||
          `#${tab.openedByConversationId}`
        isUngrouped = false
      } else if (tab.openedByTabId) {
        key = `tab:${tab.openedByTabId}`
        title = tab.openedBySessionTitle || t("ungroupedFiles")
        isUngrouped = false
      }

      let group = groupsMap.get(key)
      if (!group) {
        group = {
          key,
          title,
          isCurrent: !isUngrouped && key === currentKey,
          isUngrouped,
          tabs: [],
          sessionTabIds: EMPTY_TAB_IDS,
          otherSessionTabIds: EMPTY_TAB_IDS,
        }
        groupsMap.set(key, group)
      }
      group.tabs.push(tab)
      groupByTabId.set(tab.id, group)
    }

    const groups = [...groupsMap.values()].sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1
      return 0
    })

    for (const group of groups) {
      if (group.isUngrouped) continue
      const sessionIds = group.tabs.map((item) => item.id)
      const sessionIdSet = new Set(sessionIds)
      group.sessionTabIds = sessionIds
      group.otherSessionTabIds = fileTabs
        .filter((item) => !sessionIdSet.has(item.id))
        .map((item) => item.id)
    }

    return {
      groups,
      groupByTabId,
      totalCount: fileTabs.length,
      scopedBySession: false,
    }
  }, [
    sessionMode,
    activeConvTab,
    allFileTabs,
    sessionFileRefs,
    fileTabs,
    convTabById,
    resolvedConvKey,
    t,
  ])
}

// Rendered only inside the desktop file-column title strip (embedded). The old
// standalone mobile variant is gone — mobile shows the FileWorkspaceHeader
// (folder › file breadcrumb) instead and opens files from the file tree.
export function FileWorkspaceTabBar() {
  const t = useTranslations("Folder.fileWorkspace")
  const { mode, filesMaximized } = useWorkspaceView()
  const { fileTabs, allFileTabs, activeFileTabId, previewFileTabIds } =
    useWorkspaceFileTabs()
  const {
    switchFileTab,
    closeFileTab,
    closeOtherFileTabs,
    closeAllFileTabs,
    closeFileTabsByIds,
    reorderFileTabs,
    toggleFilesMaximized,
    activateFilePane,
  } = useWorkspaceActions()
  const { groups, groupByTabId, totalCount, scopedBySession } =
    useFileTabSessionGroups(fileTabs, allFileTabs)
  const scrollRef = useRef<HTMLDivElement>(null)
  const isCoarsePointer = useIsCoarsePointer()
  const [touchSortingTabId, setTouchSortingTabId] = useState<string | null>(
    null
  )
  const {
    handleCloseBatch,
    handleCloseTabInScope,
    handleSelectSession,
    handleSelectTabInGroup,
    handleCloseAllFromPopover,
  } = useFileTabSessionPopoverHandlers({
    fileTabs,
    allFileTabs,
    scopedBySession,
    switchFileTab,
    closeFileTab,
    closeAllFileTabs,
    closeFileTabsByIds,
    activateFilePane,
  })

  useEffect(() => {
    if (!activeFileTabId || !scrollRef.current) return
    const el = scrollRef.current.querySelector(
      `[data-file-tab-id="${activeFileTabId}"]`
    )
    el?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [activeFileTabId])

  const handleReorder = useCallback(
    (nextTabs: FileWorkspaceTab[]) => {
      if (isCoarsePointer && !touchSortingTabId) return
      reorderFileTabs(nextTabs)
    },
    [isCoarsePointer, reorderFileTabs, touchSortingTabId]
  )

  const handleTouchSortingEnd = useCallback(
    () => setTouchSortingTabId(null),
    []
  )

  const activeFileIndex = fileTabs.findIndex(
    (tab) => tab.id === activeFileTabId
  )
  const lastTabActive =
    activeFileIndex >= 0 && activeFileIndex === fileTabs.length - 1

  if (fileTabs.length === 0) return null

  return (
    <Reorder.Group
      as="div"
      ref={scrollRef}
      role="tablist"
      axis="x"
      values={fileTabs}
      onReorder={handleReorder}
      data-tauri-drag-region
      // Tabs shrink browser-style and sit flush (`gap-0`) so their hairline
      // separators read as dividers (see FileWorkspaceTabItem); no scrollbar
      // (`overflow-hidden` still scrolls programmatically) and no bottom padding
      // so they reach the strip's bottom and the active (white) tab merges into
      // the file detail header below. Like the conversation strip (tab-bar.tsx)
      // it hosts the trailing drag spacer + maximize button as its own last
      // children, so tabs and trailing area size in ONE flex line.
      //
      // `flex-1` + `pl-2` (NOT an auto width, NOT `px-2`) are load-bearing: an
      // auto-width flex container is sized from its max-content, and WebKit
      // derives a fixed-basis item's max-content contribution from the item's
      // CONTENT rather than its `basis-48`. A long tab title (diff tabs, e.g.
      // "差异 · some-long-name.tsx") therefore stretched the group tens of px
      // wider than its tabs, and that leftover strip — owned by the group, which
      // carries no `ws-strip-line` — punched a hole in the strip's bottom
      // hairline right of the tab. Sizing by flex instead of by content, with the
      // trailing wrapper owning every leftover pixel, keeps the line unbroken in
      // both engines. `pl-2` keeps the first tab's left gutter (for the
      // first-child seam patch) while leaving NO right padding, so the wrapper's
      // `ws-strip-line` reaches the group's right edge.
      className="pt-1.5 pl-2 flex h-full min-w-0 flex-1 items-stretch gap-0 overflow-hidden"
    >
      {fileTabs.map((tab, index) => {
        const group = groupByTabId.get(tab.id)
        const sessionTabIds =
          group && !group.isUngrouped ? group.sessionTabIds : EMPTY_TAB_IDS
        const otherSessionTabIds =
          group && !group.isUngrouped ? group.otherSessionTabIds : EMPTY_TAB_IDS
        return (
          <FileWorkspaceTabItem
            key={tab.id}
            tab={tab}
            active={tab.id === activeFileTabId}
            adjacentActive={
              activeFileIndex < 0
                ? undefined
                : index === activeFileIndex - 1
                  ? "before"
                  : index === activeFileIndex + 1
                    ? "after"
                    : undefined
            }
            embedded
            previewing={previewFileTabIds.has(tab.id)}
            closeLabel={t("closeFileTab")}
            closeText={t("close")}
            closeOthersText={t("closeOthers")}
            closeAllText={t("closeAll")}
            sessionTabIds={sessionTabIds}
            otherSessionTabIds={otherSessionTabIds}
            isCoarsePointer={isCoarsePointer}
            isTouchSorting={touchSortingTabId === tab.id}
            onSwitch={switchFileTab}
            onClose={closeFileTab}
            onCloseOthers={closeOtherFileTabs}
            onCloseAll={closeAllFileTabs}
            onCloseBatch={handleCloseBatch}
            onTouchSortingStart={setTouchSortingTabId}
            onTouchSortingEnd={handleTouchSortingEnd}
          />
        )
      })}
      {/* Trailing area: a drag spacer fills the leftover row (window-drag region)
          and, in fusion, a maximize/restore button sits flush right (it used to
          live in the file detail header). They are the group's own trailing
          children but NOT Reorder.Items, so dragging a tab only ever permutes the
          tabs. Wrapped in one `flex-1` box so the workspace-bg bottom hairline
          (ws-strip-line) runs unbroken under both. NO `min-w-0`: the wrapper's
          min-content (the spacer's `min-w-10` + the shrink-0 button) is its floor,
          so under many-tab overflow the tabs shrink to reserve them instead of the
          wrapper collapsing to 0. `relative` + `data-adjacent-active` anchor the
          inset baseline (globals.css `.ws-strip-line::after`) used when the LAST
          tab is active: its transparent reverse-corner foot flares 0.5rem over
          this wrapper, and a full-width border-bottom would show through under
          that foot. */}
      <div
        data-tauri-drag-region="deep"
        data-adjacent-active={lastTabActive ? "after" : undefined}
        className="relative flex h-full flex-1 items-stretch ws-strip-line"
      >
        {/* "+" sits flush against the last tab (before the drag spacer), the
            way the conversation strip's new-tab button follows its tabs. */}
        <FileTabAddMenu />
        {/* Drag spacer, floored at `min-w-10` (40px): even when many tabs overflow
            and squeeze this region, a grabbable window-drag gap always remains
            between the last tab and the maximize button. */}
        <div data-tauri-drag-region className="h-full min-w-10 flex-1" />
        <FileTabsSessionPopover
          groups={groups}
          totalCount={totalCount}
          scopedBySession={scopedBySession}
          activeFileTabId={activeFileTabId}
          previewFileTabIds={previewFileTabIds}
          onSwitch={switchFileTab}
          onSelectSession={handleSelectSession}
          onSelectTabInGroup={handleSelectTabInGroup}
          onCloseTab={handleCloseTabInScope}
          onCloseBatch={handleCloseBatch}
          onCloseAllFiles={handleCloseAllFromPopover}
        />
        {mode === "fusion" && (
          <button
            type="button"
            onClick={toggleFilesMaximized}
            className={cn(
              STRIP_ICON_BTN,
              "mr-0.5",
              filesMaximized && "text-primary"
            )}
            aria-label={filesMaximized ? t("restore") : t("maximize")}
            aria-pressed={filesMaximized}
            title={filesMaximized ? t("restore") : t("maximize")}
          >
            {filesMaximized ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        <button
          type="button"
          data-testid="file-tabs-close-all"
          onClick={closeAllFileTabs}
          className={cn(STRIP_ICON_BTN, "mr-1.5")}
          aria-label={t("closeAllFileTabs")}
          title={t("closeAllFileTabs")}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </Reorder.Group>
  )
}

/**
 * The "+" at the end of the file tab strip: the tabs a person can add to this
 * strip by hand.
 *
 * All of them already exist elsewhere, but none is reachable *from here*. A
 * file otherwise arrives from the aux-panel file tree or a transcript badge —
 * both of which can be closed or absent — and a browser tab had no manual
 * entry point at all: every one of them arrived by following a link, so there
 * was no way to simply open a page. The blank page is exactly that (see
 * `BLANK_PAGE_URL`): an empty tab with a focused address bar.
 *
 * The local servers below them are the ones codeg has watched start in its
 * terminals (`browser::services`), listed fresh every time the menu opens:
 * the backend connects to each one while answering, so an address here is an
 * address that was answering a moment ago. This is the entry point for
 * everyone who left the notification off, and the way back to a page that was
 * offered and dismissed.
 *
 * Renders nothing when no row is possible rather than an empty menu — off the
 * desktop there is no built-in browser, and a native picker is no use to a
 * window driving a remote backend.
 */
function FileTabAddMenu() {
  const t = useTranslations("Folder.fileWorkspace")
  const { openFilePreview, openBrowserTab } = useWorkspaceActions()
  const capabilities = useBrowserCapabilities()
  const [services, setServices] = useState<readonly DetectedService[]>([])

  // A native dialog picks a path on THIS machine; a desktop window driving a
  // remote backend would hand the server a path it cannot read, and the web
  // fallback only ever learns a bare file name (same test as add-node-menu).
  const canOpenFile = isDesktop() && !isRemoteDesktopMode()
  // Web mode answers "unavailable" without a round trip, so this is false
  // there from the first render rather than after a flash.
  const canOpenBrowser = capabilities?.available ?? false

  const handleOpenFile = useCallback(async () => {
    const picked = await openFileDialog({ title: t("openFileTitle") }).catch(
      () => null
    )
    const path = Array.isArray(picked) ? picked[0] : picked
    // `openFilePreview` reports a failed read on the tab itself, so a
    // rejection here is only ever the dialog being dismissed.
    if (path) void openFilePreview(normalizeAbsPath(path))
  }, [openFilePreview, t])

  // Asked on every open, not held: a server that has stopped must not be
  // offered, and the backend's answer already excludes those. The previous
  // answer stays on screen until the new one lands (they are the same list
  // in the overwhelming majority of cases) and an error empties it rather
  // than showing addresses nobody vouched for.
  const handleOpenChange = useCallback(
    (open: boolean) => {
      // The servers this computer's terminals started. A window bound to a
      // remote codeg-server runs its terminals there, so none of these is
      // one of its own — and `localhost` in its list would be ambiguous.
      if (!open || !canOpenBrowser || isRemoteDesktopMode()) return
      void browserListServices()
        .then(setServices)
        .catch(() => setServices([]))
    },
    [canOpenBrowser]
  )

  if (!canOpenFile && !canOpenBrowser) return null

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          // `ml-1.5 mr-0.5` are the conversation new-tab button's own gaps: a
          // 6px gutter from the last tab's edge so the round hover fill never
          // touches it. `shrink-0` (in STRIP_ICON_BTN) keeps this button, with
          // the drag spacer's `min-w-10`, part of the trailing wrapper's
          // min-content floor, so overflowing tabs shrink to reserve it
          // instead of it being squeezed away.
          className={cn(STRIP_ICON_BTN, "ml-1.5 mr-0.5")}
          aria-label={t("newTab")}
          title={t("newTab")}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-44">
        {canOpenBrowser && (
          <DropdownMenuItem
            onSelect={() => {
              openBrowserTab(BLANK_PAGE_URL)
            }}
          >
            <Globe />
            {t("newBrowserTab")}
          </DropdownMenuItem>
        )}
        {canOpenFile && (
          <DropdownMenuItem onSelect={() => void handleOpenFile()}>
            <FileText />
            {t("openFile")}
          </DropdownMenuItem>
        )}
        {canOpenBrowser && services.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("localServices")}</DropdownMenuLabel>
            {services.map((service) => (
              <DropdownMenuItem
                key={service.origin}
                onSelect={() => {
                  openBrowserTab(service.url)
                }}
              >
                <ServerCog />
                <span className="min-w-0 flex-1 truncate">
                  {displayHostPort(service.url) ?? service.url}
                </span>
                {service.source === "agent" && (
                  <span className="text-muted-foreground shrink-0 text-xs">
                    {t("localServiceFromAgent")}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function FileSessionPopoverRow({
  tab,
  active,
  previewing,
  closeLabel,
  onSelect,
  onClose,
}: {
  tab: FileWorkspaceTab
  active: boolean
  previewing: boolean
  closeLabel: string
  onSelect: () => void
  onClose: () => void
}) {
  const label = useFileTabLabel(tab, previewing)
  return (
    <div
      className={cn(
        "group/row flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 text-xs",
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
      )}
    >
      <button
        type="button"
        title={label.displayHint}
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
      >
        <span className="shrink-0">
          <FileTabIcon label={label} />
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            label.unloaded && "opacity-60"
          )}
        >
          {label.displayTitle}
          {label.isDirty ? " *" : ""}
        </span>
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        title={closeLabel}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

/**
 * Open-files popover trigger rendered in conversation top bars when the file
 * column is hidden (active session has 0 files) or covered by a maximized
 * conversation, so background open tabs remain visible and navigable.
 */
export function ConversationTopBarOpenFilesPopover({
  variant = "strip",
  className,
}: {
  variant?: "strip" | "focus"
  className?: string
}) {
  const fileTabsCtx = useOptionalWorkspaceFileTabs()
  const actions = useOptionalWorkspaceActions()
  const totalCount = (fileTabsCtx?.allFileTabs ?? fileTabsCtx?.fileTabs ?? [])
    .length
  if (!fileTabsCtx || !actions || totalCount === 0) return null
  return (
    <ConversationTopBarOpenFilesPopoverInner
      fileTabs={fileTabsCtx.fileTabs}
      allFileTabs={fileTabsCtx.allFileTabs}
      activeFileTabId={fileTabsCtx.activeFileTabId}
      previewFileTabIds={fileTabsCtx.previewFileTabIds}
      switchFileTab={actions.switchFileTab}
      closeFileTab={actions.closeFileTab}
      closeAllFileTabs={actions.closeAllFileTabs}
      closeFileTabsByIds={actions.closeFileTabsByIds}
      activateFilePane={actions.activateFilePane}
      variant={variant}
      className={className}
    />
  )
}

function ConversationTopBarOpenFilesPopoverInner({
  fileTabs,
  allFileTabs,
  activeFileTabId,
  previewFileTabIds,
  switchFileTab,
  closeFileTab,
  closeAllFileTabs,
  closeFileTabsByIds,
  activateFilePane,
  variant,
  className,
}: {
  fileTabs: readonly FileWorkspaceTab[]
  allFileTabs?: readonly FileWorkspaceTab[]
  activeFileTabId: string | null
  previewFileTabIds: ReadonlySet<string>
  switchFileTab: (tabId: string) => void
  closeFileTab: (
    tabId: string,
    options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
  ) => void
  closeAllFileTabs: () => void
  closeFileTabsByIds?: (
    tabIds: readonly string[],
    options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
  ) => void
  activateFilePane?: () => void
  variant: "strip" | "focus"
  className?: string
}) {
  const { groups, totalCount, scopedBySession } = useFileTabSessionGroups(
    fileTabs,
    allFileTabs
  )
  const {
    handleCloseBatch,
    handleCloseTabInScope,
    handleSelectSession,
    handleSelectTabInGroup,
    handleCloseAllFromPopover,
  } = useFileTabSessionPopoverHandlers({
    fileTabs,
    allFileTabs,
    scopedBySession,
    switchFileTab,
    closeFileTab,
    closeAllFileTabs,
    closeFileTabsByIds,
    activateFilePane,
  })
  if (totalCount === 0) return null
  return (
    <FileTabsSessionPopover
      groups={groups}
      totalCount={totalCount}
      scopedBySession={scopedBySession}
      activeFileTabId={activeFileTabId}
      previewFileTabIds={previewFileTabIds}
      onSwitch={switchFileTab}
      onSelectSession={handleSelectSession}
      onSelectTabInGroup={handleSelectTabInGroup}
      onCloseTab={handleCloseTabInScope}
      onCloseBatch={handleCloseBatch}
      onCloseAllFiles={handleCloseAllFromPopover}
      triggerVariant={variant}
      triggerClassName={className}
    />
  )
}

function FileTabsSessionPopover({
  groups,
  totalCount,
  scopedBySession,
  activeFileTabId,
  previewFileTabIds,
  onSwitch,
  onSelectSession,
  onSelectTabInGroup,
  onCloseTab,
  onCloseBatch,
  onCloseAllFiles,
  triggerVariant = "strip",
  triggerClassName,
}: {
  groups: readonly FileSessionGroup[]
  totalCount: number
  scopedBySession: boolean
  activeFileTabId: string | null
  previewFileTabIds: ReadonlySet<string>
  onSwitch: (tabId: string) => void
  onSelectSession?: (group: FileSessionGroup) => void
  onSelectTabInGroup?: (tabId: string, group: FileSessionGroup) => void
  onCloseTab: (tabId: string, sessionScope?: SessionFileScope) => void
  onCloseBatch: (
    tabIds: readonly string[],
    options?: { allScopes?: boolean; sessionScope?: SessionFileScope }
  ) => void
  onCloseAllFiles: () => void
  triggerVariant?: "strip" | "focus"
  triggerClassName?: string
}) {
  const t = useTranslations("Folder.fileWorkspace")
  const [open, setOpen] = useState(false)
  const currentGroup = groups.find((g) => g.isCurrent) ?? null
  const nonCurrentGroups = currentGroup
    ? groups.filter((g) => g.key !== currentGroup.key)
    : []
  const nonCurrentTabIds = nonCurrentGroups.flatMap((g) =>
    g.tabs.map((item) => item.id)
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="file-tabs-group-trigger"
          aria-label={t("openFilesBySession", { count: totalCount })}
          title={t("openFilesBySession", { count: totalCount })}
          className={cn(
            "flex h-7 shrink-0 items-center justify-center gap-1 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground",
            triggerVariant === "strip" && "self-start backdrop-blur-sm mr-0.5",
            triggerClassName
          )}
        >
          <Layers className="h-3.5 w-3.5" />
          <span className="font-medium tabular-nums">{totalCount}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-0 p-2.5">
        <div className="mb-2 flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-xs font-semibold">
            {t("openFilesBySession", { count: totalCount })}
          </span>
          {currentGroup && nonCurrentTabIds.length > 0 ? (
            <button
              type="button"
              data-testid="file-tabs-keep-current"
              onClick={() => {
                if (scopedBySession) {
                  for (const group of nonCurrentGroups) {
                    onCloseBatch(
                      group.tabs.map((item) => item.id),
                      group.sessionScope
                        ? { sessionScope: group.sessionScope }
                        : { allScopes: true }
                    )
                  }
                } else {
                  onCloseBatch(nonCurrentTabIds)
                }
                setOpen(false)
              }}
              className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {t("keepCurrentSessionFiles")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              onCloseAllFiles()
              setOpen(false)
            }}
            className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {t("closeAll")}
          </button>
        </div>
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto pr-0.5">
          {groups.map((group) => {
            const canSwitchSession =
              scopedBySession &&
              !group.isCurrent &&
              !group.isUngrouped &&
              group.sessionScope != null &&
              onSelectSession != null
            return (
              <div
                key={group.key}
                data-testid="file-session-group"
                className="rounded-lg border border-border/70 bg-muted/25 p-1.5"
              >
                <div className="mb-1 flex items-center gap-1 px-1">
                  {canSwitchSession ? (
                    <button
                      type="button"
                      data-testid="switch-file-session-group"
                      title={t("switchToSession")}
                      onClick={() => {
                        onSelectSession(group)
                        setOpen(false)
                      }}
                      className="min-w-0 flex-1 truncate text-left text-[0.6875rem] font-medium text-foreground/90 transition-colors hover:text-primary hover:underline"
                    >
                      {group.title}
                    </button>
                  ) : (
                    <span
                      className="min-w-0 flex-1 truncate text-[0.6875rem] font-medium text-foreground"
                      title={group.title}
                    >
                      {group.title}
                    </span>
                  )}
                  {group.isCurrent ? (
                    <span className="shrink-0 rounded bg-primary/15 px-1 text-[0.625rem] font-medium text-primary">
                      {t("currentSessionBadge")}
                    </span>
                  ) : null}
                  <span className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums">
                    ({group.tabs.length})
                  </span>
                  <button
                    type="button"
                    data-testid="close-file-session-group"
                    aria-label={t("closeSessionGroup")}
                    title={t("closeSessionGroup")}
                    onClick={() =>
                      onCloseBatch(
                        group.tabs.map((item) => item.id),
                        group.sessionScope
                          ? { sessionScope: group.sessionScope }
                          : scopedBySession
                            ? { allScopes: true }
                            : undefined
                      )
                    }
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
                <div className="space-y-0.5">
                  {group.tabs.map((item) => (
                    <FileSessionPopoverRow
                      key={item.id}
                      tab={item}
                      active={
                        (!scopedBySession || group.isCurrent) &&
                        item.id === activeFileTabId
                      }
                      previewing={previewFileTabIds.has(item.id)}
                      closeLabel={t("closeFileTab")}
                      onSelect={() => {
                        if (
                          scopedBySession &&
                          !group.isCurrent &&
                          group.sessionScope &&
                          onSelectTabInGroup
                        ) {
                          onSelectTabInGroup(item.id, group)
                        } else {
                          onSwitch(item.id)
                        }
                        setOpen(false)
                      }}
                      onClose={() => onCloseTab(item.id, group.sessionScope)}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

interface FileWorkspaceTabItemProps {
  tab: FileWorkspaceTab
  active: boolean
  /** Whether this tab immediately precedes/follows the active tab — lets the
   *  neighbour inset its workspace-bg baseline so the active tab's transparent
   *  reverse-corner foot (which flares over it) leaves no stray line. */
  adjacentActive?: "before" | "after"
  embedded: boolean
  /** The tab is showing the rendered document rather than its source — what
   *  lets an HTML tab be named by the page instead of by the file. */
  previewing: boolean
  closeLabel: string
  closeText: string
  closeOthersText: string
  closeAllText: string
  sessionTabIds: readonly string[]
  otherSessionTabIds: readonly string[]
  isCoarsePointer: boolean
  isTouchSorting: boolean
  onSwitch: (tabId: string) => void
  onClose: (tabId: string) => void
  onCloseOthers: (tabId: string) => void
  onCloseAll: () => void
  onCloseBatch: (tabIds: readonly string[]) => void
  onTouchSortingStart: (tabId: string) => void
  onTouchSortingEnd: () => void
}

const FileWorkspaceTabItem = memo(function FileWorkspaceTabItem({
  tab,
  active,
  adjacentActive,
  embedded,
  previewing,
  closeLabel,
  closeText,
  closeOthersText,
  closeAllText,
  sessionTabIds,
  otherSessionTabIds,
  isCoarsePointer,
  isTouchSorting,
  onSwitch,
  onClose,
  onCloseOthers,
  onCloseAll,
  onCloseBatch,
  onTouchSortingStart,
  onTouchSortingEnd,
}: FileWorkspaceTabItemProps) {
  const t = useTranslations("Folder.fileWorkspace")
  const label = useFileTabLabel(tab, previewing)
  const { displayTitle, displayHint, isDirty, unloaded } = label

  const handleLongPressStart = useCallback(
    () => onTouchSortingStart(tab.id),
    [onTouchSortingStart, tab.id]
  )

  const { dragControls, gestureHandlers } = useLongPressDrag({
    enabled: isCoarsePointer,
    onStart: handleLongPressStart,
    onEnd: onTouchSortingEnd,
  })

  const handleSwitch = useCallback(() => {
    onSwitch(tab.id)
  }, [onSwitch, tab.id])

  const whileDrag = useMemo(() => ({ scale: 1.03 }), [])

  return (
    <Reorder.Item
      as="div"
      value={tab}
      data-file-tab-id={tab.id}
      drag="x"
      dragControls={dragControls}
      dragListener={!isCoarsePointer}
      whileDrag={whileDrag}
      {...gestureHandlers}
      data-tab-item
      data-active={embedded && active ? "true" : undefined}
      data-adjacent-active={embedded ? adjacentActive : undefined}
      className={cn(
        "cursor-grab active:cursor-grabbing",
        // Embedded (browser-style): every tab is EQUAL width (`basis-48` = 12rem,
        // `grow-0` so they don't stretch to fill) — a long filename and a short one
        // read uniform instead of one wide / one narrow. They still `shrink`
        // together (down to `min-w-0`, the label fades) once the row fills; above
        // that the fixed basis keeps them equal. Leftover row stays a window-drag
        // region. `browser-tab-item` draws the left-edge hairline separator
        // (globals.css) as a 1px divider at each shared edge — tabs sit flush (no
        // gutter) so the line is the only separation, and the inner row owns its
        // own `overflow-hidden`. The active tab is raised (`z-10`) so its
        // reverse-corner seat is never covered by a hovered neighbour's flare.
        // Standalone: rounded pill, intrinsic width (scroll).
        embedded
          ? "browser-tab-item min-w-0 grow-0 shrink basis-48 data-[active=true]:z-10"
          : "rounded-full shrink-0",
        isTouchSorting && "z-50 opacity-90 shadow-md ring-1 ring-primary/25"
      )}
    >
      {/* Reverse (concave) bottom corners — the browser-tab seat (globals.css).
          Absolute + decorative, so it never affects layout. Rendered for every
          embedded tab; CSS reveals it when the tab is active or hovered. */}
      {embedded && <span aria-hidden className="browser-tab-seat" />}
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={isTouchSorting}>
          <div
            role="tab"
            aria-selected={active}
            onClick={handleSwitch}
            onMouseDown={(event) =>
              handleMiddleClickClose(event, () => onClose(tab.id))
            }
            className={cn(
              "group/filetab relative flex items-center h-full gap-1.5 text-xs",
              "cursor-pointer select-none transition-colors",
              embedded
                ? [
                    // Browser-style tab: white (bg-background) active fill,
                    // rounded top, reaching the strip's bottom so it merges into
                    // the file detail header below. With a workspace background
                    // image on, the whole strip + all tabs go transparent (reveal
                    // the image); a hairline bottom border (ws-strip-line) runs
                    // under every non-active region while the active tab omits it
                    // and instead is outlined by a top+side "archway" (the
                    // browser-tab-item `::after`, globals.css) whose reverse-corner
                    // feet (browser-tab-seat) drop back onto that line — a gap the
                    // border detours around, not a filled
                    // box. `overflow-hidden` clips the
                    // shrunken row. `pb-1.5` balances the group's `pt-1.5` gap so
                    // the content centers on the h-10 strip midline, not 3px low
                    // in the shorter tab box (fill still reaches the bottom).
                    // `browser-tab-content` anchors the label's state-driven fade
                    // (globals.css `.browser-tab-content:hover` widens the mask so
                    // the close button never covers the title).
                    "browser-tab-content w-full min-w-0 overflow-hidden rounded-t-lg px-2 pb-1.5",
                    active
                      ? "bg-background ws-transparent-bg text-foreground"
                      : "isolate browser-tab-hover text-muted-foreground hover:text-foreground ws-strip-line",
                  ]
                : [
                    "shrink-0 rounded-full px-3 hover:bg-primary/8",
                    active
                      ? "bg-primary/10 text-foreground"
                      : "text-muted-foreground",
                  ]
            )}
            title={displayHint}
          >
            <FileTabIcon label={label} />
            <span
              className={cn(
                // Embedded: grow + shrink as the tab tightens, but instead of an
                // ellipsis the overflowing title fades out on the right
                // (browser-tab-label mask), dissolving toward the close button so
                // the full width is used. Standalone: ellipsis cap in the scroll row.
                embedded
                  ? "min-w-0 flex-1 overflow-hidden whitespace-nowrap browser-tab-label"
                  : "truncate max-w-[11.25rem]",
                unloaded && "opacity-60"
              )}
            >
              {displayTitle}
              {isDirty ? " *" : ""}
            </span>
            <button
              type="button"
              className={cn(
                // Round, like the strip's own "+" and maximize buttons.
                "rounded-full hover:bg-foreground/10",
                // Embedded: an absolute overlay pinned to the right edge, so it
                // claims no row space — the label runs the full width and fades
                // under it (browser-tab-label) instead of stopping short of an
                // always-reserved in-flow button. Centered via `top-0 bottom-1.5
                // my-auto` (no transform → crisp on WebKit; `bottom-1.5` mirrors
                // the content's `pb-1.5`). Pointer events are gated off while
                // hidden so it can't eat clicks. Standalone: an in-flow chip.
                embedded
                  ? "absolute right-2 top-0 bottom-1.5 my-auto flex h-4 w-4 items-center justify-center"
                  : "shrink-0 p-0.5",
                active
                  ? "opacity-100"
                  : embedded
                    ? "opacity-0 pointer-events-none group-hover/filetab:opacity-100 group-hover/filetab:pointer-events-auto"
                    : "opacity-0 group-hover/filetab:opacity-100"
              )}
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab.id)
              }}
              aria-label={closeLabel}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => onClose(tab.id)}>
            {closeText}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onCloseOthers(tab.id)}>
            {closeOthersText}
          </ContextMenuItem>
          {sessionTabIds.length > 0 && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => onCloseBatch(sessionTabIds)}>
                {t("closeSessionFilesMenu", { count: sessionTabIds.length })}
              </ContextMenuItem>
              {otherSessionTabIds.length > 0 && (
                <ContextMenuItem
                  onSelect={() => onCloseBatch(otherSessionTabIds)}
                >
                  {t("closeOtherSessionFilesMenu", {
                    count: otherSessionTabIds.length,
                  })}
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={onCloseAll}>
            {closeAllText}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </Reorder.Item>
  )
})

export interface FileTabLabel {
  displayTitle: string
  displayHint: string
  isBrowser: boolean
  isAsk: boolean
  isCheck: boolean
  isDiff: boolean
  isDirty: boolean
  /** A browser tab with no page behind it yet (restored or discarded). */
  unloaded: boolean
  /** The origin an agent was granted on this browser tab, if any. */
  sharedWith: string | null
}

/**
 * What a file tab is called and how it is hinted — shared by the desktop strip
 * and the mobile open-tabs list, so both name a tab the same way.
 */
export function useFileTabLabel(
  tab: FileWorkspaceTab,
  previewing: boolean
): FileTabLabel {
  const tAgent = useTranslations("Browser.agent")
  const tBrowserTab = useTranslations("Browser.tab")
  const tAsk = useTranslations("Folder.askConversations")
  const tCheck = useTranslations("Folder.checkConversations")
  const isDiff = tab.kind === "diff" || tab.kind === "rich-diff"
  const isBrowser = tab.kind === "browser"
  const isAsk = tab.kind === "ask"
  const isCheck = tab.kind === "ask" && tab.ask.kind === "check"
  const isDirty = tab.kind === "file" && Boolean(tab.isDirty)
  const linkedAsks = useLinkedConversations(
    tab.kind === "ask" ? tab.ask.parentConversationId : null,
    tab.kind === "ask" ? tab.ask.kind : "ask"
  )
  const askLinked =
    tab.kind === "ask" && tab.ask.conversationId != null
      ? (linkedAsks?.find((row) => row.id === tab.ask.conversationId) ?? null)
      : null
  const askUnlinked = useAppWorkspaceStore((s) =>
    tab.kind === "ask" && tab.ask.conversationId != null
      ? (s.conversations.find((c) => c.id === tab.ask.conversationId) ?? null)
      : null
  )
  const askLiveSummary = askLinked ?? askUnlinked
  // A browser tab's title follows the page (document.title); the record only
  // knows the host it was opened with.
  const browserState = useBrowserTabState(isBrowser ? tab.id : null)
  // No live state = no page behind the tab yet: restored from a previous run
  // or unloaded in the background; it loads when switched to. Drawn faded,
  // the way browsers draw a discarded tab.
  const unloaded = isBrowser && !browserState
  const browserUrl = isBrowser
    ? browserState?.url || tab.browser.initialUrl
    : null
  // An empty tab names itself ("New tab") and has no address worth showing:
  // `about:blank` is the absence of a page, not one the user navigated to.
  const blankPage = browserUrl !== null && isBlankPageUrl(browserUrl)
  // What to call it, most specific first: the live page's own title, then the
  // record's. Except that a tab opened empty took `about:blank` for its
  // record title — a record is named once, and the address had no host to
  // offer for the blank page — so the moment it goes somewhere, that title
  // names the wrong page. The host stands in until the page says its own,
  // which also covers the stretch of every navigation where the backend has
  // cleared the live title and `title_changed` has not fired yet.
  const recordTitle = isBlankPageUrl(tab.title) ? null : tab.title
  // Host and port, the same answer the record is named with, so a page that
  // loses its title mid-navigation does not also change what it is called.
  const browserHost = browserUrl ? displayHostPort(browserUrl) : null
  // An HTML file being previewed is named the way a browser names a page: by
  // the document's own <title>, the file name behind it on hover. Read from
  // the tab's source rather than from the rendered document, so it is the same
  // answer for both renderers (inline iframe / document guest), it is there
  // before anything loads, and a background tab has it too. Empty (no <title>
  // element, or the tab is showing source) = the file name, as before.
  const htmlTitle = useMemo(
    () =>
      previewing && tab.kind === "file" && isHtmlPreviewable(tab.path)
        ? extractHtmlTitle(tab.content ?? "")
        : "",
    [previewing, tab.content, tab.kind, tab.path]
  )
  const askFallbackTitle = isCheck ? tCheck("untitled") : tAsk("untitled")
  const askTitle = isAsk
    ? formatConversationTitle(
        askLiveSummary ? askLiveSummary.title : tab.title
      ) || askFallbackTitle
    : ""
  const displayTitle = isBrowser
    ? browserState?.title ||
      (blankPage
        ? tBrowserTab("untitled")
        : (recordTitle ?? browserHost ?? tab.title))
    : isAsk
      ? askTitle
      : htmlTitle || tab.title
  const sharedWith = browserState?.agentGrant?.origin ?? null
  // A browser tab is the one kind whose label is always truncated (a page
  // title is a sentence, not a filename) AND whose address is not shown
  // anywhere in the strip, so hovering gives both — title first, then the
  // address it is on, one per line. A previewed HTML file is in the same
  // position and gets the same two lines, its path standing in for the address.
  const displayHint = isBrowser
    ? [
        displayTitle,
        blankPage ? null : browserUrl,
        sharedWith && tAgent("shared"),
      ]
        .filter(Boolean)
        .join("\n")
    : isAsk
      ? displayTitle
      : htmlTitle
        ? [htmlTitle, tab.description ?? tab.path].filter(Boolean).join("\n")
        : (tab.description ?? tab.title)
  return {
    displayTitle,
    displayHint,
    isBrowser,
    isAsk,
    isCheck,
    isDiff,
    isDirty,
    unloaded,
    sharedWith,
  }
}

/** The leading glyph of a file tab (see `useFileTabLabel`). */
export function FileTabIcon({ label }: { label: FileTabLabel }) {
  const { isBrowser, isAsk, isCheck, isDiff, sharedWith, unloaded } = label
  if (isBrowser && sharedWith) {
    // A shared tab says so from the strip, not only from inside itself: the
    // page an agent is reading is often not the one the user is looking at.
    // Replaces the globe rather than joining it — "an agent can read this" is
    // the fact worth a glyph here, and the title and address already say it is
    // a web page.
    return (
      <Bot
        className={cn("h-3.5 w-3.5 shrink-0", AGENT_MARK)}
        data-agent-shared={sharedWith}
      />
    )
  }
  if (isBrowser) {
    return (
      <Globe
        className={cn("h-3.5 w-3.5", unloaded && "opacity-50")}
        data-unloaded={unloaded ? "true" : undefined}
      />
    )
  }
  if (isCheck) return <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
  if (isAsk) {
    return <MessageCircleQuestionMark className="h-3.5 w-3.5 shrink-0" />
  }
  if (isDiff) return <GitCompare className="h-3.5 w-3.5" />
  return <FileText className="h-3.5 w-3.5" />
}
