import { getShellTransport } from "@/lib/transport"

// Only the shell owns the list. The storage event carries a revision, never
// a path or authorization, and only tells other windows to recheck it.
const CHANGE_EVENT = "codeg:doc-trust-changed"

export function getTrustedDocDirs(): Promise<string[]> {
  return getShellTransport().call<string[]>("browser_doc_trusted_dirs", {})
}

/** Show the actual target of a directory link before requesting consent. */
export function resolveDocDir(path: string): Promise<string> {
  return getShellTransport().call<string>("browser_doc_resolve_dir", { path })
}

export async function setDocDirTrust(
  path: string,
  trusted: boolean
): Promise<string[]> {
  const dirs = await getShellTransport().call<string[]>(
    "browser_doc_trust_dir",
    {
      path,
      trusted,
    }
  )
  try {
    localStorage.setItem(CHANGE_EVENT, crypto.randomUUID())
  } catch {
    // Storage may be unavailable. Still notify this window.
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
  return dirs
}

export function subscribeDocTrust(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === CHANGE_EVENT) listener()
  }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener)
    window.removeEventListener("storage", onStorage)
  }
}
