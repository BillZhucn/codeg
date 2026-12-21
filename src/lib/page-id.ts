import { isRelayEmbedded } from "@/lib/relay/embedded"
import { randomUUID } from "@/lib/utils"

const PAGE_NAME_PREFIX = "codeg-terminal-page:"
export const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * The window whose name carries the page id. Inside the relay Shell this
 * frame's own name is the Shell's (it marks the frame as the app), so the id
 * goes on the Shell's tab instead: same origin, so readable and writable, and
 * the tab is what a reload or a duplicate is made of.
 */
function pageNameHolder(): Window {
  return isRelayEmbedded() ? window.parent : window
}

/**
 * Browsing-context page identity stored in `window.name`. Unlike
 * `sessionStorage` — which a duplicated tab or `window.opener` popup can
 * clone — `window.name` belongs to this browsing context and survives reload
 * without leaking into a newly opened or duplicated tab.
 *
 * Returns `null` when a host/application already assigned a custom window name
 * or when the parent frame is cross-origin.
 */
export function currentPageId(): string | null {
  if (typeof window === "undefined") return null
  try {
    const holder = pageNameHolder()
    if (!holder.name) holder.name = `${PAGE_NAME_PREFIX}${randomUUID()}`
    if (!holder.name.startsWith(PAGE_NAME_PREFIX)) return null
    const id = holder.name.slice(PAGE_NAME_PREFIX.length)
    return UUID_V4.test(id) ? id : null
  } catch {
    return null
  }
}
