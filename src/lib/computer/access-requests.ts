import { onTransportReconnect, subscribe } from "@/lib/platform"
import { getTransport } from "@/lib/transport"
import { askComputerServed, subscribeComputerServed } from "./computer-api"
import type { ComputerAccessRequest, GrantAudience, GrantLevel } from "./types"

export interface ComputerDecision {
  id: string
  level: GrantLevel
  audience: GrantAudience["kind"]
  expiresMinutes: number | null
}

/** One subscription per client, regardless of the number of open chats. The
 * event carries no window titles. Attach before fetching to cover requests
 * already pending when a client opens, and recover missed events on reconnect. */
export function watchComputerAccessRequests(
  update: (requests: Map<string, ComputerAccessRequest>) => void
) {
  let version = 0
  let disposed = false
  let unlisten: (() => void) | undefined
  const refresh = async () => {
    const started = ++version
    try {
      const served = await askComputerServed()
      if (disposed || version !== started) return
      const pending = served
        ? await getTransport().call<ComputerAccessRequest[]>(
            "computer_access_requests",
            {}
          )
        : []
      if (disposed || version !== started) return
      update(new Map(pending.map((r) => [r.connectionId, r])))
    } catch {
      // A disconnected client cannot answer safely using an old snapshot.
      if (!disposed && version === started) update(new Map())
    }
  }
  const offReconnect = onTransportReconnect(refresh)
  const offServed = subscribeComputerServed(refresh)
  refreshers.add(refresh)
  void subscribe("computer-access-changed", refresh)
    .then((off) => {
      if (disposed) off()
      else unlisten = off
    })
    .catch(() => {})
    .finally(() => {
      if (!disposed) void refresh()
    })
  return () => {
    disposed = true
    refreshers.delete(refresh)
    offReconnect?.()
    offServed()
    unlisten?.()
  }
}

const refreshers = new Set<() => void>()

/** Only an explicit choice on the trusted UI can answer a request. Never
 * route this through an agent's remembered permission or automatic approval. */
export async function resolveComputerAccess(decision: ComputerDecision) {
  try {
    await getTransport().call("computer_resolve_access", { ...decision })
  } finally {
    // A timeout may have left the decision settled. Reconcile from the host,
    // never retry the write or clear a different request on this connection.
    for (const refresh of refreshers) refresh()
  }
}
