/**
 * Shared helpers for displaying file paths and classifying diffs in the
 * changed-files UIs (the per-user-message navigator and the per-reply artifacts
 * card). Extracted so both call sites stay in sync.
 */

/** True when a unified diff represents a file deletion. */
export function isRemovedFileDiff(diff: string | null): boolean {
  if (!diff) return false
  return (
    /^\*\*\* Delete File:\s+/m.test(diff) ||
    /^deleted file mode\b/m.test(diff) ||
    /^\+\+\+\s+\/dev\/null$/m.test(diff)
  )
}

/**
 * True when a unified diff represents a newly created file. Covers the three
 * shapes our diff builders emit: apply_patch `*** Add File:`, git `new file
 * mode`, and the `--- /dev/null` header the `write` op synthesizes. An `edit`
 * with an empty old string does NOT match — `generateUnifiedDiff` still writes
 * an `--- a/<path>` header for those, so this only fires on genuine creations.
 */
export function isAddedFileDiff(diff: string | null): boolean {
  if (!diff) return false
  return (
    /^\*\*\* Add File:\s+/m.test(diff) ||
    /^new file mode\b/m.test(diff) ||
    /^---\s+\/dev\/null$/m.test(diff)
  )
}

/** Normalize backslashes to forward slashes for display/comparison. */
export function normalizeSlashPath(path: string): string {
  return path.replace(/\\/g, "/")
}

const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/

/** True when a path is absolute (POSIX `/…` or Windows `C:\…` / `C:/…`). */
export function isAbsoluteFilePath(path: string): boolean {
  const normalized = normalizeSlashPath(path)
  return normalized.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(normalized)
}

/**
 * Resolve a session file path to an absolute filesystem path for reveal-in-
 * file-manager. Absolute paths pass through (slash-normalized); relative ones
 * (e.g. Codex's cwd-relative `src/foo.ts`) are joined onto `folderPath`.
 * Returns null when the result cannot be made absolute (relative path with no
 * active folder) so callers can skip the reveal instead of opening a bad path.
 */
export function toAbsoluteFilePath(
  filePath: string,
  folderPath?: string
): string | null {
  const normalized = normalizeSlashPath(filePath)
  if (isAbsoluteFilePath(normalized)) return normalized
  if (!folderPath) return null

  const base = normalizeSlashPath(folderPath).replace(/\/+$/, "")
  if (!base) return null

  return `${base}/${normalized.replace(/^\.\/+/, "")}`
}

/**
 * Render `filePath` relative to `folderPath` when it lives inside that folder;
 * otherwise return the normalized absolute path unchanged.
 */
export function toFolderRelativePath(
  filePath: string,
  folderPath?: string
): string {
  const normalizedFilePath = normalizeSlashPath(filePath)
  if (!folderPath) return normalizedFilePath

  const normalizedFolderPath = normalizeSlashPath(folderPath).replace(
    /\/+$/,
    ""
  )
  if (!normalizedFolderPath) return normalizedFilePath

  const folderPrefix = `${normalizedFolderPath}/`

  // Windows file systems are case-insensitive, and an agent can report a path
  // whose drive-letter / segment casing differs from the stored folder path
  // (e.g. `c:\repo\…` vs `C:\Repo`). Compare case-insensitively when the folder
  // is a Windows drive path so the prefix still strips; the returned slice
  // keeps the ORIGINAL casing. POSIX stays case-sensitive (distinct dirs).
  // Test `folderPrefix` (not the trailing-slash-trimmed folder) so a drive-root
  // workspace like `C:\` — trimmed to `C:`, which fails the regex — is still
  // detected as Windows via its re-added slash (`C:/`).
  const isWindows = WINDOWS_ABSOLUTE_PATH.test(folderPrefix)
  const fileForCompare = isWindows
    ? normalizedFilePath.toLowerCase()
    : normalizedFilePath
  const prefixForCompare = isWindows ? folderPrefix.toLowerCase() : folderPrefix

  if (fileForCompare.startsWith(prefixForCompare)) {
    return normalizedFilePath.slice(folderPrefix.length)
  }

  return normalizedFilePath
}

/** The trailing file name of a (already slash-normalized) display path. */
export function fileNameOf(displayPath: string): string {
  const lastSlash = displayPath.lastIndexOf("/")
  return lastSlash >= 0 ? displayPath.slice(lastSlash + 1) : displayPath
}

/**
 * Build concise single-line display labels for a turn's changed files: unique
 * basenames render as the filename alone, while colliding basenames add only
 * the shortest distinguishing trailing parent segments (e.g. `settings/page.tsx`
 * vs `mobile/page.tsx`). Paths must already be slash-normalized (as returned by
 * {@link toFolderRelativePath}).
 */
export function buildDisambiguatedFileLabels(
  displayPaths: readonly string[]
): string[] {
  const labels = displayPaths.map((p) => fileNameOf(p))
  const byName = new Map<string, number[]>()
  for (let i = 0; i < displayPaths.length; i++) {
    const name = labels[i]
    const group = byName.get(name)
    if (group) group.push(i)
    else byName.set(name, [i])
  }

  for (const indices of byName.values()) {
    if (indices.length < 2) continue
    const distinctPaths = new Set(indices.map((i) => displayPaths[i]))
    if (distinctPaths.size < 2) continue

    const segments = new Map<number, string[]>()
    const depths = new Map<number, number>()
    for (const i of indices) {
      const segs = displayPaths[i].split("/").filter(Boolean)
      segments.set(i, segs)
      depths.set(i, Math.min(segs.length, 2))
    }

    const candidateFor = (i: number): string => {
      const segs = segments.get(i)!
      if (segs.length === 0) return displayPaths[i]
      return segs.slice(-depths.get(i)!).join("/")
    }

    while (true) {
      const buckets = new Map<string, number[]>()
      for (const i of indices) {
        const candidate = candidateFor(i)
        const bucket = buckets.get(candidate)
        if (bucket) bucket.push(i)
        else buckets.set(candidate, [i])
      }

      let progressed = false
      for (const bucket of buckets.values()) {
        if (bucket.length < 2) continue
        const bucketPaths = new Set(bucket.map((i) => displayPaths[i]))
        if (bucketPaths.size < 2) continue
        for (const i of bucket) {
          const segs = segments.get(i)!
          const current = depths.get(i)!
          if (current < segs.length) {
            depths.set(i, current + 1)
            progressed = true
          }
        }
      }
      if (!progressed) break
    }

    const finalBuckets = new Map<string, number[]>()
    for (const i of indices) {
      const candidate = candidateFor(i)
      const bucket = finalBuckets.get(candidate)
      if (bucket) bucket.push(i)
      else finalBuckets.set(candidate, [i])
    }

    for (const [candidate, bucket] of finalBuckets) {
      const bucketPaths = new Set(bucket.map((i) => displayPaths[i]))
      if (bucketPaths.size > 1) {
        for (const i of bucket) labels[i] = displayPaths[i]
      } else {
        for (const i of bucket) labels[i] = candidate
      }
    }
  }

  return labels
}
