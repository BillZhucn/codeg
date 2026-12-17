"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { attachAskConversation } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { emitAskReattached } from "@/lib/ask-reattach-events"
import { notify } from "@/lib/notify"

/**
 * Re-link an unlinked conversation back under a parent conversation as an ask
 * conversation. Emits an in-app reattach notice when the backend resolves a
 * parent so any expanded sidebar subtree drops its stale root guard and refetches.
 */
export function useAttachAskConversation(): (
  conversationId: number,
  parentConversationId: number
) => Promise<number | null> {
  const t = useTranslations("Folder.askConversations")
  return useCallback(
    async (conversationId: number, parentConversationId: number) => {
      try {
        const resolvedParentId = await attachAskConversation(
          conversationId,
          parentConversationId
        )
        if (resolvedParentId != null) {
          emitAskReattached(conversationId, resolvedParentId)
          toast.success(t("relinked"))
        }
        return resolvedParentId
      } catch (error: unknown) {
        notify({
          level: "error",
          key: `ask-attach:${conversationId}`,
          title: t("relinkFailed"),
          description: toErrorMessage(error),
        })
        return null
      }
    },
    [t]
  )
}
