"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useOptionalWorkspaceActions } from "@/contexts/workspace-context"
import { listConversationSummaries } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import type { DbConversationSummary } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  getCachedChildConversationSummary,
  useDelegatedConversationStatusStore,
} from "@/stores/delegated-conversation-status-store"
import { useTabStore } from "@/stores/tab-store"

export interface UseOpenConversationTabResult {
  canOpenTab: boolean
  openConversationSummary: (summary: DbConversationSummary) => Promise<void>
  openConversationById: (conversationId: number) => Promise<boolean>
}

export function useOpenConversationTab(): UseOpenConversationTabResult {
  const t = useTranslations("Mobile.conversation")
  const route = useOptionalWorkbenchRoute()
  const activateConversationPane =
    useOptionalWorkspaceActions()?.activateConversationPane ?? null
  const canOpenTab = route != null

  const openConversationSummary = useCallback(
    async (summary: DbConversationSummary) => {
      if (!route) return
      const workspace = useAppWorkspaceStore.getState()
      if (
        workspace.foldersHydrated &&
        summary.kind !== "chat" &&
        !workspace.folders.some((f) => f.id === summary.folder_id)
      ) {
        await workspace.addFolderToWorkspaceById(summary.folder_id)
      }
      route.openConversations()
      useTabStore
        .getState()
        .openTab(
          summary.folder_id,
          summary.id,
          summary.agent_type,
          true,
          formatConversationTitle(summary.title) || undefined
        )
      activateConversationPane?.()
    },
    [route, activateConversationPane]
  )

  const openConversationById = useCallback(
    async (conversationId: number): Promise<boolean> => {
      if (!route) return false
      try {
        const summary =
          getCachedChildConversationSummary(conversationId) ??
          useAppWorkspaceStore
            .getState()
            .conversations.find((c) => c.id === conversationId) ??
          null
        if (summary) {
          await openConversationSummary(summary)
          return true
        }
        const [found] = await listConversationSummaries([conversationId])
        if (!found) {
          toast.error(t("notFound"))
          return false
        }
        useDelegatedConversationStatusStore.getState().observeSummary(found)
        await openConversationSummary(found)
        return true
      } catch (err) {
        toast.error(toErrorMessage(err))
        return false
      }
    },
    [route, openConversationSummary, t]
  )

  return { canOpenTab, openConversationSummary, openConversationById }
}
