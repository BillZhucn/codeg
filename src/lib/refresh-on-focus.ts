/**
 * Keep rapid focus changes from launching concurrent copies of the same
 * inventory scan. One trailing refresh observes changes made during a scan.
 * Explicit settings-change and reconnect events still refresh immediately.
 * The caller owns error handling and stale-result checks, as for a manual read.
 */
export function refreshOnFocus(refresh: () => Promise<unknown>): () => void {
  let running = false
  let again = false
  const onFocus = async () => {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        await refresh()
      } while (again)
    } finally {
      running = false
    }
  }
  window.addEventListener("focus", onFocus)
  return () => {
    again = false
    window.removeEventListener("focus", onFocus)
  }
}
