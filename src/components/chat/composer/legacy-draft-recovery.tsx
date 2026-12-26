"use client"

import { useState, type RefObject } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  legacyDraftKey,
  recoverLegacyDraft,
  type DraftQuoteEntry,
} from "@/lib/message-input-draft"

import type { RichComposerHandle } from "./rich-composer"

/** Mounted with the draft key as its React key. Never disclose old text
 * before the user explicitly chooses the destination workspace. */
export function LegacyDraftRecovery({
  draftKey,
  editorRef,
  available,
  onRestore,
}: {
  draftKey: string
  editorRef: RefObject<RichComposerHandle | null>
  available: boolean
  onRestore: (editor: RichComposerHandle, quotes: DraftQuoteEntry[]) => void
}) {
  const t = useTranslations("Folder.chat.messageInput")
  const [source, setSource] = useState(() => legacyDraftKey(draftKey))
  if (!available || !source) return null
  function restore() {
    const editor = editorRef.current
    if (!source || !editor?.isEmpty()) return
    const loaded = recoverLegacyDraft(draftKey, source)
    if (!loaded) {
      setSource(legacyDraftKey(draftKey))
      toast.error(t("legacyDraftFailed"))
      return
    }
    if (loaded.kind === "doc") editor.setDoc(loaded.doc)
    else editor.setText(loaded.markdown)
    onRestore(editor, loaded.kind === "doc" ? (loaded.quotes ?? []) : [])
    setSource(null)
    editor.focusProgrammatic("end")
  }
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
      <span>{t("legacyDraftHint")}</span>
      <button
        type="button"
        className="text-foreground underline"
        onClick={restore}
      >
        {t("legacyDraftRestore")}
      </button>
    </div>
  )
}
