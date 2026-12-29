import { create } from "zustand"
import { toast } from "sonner"

import type { SearchTurnMatch } from "@/lib/types"

export interface SearchJump {
  conversationId: number
  turnId: string
  turnIndex: number
  role: SearchTurnMatch["role"]
  failure: string
}

export const useSearchJumpStore = create<{ target: SearchJump | null }>(() => ({
  target: null,
}))

let timeout: ReturnType<typeof setTimeout> | undefined

/** Keep only the destination, never the query or message text. */
export function requestSearchJump(
  conversationId: number,
  match: SearchTurnMatch | undefined,
  failure: string
) {
  clearTimeout(timeout)
  const target = match
    ? {
        conversationId,
        turnId: match.turn_id,
        turnIndex: match.turn_index,
        role: match.role,
        failure,
      }
    : null
  useSearchJumpStore.setState({ target })
  if (target) timeout = setTimeout(() => finishSearchJump(target, false), 30000)
}

export function finishSearchJump(target: SearchJump, found: boolean) {
  if (useSearchJumpStore.getState().target !== target) return
  clearTimeout(timeout)
  useSearchJumpStore.setState({ target: null })
  if (!found) toast.info(target.failure)
}
