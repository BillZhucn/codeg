"use client"

import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import type { ReferenceAttrs } from "@/components/chat/composer/types"

import type { SessionLinkOpener } from "./session-link-opener"

/**
 * Clickable inline wrapper around a numeric `codeg://session/<id>` badge.
 * Matches `MarkdownLink`'s file-badge button layout so inline alignment mirrors
 * a bare `<ReferenceBadge>`.
 */
export function SessionLinkButton({
  reference,
  sessionId,
  openSession,
}: {
  reference: ReferenceAttrs
  sessionId: number
  openSession: SessionLinkOpener
}) {
  return (
    <button
      type="button"
      data-session-link={sessionId}
      title={reference.label}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        openSession(sessionId)
      }}
      className="inline-flex max-w-full -translate-y-[1.5px] cursor-pointer appearance-none items-center rounded-sm align-middle leading-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <ReferenceBadge data={reference} />
    </button>
  )
}
