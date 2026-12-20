import { leafIds } from "@/lib/tab-group-layout"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import {
  setUncheckedAttendancePredicate,
  useConversationUncheckedStore,
} from "@/stores/conversation-unchecked-store"
import { folderScope, useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useTabStore, type TabItemInternal } from "@/stores/tab-store"
import { useWorkbenchRouteStore } from "@/stores/workbench-route-store"

export function isWindowAttended(): boolean {
  if (typeof document === "undefined") return false
  return document.visibilityState === "visible" && document.hasFocus()
}

function resolveTabConversationId(tab: TabItemInternal): number | null {
  return (
    tab.conversationId ??
    (tab.runtimeConversationId != null
      ? (useConversationRuntimeStore
          .getState()
          .byConversationId.get(tab.runtimeConversationId)?.dbConversationId ??
        null)
      : null)
  )
}

function pushConversationId(ids: number[], convId: number | null): void {
  if (convId != null && convId > 0 && !ids.includes(convId)) {
    ids.push(convId)
  }
}

export function getCurrentlyAttendedConversationIds(): number[] {
  if (!isWindowAttended()) return []
  const route = useWorkbenchRouteStore.getState().route
  if (route !== null && route !== "conversations") return []

  const ids: number[] = []
  const { conversationPaneVisible, dockedAskConversationId } =
    useConversationUncheckedStore.getState()
  const tabState = useTabStore.getState()
  const activeTabId = tabState.activeTabId
  if (conversationPaneVisible !== false) {
    const allTabs = tabState.tabs ?? tabState.rawTabs ?? []
    const folderTabs = useFolderTabsStore.getState()
    const inScopeTabs = allTabs.filter(
      (t) => !folderTabs.enabled || folderScope(t.folderId) === folderTabs.scope
    )
    const layout = tabState.groupLayout
    if (layout != null && inScopeTabs.length > 0) {
      const leaves = leafIds(layout)
      const leafSet = new Set(leaves)
      const firstLeaf = leaves[0]
      const groupOf = tabState.groupOf ?? {}
      const groupSelection = tabState.groupSelection ?? {}
      const tileByGroup = tabState.tileByGroup ?? {}
      const tabsByGroup = new Map<string, TabItemInternal[]>()
      for (const tab of inScopeTabs) {
        const assigned = groupOf[tab.id]
        const groupId =
          assigned != null && leafSet.has(assigned) ? assigned : firstLeaf
        const bucket = tabsByGroup.get(groupId)
        if (bucket) bucket.push(tab)
        else tabsByGroup.set(groupId, [tab])
      }
      for (const groupId of leaves) {
        const groupTabs = tabsByGroup.get(groupId)
        if (!groupTabs || groupTabs.length === 0) continue
        if (tileByGroup[groupId] && groupTabs.length > 1) {
          for (const tab of groupTabs) {
            pushConversationId(ids, resolveTabConversationId(tab))
          }
          continue
        }
        const selectedId = groupSelection[groupId]
        const visibleTab =
          (selectedId != null
            ? groupTabs.find((t) => t.id === selectedId)
            : undefined) ??
          (activeTabId != null
            ? groupTabs.find((t) => t.id === activeTabId)
            : undefined)
        if (visibleTab) {
          pushConversationId(ids, resolveTabConversationId(visibleTab))
        }
      }
    } else if (activeTabId != null) {
      const activeTab = inScopeTabs.find((t) => t.id === activeTabId)
      if (activeTab) {
        pushConversationId(ids, resolveTabConversationId(activeTab))
      }
    }
  }

  const drawerId =
    useAskConversationDrawerStore.getState().target?.conversationId ?? null
  pushConversationId(ids, drawerId)
  pushConversationId(ids, dockedAskConversationId)

  return ids
}

export function installUncheckedAttendancePredicate(): void {
  setUncheckedAttendancePredicate((id) =>
    getCurrentlyAttendedConversationIds().includes(id)
  )
}

installUncheckedAttendancePredicate()
