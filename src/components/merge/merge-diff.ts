/**
 * Line-level diff engine for three-way merge.
 *
 * Computes diffs between base↔ours and base↔theirs, then aligns
 * them into MergeHunks classified as left-only, right-only, or conflict.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DiffHunk {
  /** Start index in the "old" (base) array, 0-based */
  baseStart: number
  /** Number of lines removed from base (0 = pure insertion) */
  baseCount: number
  /** Replacement lines from the "new" side */
  newLines: string[]
}

export type HunkStatus = "pending" | "applied" | "ignored"

interface MergeSide {
  /** First actual change on this side, used to position its gutter action. */
  firstEdit: DiffHunk
  /** Whole choice, including unchanged lines covered by the other side. */
  newLines: string[]
}

export interface MergeHunk {
  id: string
  /** Start index in base lines, 0-based */
  baseStart: number
  /** Number of base lines covered */
  baseCount: number
  /** Diff hunk from ours (left) side, null if unchanged */
  leftHunk: MergeSide | null
  /** Diff hunk from theirs (right) side, null if unchanged */
  rightHunk: MergeSide | null
  type: "left-only" | "right-only" | "conflict"
}

// ---------------------------------------------------------------------------
// LCS-based line diff
// ---------------------------------------------------------------------------

/**
 * Compute the Longest Common Subsequence table for two string arrays.
 * Returns a 2D array where dp[i][j] = LCS length for a[0..i-1], b[0..j-1].
 */
function lcsTable(a: string[], b: string[]): number[][] {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0)
  )
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
      }
    }
  }
  return dp
}

/**
 * Backtrack the LCS table to produce edit operations.
 * Returns an array of { type, aIdx, bIdx } entries.
 */
interface EditOp {
  type: "equal" | "delete" | "insert"
  aIdx: number // index in a (-1 for insert)
  bIdx: number // index in b (-1 for delete)
}

function backtrackLCS(a: string[], b: string[], dp: number[][]): EditOp[] {
  const ops: EditOp[] = []
  let i = a.length
  let j = b.length

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      ops.push({ type: "equal", aIdx: i - 1, bIdx: j - 1 })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      ops.push({ type: "insert", aIdx: -1, bIdx: j - 1 })
      j--
    } else {
      ops.push({ type: "delete", aIdx: i - 1, bIdx: -1 })
      i--
    }
  }

  return ops.reverse()
}

/**
 * Compute line-level diff hunks between old (a) and new (b) arrays.
 */
export function computeLineDiff(a: string[], b: string[]): DiffHunk[] {
  const dp = lcsTable(a, b)
  const ops = backtrackLCS(a, b, dp)

  const hunks: DiffHunk[] = []
  let idx = 0

  while (idx < ops.length) {
    const op = ops[idx]

    if (op.type === "equal") {
      idx++
      continue
    }

    // Start of a change region
    let baseStart = op.type === "delete" ? op.aIdx : -1
    let baseCount = 0
    const newLines: string[] = []

    while (idx < ops.length && ops[idx].type !== "equal") {
      const cur = ops[idx]
      if (cur.type === "delete") {
        if (baseStart === -1) baseStart = cur.aIdx
        baseCount++
      } else {
        // insert
        if (baseStart === -1) {
          // Pure insertion — position it at the next base line
          // Find the previous equal op's aIdx + 1, or 0
          baseStart = findInsertionPoint(ops, idx)
        }
        newLines.push(b[cur.bIdx])
      }
      idx++
    }

    hunks.push({ baseStart, baseCount, newLines })
  }

  return hunks
}

/**
 * For a pure insertion (no deletes in this hunk), determine
 * where in the base array to anchor it.
 */
function findInsertionPoint(ops: EditOp[], currentIdx: number): number {
  // Walk backwards to find the last "equal" or "delete" op
  for (let k = currentIdx - 1; k >= 0; k--) {
    if (ops[k].type === "equal" || ops[k].type === "delete") {
      return ops[k].aIdx + 1
    }
  }
  // If nothing found, insert at start
  return 0
}

// ---------------------------------------------------------------------------
// Three-way merge hunk computation
// ---------------------------------------------------------------------------

