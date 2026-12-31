"use client"

import { useTranslations } from "next-intl"
import { useDetachAskConversation } from "./use-detach-ask-conversation"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

/** Shared by the linked conversation list and the docked conversation. */
export function ConvertAskDialog({
  target,
  onConvert,
  open,
  onOpenChange,
}: {
  target: { id: number; title: string } | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Delegated sessions have their own unlink command. */
  onConvert?: (id: number) => void
}) {
  const t = useTranslations("Folder.askConversations")
  const detach = useDetachAskConversation()
  return (
    <AlertDialog open={open && target != null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("convertConfirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("convertConfirmDescription", {
              title: target?.title ?? "",
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              if (target) (onConvert ?? detach)(target.id)
            }}
          >
            {t("convertConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
