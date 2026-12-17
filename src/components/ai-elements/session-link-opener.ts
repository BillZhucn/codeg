import { createContext } from "react"

import type { ReferenceAttrs } from "@/components/chat/composer/types"

const POSITIVE_INTEGER_ID = /^[1-9]\d*$/
const MAX_CONVERSATION_ID = 0x7fff_ffff

/**
 * Opens the conversation a `codeg://session/<id>` link in a message names.
 *
 * Optional: where the workspace (or the assistants page) provides one, a
 * numeric session link renders as a button that calls it; elsewhere — and for
 * legacy or out-of-range ids — the link stays the inert badge it is.
 */
export type SessionLinkOpener = (conversationId: number) => void

export const SessionLinkOpenerContext = createContext<SessionLinkOpener | null>(
  null
)

/** Extract a positive 32-bit conversation id from a parsed session reference. */
export function parseSessionLinkId(
  reference: Pick<ReferenceAttrs, "refType" | "id"> | null | undefined
): number | null {
  if (reference?.refType !== "session") return null
  if (!POSITIVE_INTEGER_ID.test(reference.id)) return null
  const id = Number(reference.id)
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CONVERSATION_ID) {
    return null
  }
  return id
}
