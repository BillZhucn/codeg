import type { AgentInstanceId } from "@/lib/agent-contract"
import type { AgentType } from "@/lib/types"

interface DraftConnection {
  tabId: string
  agentType: AgentType
  agentInstance?: AgentInstanceId
  workingDir: string
  promise: Promise<void>
}

// Only the short interval from an explicit open to the view mounting. The
// real connection lives in the normal ACP provider under the final tab id.
let pending: {
  launch: DraftConnection
  release: (cancel: boolean) => void
} | null = null

export function startDraftConnection(
  launch: DraftConnection,
  unwatch: () => void,
  disconnect: () => Promise<void>
) {
  cancelUnclaimedDraftConnection()
  // The lifecycle consumes the original rejection even if it beat the mount.
  void launch.promise.catch(() => {})
  // Also cover a render failure that never changes the active tab. This is a
  // mount deadline, not an ACP timeout. Claiming removes both timer and watch.
  const timer = setTimeout(cancelUnclaimedDraftConnection, 15_000)
  pending = {
    launch,
    release(cancel) {
      pending = null
      clearTimeout(timer)
      unwatch()
      if (cancel) void disconnect().catch(() => {})
    },
  }
}

export function cancelUnclaimedDraftConnection() {
  pending?.release(true)
}

export function hasUnclaimedDraftConnection(tabId: string): boolean {
  return pending?.launch.tabId === tabId
}

export function claimDraftConnection(tabId: string): DraftConnection | null {
  if (pending?.launch.tabId !== tabId) return null
  const { launch } = pending
  pending.release(false)
  return launch
}
