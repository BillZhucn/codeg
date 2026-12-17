import type { ParsedDiffRow } from "@/components/diff/unified-diff-preview"
import type {
  ForgeChangedFile,
  ForgeComment,
  ForgeReview,
  ForgeReviewActivity,
  ForgeReviewThread,
} from "@/lib/types"

export type TimelineEntry =
  | {
      kind: "comment"
      key: string
      sortAt: string | null
      comment: ForgeComment
    }
  | {
      kind: "review"
      key: string
      sortAt: string | null
      review: ForgeReview
      threads: ForgeReviewThread[]
    }
  | {
      kind: "thread"
      key: string
      sortAt: string | null
      thread: ForgeReviewThread
    }

export function normalizeReviewPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "")
}

export function formatThreadLineLabel(
  thread: Pick<ForgeReviewThread, "line" | "start_line" | "original_line">
): string | null {
  const end = thread.line ?? thread.original_line
  if (end == null) return null
  if (thread.start_line != null && thread.start_line !== end) {
    return `L${thread.start_line}–L${end}`
  }
  return `L${end}`
}

function parseTimestampMs(iso: string | null): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Merge issue/PR conversation comments, submitted reviews, and line-anchored
 * review threads into one chronological timeline matching GitHub's PR view.
 *
 * - Thread comments are deduplicated against plain comments (needed for GitLab
 *   where `/notes` includes `DiffNote` entries alongside `/discussions`).
 * - Threads whose `review_id` matches a review are grouped inside that review;
 *   remaining threads appear as standalone timeline entries.
 * - Empty `commented` reviews with zero attached threads are omitted.
 */
export function buildConversationTimeline(
  comments: ForgeComment[],
  activity: ForgeReviewActivity | null
): TimelineEntry[] {
  if (activity == null) {
    return comments.map((comment) => ({
      kind: "comment",
      key: `comment-${comment.id}`,
      sortAt: comment.created_at,
      comment,
    }))
  }

  const threadCommentIds = new Set<string>()
  for (const thread of activity.threads) {
    for (const c of thread.comments) {
      threadCommentIds.add(c.id)
    }
  }

  const reviewIds = new Set(activity.reviews.map((r) => r.id))
  const threadsByReviewId = new Map<string, ForgeReviewThread[]>()
  const standaloneThreads: ForgeReviewThread[] = []

  for (const thread of activity.threads) {
    const rid = thread.review_id ?? thread.comments[0]?.review_id ?? null
    if (rid != null && reviewIds.has(rid)) {
      const bucket = threadsByReviewId.get(rid)
      if (bucket) {
        bucket.push(thread)
      } else {
        threadsByReviewId.set(rid, [thread])
      }
    } else {
      standaloneThreads.push(thread)
    }
  }

  const indexed: Array<{
    entry: TimelineEntry
    index: number
    ms: number | null
  }> = []

  const pushEntry = (entry: TimelineEntry) => {
    indexed.push({
      entry,
      index: indexed.length,
      ms: parseTimestampMs(entry.sortAt),
    })
  }

  for (const comment of comments) {
    if (threadCommentIds.has(comment.id)) continue
    pushEntry({
      kind: "comment",
      key: `comment-${comment.id}`,
      sortAt: comment.created_at,
      comment,
    })
  }

  for (const review of activity.reviews) {
    const attached = threadsByReviewId.get(review.id) ?? []
    if (
      review.verdict === "commented" &&
      review.body.trim() === "" &&
      attached.length === 0
    ) {
      continue
    }
    pushEntry({
      kind: "review",
      key: `review-${review.id}`,
      sortAt: review.submitted_at,
      review,
      threads: attached,
    })
  }

  for (const thread of standaloneThreads) {
    pushEntry({
      kind: "thread",
      key: `thread-${thread.id}`,
      sortAt: thread.comments[0]?.created_at ?? null,
      thread,
    })
  }

  indexed.sort((a, b) => {
    if (a.ms != null && b.ms != null) {
      if (a.ms !== b.ms) return a.ms - b.ms
      return a.index - b.index
    }
    if (a.ms == null && b.ms == null) return a.index - b.index
    return a.ms == null ? 1 : -1
  })

  return indexed.map((item) => item.entry)
}

/**
 * Group review threads by matching file in the changed-files list (covering
 * renames via `previous_path`), separating threads on files absent from the
 * currently loaded file list.
 */
export function groupThreadsByFile(
  threads: ForgeReviewThread[],
  files: ForgeChangedFile[]
): {
  byFilePath: Map<string, ForgeReviewThread[]>
  unmatchedByPath: Map<string, ForgeReviewThread[]>
} {
  const byFilePath = new Map<string, ForgeReviewThread[]>()
  const unmatchedByPath = new Map<string, ForgeReviewThread[]>()

  const currentByNorm = new Map<string, string>()
  const previousByNorm = new Map<string, string>()
  for (const file of files) {
    currentByNorm.set(normalizeReviewPath(file.path), file.path)
    if (file.previous_path) {
      previousByNorm.set(normalizeReviewPath(file.previous_path), file.path)
    }
  }

  for (const thread of threads) {
    const norm = normalizeReviewPath(thread.path)
    const matched = currentByNorm.get(norm) ?? previousByNorm.get(norm)
    if (matched != null) {
      const bucket = byFilePath.get(matched)
      if (bucket) bucket.push(thread)
      else byFilePath.set(matched, [thread])
    } else {
      const key = norm || thread.path
      const bucket = unmatchedByPath.get(key)
      if (bucket) bucket.push(thread)
      else unmatchedByPath.set(key, [thread])
    }
  }

  return { byFilePath, unmatchedByPath }
}

/**
 * Whether a review thread anchors directly after `row` in a unified diff.
 * Outdated threads whose active `line` is null are intentionally left
 * unanchored so they render with their own historical `diff_hunk` snippet.
 */
export function matchThreadToDiffRow(
  thread: ForgeReviewThread,
  row: ParsedDiffRow
): boolean {
  if (thread.is_outdated && thread.line == null) return false
  const targetLine = thread.line ?? thread.original_line
  if (targetLine == null) return false
  if (thread.side === "left") {
    return row.oldLine === targetLine
  }
  return row.newLine === targetLine
}

export interface DiffHunkSnippetLine {
  kind: "header" | "add" | "del" | "context"
  text: string
}

export function parseDiffHunkSnippet(
  diffHunk: string,
  maxLines = 8
): DiffHunkSnippetLine[] {
  const rawLines = diffHunk
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ""))
  if (rawLines.length === 0) return []

  const contentLines = rawLines[0]?.startsWith("@@")
    ? rawLines.slice(1)
    : rawLines
  const chosen =
    contentLines.length > 0
      ? contentLines.slice(-maxLines)
      : rawLines.slice(-maxLines)

  return chosen.map((line) => {
    if (line.startsWith("@@")) return { kind: "header", text: line }
    if (line.startsWith("+")) return { kind: "add", text: line }
    if (line.startsWith("-")) return { kind: "del", text: line }
    return { kind: "context", text: line }
  })
}
