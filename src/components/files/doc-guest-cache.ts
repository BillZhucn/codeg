import { browserSetVisible } from "@/lib/browser/browser-api"
import {
  browserWorkspaceTabId,
  getBrowserCreateOutcome,
  getBrowserTabState,
  getDocGuestState,
  releaseBrowserTab,
} from "@/lib/browser/browser-tab-store"
import { subscribeDocTrust } from "@/lib/browser/doc-trust"

// Only idle surfaces live here. A second visible preview, even of the very
// same document, always has its own surface, bounds and navigation state.
const MAX_IDLE = 2
const IDLE_MS = 30_000
const idle = new Map<
  string,
  { id: string; hidden: boolean; remove: () => void }
>()

function canonicalEntryMatches(path: string, entry: string): boolean {
  if (path === entry) return true
  // Windows canonicalization adds a verbatim path prefix. Don't fold case
  // or resolve "../" aliases for reuse; a miss just opens a fresh guest.
  return (
    entry.startsWith("\\\\?\\") && entry.slice(4) === path.replaceAll("/", "\\")
  )
}

function reusable(id: string, path: string): boolean {
  const key = browserWorkspaceTabId(id)
  const state = getBrowserTabState(key)
  const doc = getDocGuestState(key)
  if (
    !doc?.trusted ||
    !doc.liveReload ||
    !state ||
    state.loading ||
    state.error
  )
    return false
  // A guest can follow links inside its root, including while it is hidden.
  // Validate the committed URL and any announced navigation both ways.
  const isEntry = (url: string) =>
    url.replace(/^https?:\/\/codeg-doc\./, "codeg-doc://") === doc.url
  return (
    canonicalEntryMatches(path, doc.entry) &&
    isEntry(state.url) &&
    isEntry(state.requestedUrl) &&
    !getBrowserCreateOutcome(key)
  )
}

export function takeGuest(key: string, path: string): string {
  const guest = idle.get(key)
  if (guest) {
    guest.remove()
    // Never let the old hide race the new host's show.
    if (guest.hidden && reusable(guest.id, path)) return guest.id
    releaseBrowserTab(browserWorkspaceTabId(guest.id))
  }
  return "doc-" + crypto.randomUUID()
}

export function parkGuest(key: string, path: string, id: string): void {
  const storeKey = browserWorkspaceTabId(id)
  if (!reusable(id, path)) {
    releaseBrowserTab(storeKey)
    return
  }

  function evict(slot: string) {
    const guest = idle.get(slot)
    if (!guest) return
    guest.remove()
    releaseBrowserTab(browserWorkspaceTabId(guest.id))
  }
  evict(key)
  if (idle.size >= MAX_IDLE) {
    const oldest = idle.keys().next().value
    if (oldest !== undefined) evict(oldest)
  }
  const expire = () => {
    if (idle.get(key)?.id === id) evict(key)
  }
  const timer = window.setTimeout(expire, IDLE_MS)
  const unsubscribe = subscribeDocTrust(expire)
  window.addEventListener("pagehide", expire)
  const parked = {
    id,
    hidden: false,
    remove() {
      idle.delete(key)
      window.clearTimeout(timer)
      unsubscribe()
      window.removeEventListener("pagehide", expire)
    },
  }
  idle.set(key, parked)
  void browserSetVisible(id, false, false).then(() => {
    parked.hidden = true
  }, expire)
}