// Both choices must cover the same base interval. Replay just this side's
// edits and keep the original lines between and around them.
function projectSide(
  base: string[],
  start: number,
  end: number,
  edits: DiffHunk[]
): MergeSide | null {
  if (!edits.length) return null
  const newLines: string[] = []
  let cursor = start
  for (const edit of edits) {
    while (cursor < edit.baseStart) newLines.push(base[cursor++])
    for (const line of edit.newLines) newLines.push(line)
    cursor = edit.baseStart + edit.baseCount
  }
  while (cursor < end) newLines.push(base[cursor++])
  return { firstEdit: edits[0], newLines }
}

/** Group overlapping edits into independent choices in base order. */
export function computeMergeHunks(
  base: string,
  ours: string,
  theirs: string
): MergeHunk[] {
  const baseLines = base.split("\n")
  const left = computeLineDiff(baseLines, ours.split("\n"))
  const right = computeLineDiff(baseLines, theirs.split("\n"))
  const edits = [
    ...left.map((hunk) => ({ hunk, side: "left" as const })),
    ...right.map((hunk) => ({ hunk, side: "right" as const })),
  ].sort((a, b) => a.hunk.baseStart - b.hunk.baseStart)

  const hunks: MergeHunk[] = []
  let index = 0
  while (index < edits.length) {
    const start = edits[index].hunk.baseStart
    let end = start
    const leftEdits: DiffHunk[] = []
    const rightEdits: DiffHunk[] = []

    // A pure insertion shares an anchor with edits at the same start, but
    // consumes zero lines. A different edit at the exclusive end stays separate.
    while (index < edits.length) {
      const { hunk, side } = edits[index]
      if (hunk.baseStart !== start && hunk.baseStart >= end) break
      if (side === "left") leftEdits.push(hunk)
      else rightEdits.push(hunk)
      end = Math.max(end, hunk.baseStart + hunk.baseCount)
      index++
    }

    const leftHunk = projectSide(baseLines, start, end, leftEdits)
    const rightHunk = projectSide(baseLines, start, end, rightEdits)
    const identical =
      leftHunk &&
      rightHunk &&
      leftHunk.newLines.length === rightHunk.newLines.length &&
      leftHunk.newLines.every((line, i) => line === rightHunk.newLines[i])

    // Identical edits can be applied once by the non-conflicting action.
    hunks.push({
      id: `hunk-${hunks.length}`,
      baseStart: start,
      baseCount: end - start,
      leftHunk,
      rightHunk: identical ? null : rightHunk,
      type: !leftHunk
        ? "right-only"
        : !rightHunk || identical
          ? "left-only"
          : "conflict",
    })
  }
  return hunks
}

// ---------------------------------------------------------------------------
// Result builder
// ---------------------------------------------------------------------------

export interface AppliedHunkInfo {
  id: string
  side: "left" | "right"
}

/**
 * Build the result content by starting from base and applying
 * hunks that have been accepted.
 *
 * @param base     Original base content
 * @param hunks    All merge hunks
 * @param applied  Map of hunk id → which side was applied
 */
export function buildResult(
  base: string,
  hunks: MergeHunk[],
  applied: Map<string, "left" | "right">
): string {
  const baseLines = base.split("\n")
  const result: string[] = []
  let baseIdx = 0

  // Process hunks in order of baseStart
  const sorted = [...hunks].sort((a, b) => a.baseStart - b.baseStart)

  for (const hunk of sorted) {
    const side = applied.get(hunk.id)
    if (!side) continue
    const selected = side === "left" ? hunk.leftHunk : hunk.rightHunk
    if (!selected) continue

    // Includes unchanged lines and any skipped regions since the last choice.
    while (baseIdx < hunk.baseStart) result.push(baseLines[baseIdx++])
    for (const line of selected.newLines) result.push(line)
    baseIdx = hunk.baseStart + hunk.baseCount
  }

  // Copy remaining base lines
  while (baseIdx < baseLines.length) {
    result.push(baseLines[baseIdx])
    baseIdx++
  }

  return result.join("\n")
}
