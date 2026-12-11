export interface AskReattachedDetail {
  conversationId: number
  parentId: number
}

const listeners = new Set<(detail: AskReattachedDetail) => void>()

export function emitAskReattached(
  conversationId: number,
  parentId: number
): void {
  for (const listener of listeners) {
    listener({ conversationId, parentId })
  }
}

export function subscribeAskReattached(
  listener: (detail: AskReattachedDetail) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
