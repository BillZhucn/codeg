"use client"

import { ChevronDown, ChevronRight, CircleAlert } from "lucide-react"
import { useTranslations } from "next-intl"
import { useState } from "react"

import { LimitResetHint } from "@/components/usage-limits/limit-reset-hint"

/**
 * A turn that FAILED, in the agent's own words ("stream disconnected before
 * completion: …", "API Error: 503 …"), as one muted line where the reply would
 * have been — never as a reply bubble, which would put the error in the
 * model's mouth. Live it is the failure the adapter reported; reopened, the
 * record the agent wrote of it.
 *
 * When diagnostic metadata is attached (e.g. model name and stop reason for
 * Antigravity generation errors), it stays collapsed behind a toggle so the
 * error line remains compact by default.
 *
 * A failure that hit a usage limit in this window gets a second line with
 * when the limit resets (`LimitResetHint`).
 */
export function TurnErrorPart({
  message,
  details,
}: {
  message: string
  details?: string | null
}) {
  const t = useTranslations("Folder.chat.messageList")
  const [open, setOpen] = useState(false)
  const trimmedDetails = details?.trim() ?? ""

  return (
    <div className="space-y-1">
      <div
        role="note"
        data-testid="turn-error"
        className="flex items-start gap-1.5 text-xs text-muted-foreground"
      >
        <CircleAlert className="mt-px size-3.5 shrink-0 text-destructive/70" />
        <p className="min-w-0 whitespace-pre-wrap wrap-break-word">
          {t("turnFailed", { message })}
        </p>
      </div>
      {trimmedDetails ? (
        <div className="space-y-1 pl-5">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground/80 transition-colors hover:text-muted-foreground"
          >
            {open ? (
              <ChevronDown className="size-3 shrink-0" />
            ) : (
              <ChevronRight className="size-3 shrink-0" />
            )}
            <span>{t("turnFailedDetails")}</span>
          </button>
          {open ? (
            <pre
              data-testid="turn-error-details"
              className="max-w-full overflow-x-auto rounded border border-border/50 bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-break-word text-muted-foreground"
            >
              {trimmedDetails}
            </pre>
          ) : null}
        </div>
      ) : null}
      <LimitResetHint message={message} />
    </div>
  )
}
