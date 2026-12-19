import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import {
  setUncheckedAttendancePredicate,
  useConversationUncheckedStore,
} from "@/stores/conversation-unchecked-store"
import { folderScope, useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useTabStore } from "@/stores/tab-store"
import { useWorkbenchRouteStore } from "@/stores/workbench-route-store"

export function isWindowAttended(): boolean {
  if (typeof document === "undefined") return false
  return document.visibilityState === "visible" && document.hasFocus()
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
  if (conversationPaneVisible !== false && activeTabId != null) {
    const activeTab =
      tabState.tabs?.find((t) => t.id === activeTabId) ??
      tabState.rawTabs?.find((t) => t.id === activeTabId)
    const folderTabs = useFolderTabsStore.getState()
    if (
      activeTab &&
      (!folderTabs.enabled ||
        folderScope(activeTab.folderId) === folderTabs.scope)
    ) {
      const convId =
        activeTab.conversationId ??
        (activeTab.runtimeConversationId != null
          ? (useConversationRuntimeStore
              .getState()
              .byConversationId.get(activeTab.runtimeConversationId)
              ?.dbConversationId ?? null)
          : null)
      if (convId != null && convId > 0) {
        ids.push(convId)
      }
    }
  }

  const drawerId =
    useAskConversationDrawerStore.getState().target?.conversationId
  if (drawerId != null && drawerId > 0 && !ids.includes(drawerId)) {
    ids.push(drawerId)
  }

  if (
    dockedAskConversationId != null &&
    dockedAskConversationId > 0 &&
    !ids.includes(dockedAskConversationId)
  ) {
    ids.push(dockedAskConversationId)
  }

  return ids
}

export function installUncheckedAttendancePredicate(): void {
  setUncheckedAttendancePredicate((id) =>
    getCurrentlyAttendedConversationIds().includes(id)
  )
}

installUncheckedAttendancePredicate()
