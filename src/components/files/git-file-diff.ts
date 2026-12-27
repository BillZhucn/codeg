export interface FileDiffStats {
  additions: number
  deletions: number
}

interface GitGutterLineMarkers {
  added: number[]
  modified: number[]
  deleted: number[]
}

const EMPTY_GIT_GUTTER_LINE_MARKERS: GitGutterLineMarkers = {
  added: [],
  modified: [],
  deleted: [],
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n")
}

function lowerBound(values: number[], target: number): number {
  let lo = 0
  let hi = values.length

  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }

  return lo
}

interface LineMatch {
  baseIndex: number
  currentIndex: number
}

function computeLcsMatches(
  baseLines: string[],
  currentLines: string[]
): LineMatch[] | null {
  const MAX_MATCHES_PER_LINE = 256
  const MAX_TOKENS = 200_000
  const basePositions = new Map<string, number[]>()

  for (const [index, line] of baseLines.entries()) {
    const positions = basePositions.get(line)
    if (positions) {
      positions.push(index)
    } else {
      basePositions.set(line, [index])
    }
  }

  const tokens: LineMatch[] = []
  for (const [currentIndex, line] of currentLines.entries()) {
    const positions = basePositions.get(line)
    if (!positions) continue
    if (positions.length > MAX_MATCHES_PER_LINE) return null
    for (let pos = positions.length - 1; pos >= 0; pos -= 1) {
      tokens.push({ baseIndex: positions[pos], currentIndex })
      if (tokens.length > MAX_TOKENS) return null
    }
  }

  if (tokens.length === 0) return []

  const tails: number[] = []
  const tailsTokenIndex: number[] = []
  const prevTokenIndex = Array<number>(tokens.length).fill(-1)

  for (const [tokenIndex, token] of tokens.entries()) {
    const len = lowerBound(tails, token.baseIndex)
    tails[len] = token.baseIndex
    tailsTokenIndex[len] = tokenIndex
    if (len > 0) {
      prevTokenIndex[tokenIndex] = tailsTokenIndex[len - 1]
    }
  }

  const matches: LineMatch[] = []
  let cursor = tailsTokenIndex[tails.length - 1]
  while (cursor >= 0) {
    const token = tokens[cursor]
    matches.push({
      baseIndex: token.baseIndex,
      currentIndex: token.currentIndex,
    })
    cursor = prevTokenIndex[cursor]
  }

  matches.reverse()
  return matches
}

interface GitFileChanges {
  hasUncommittedChanges: boolean
  gitDiffStats: FileDiffStats | null
  gitGutterLineMarkers: GitGutterLineMarkers
}

// Keep "changed" independent of whether the bounded diff can produce reliable
// line numbers. The full diff viewer must still be available after a bailout.
const NO_DETAILS: GitFileChanges = {
  hasUncommittedChanges: true,
  gitDiffStats: null,
  gitGutterLineMarkers: EMPTY_GIT_GUTTER_LINE_MARKERS,
}
const CLEAN: GitFileChanges = { ...NO_DETAILS, hasUncommittedChanges: false }
const MAX_TOTAL_LINES = 20_000

interface ChangedLines {
  offset: number
  baseLength: number
  currentLength: number
  matches: LineMatch[]
}

function changedLines(
  baseLines: string[],
  currentLines: string[]
): ChangedLines | null {
  // Remove shared edges before applying the repetition cap. Otherwise an
  // unchanged run of hundreds of identical lines can look like one huge edit.
  let prefixLen = 0
  const minLen = Math.min(baseLines.length, currentLines.length)
  while (
    prefixLen < minLen &&
    baseLines[prefixLen] === currentLines[prefixLen]
  ) {
    prefixLen += 1
  }

  let baseEnd = baseLines.length
  let currentEnd = currentLines.length
  while (
    baseEnd > prefixLen &&
    currentEnd > prefixLen &&
    baseLines[baseEnd - 1] === currentLines[currentEnd - 1]
  ) {
    baseEnd -= 1
    currentEnd -= 1
  }

  const baseMiddle = baseLines.slice(prefixLen, baseEnd)
  const currentMiddle = currentLines.slice(prefixLen, currentEnd)
  const matches = computeLcsMatches(baseMiddle, currentMiddle)
  if (!matches) return null
  return {
    offset: prefixLen,
    baseLength: baseMiddle.length,
    currentLength: currentMiddle.length,
    matches,
  }
}

export function computeGitFileChanges(
  baseContent: string | undefined,
  currentContent: string
): GitFileChanges {
  if (baseContent === undefined || baseContent === currentContent) return CLEAN
  const base = normalizeLineEndings(baseContent)
  const current = normalizeLineEndings(currentContent)
  if (base === current) return CLEAN

  const baseLines = base ? base.split("\n") : []
  const currentLines = current ? current.split("\n") : []
  const baseRows = baseLines.length
  const currentRows = currentLines.length
  const baseTerminated = base.endsWith("\n")
  const currentTerminated = current.endsWith("\n")
  // Git counts a final newline as a terminator. Monaco has an extra row for it.
  if (baseTerminated) baseLines.pop()
  if (currentTerminated) currentLines.pop()
  if (baseLines.length + currentLines.length > MAX_TOTAL_LINES)
    return NO_DETAILS

  const diff = changedLines(baseLines, currentLines)
  if (!diff) return NO_DETAILS
  const additions = diff.currentLength - diff.matches.length
  const deletions = diff.baseLength - diff.matches.length
  const gitDiffStats = additions || deletions ? { additions, deletions } : null
  if (baseRows + currentRows > MAX_TOTAL_LINES)
    return { ...NO_DETAILS, gitDiffStats }

  // A shared terminal row is outside the changed middle. Only when one side
  // gained or lost a terminator does the editor need a different alignment.
  let editorDiff: ChangedLines | null = diff
  if (baseTerminated !== currentTerminated) {
    if (baseTerminated) baseLines.push("")
    else currentLines.push("")
    editorDiff = changedLines(baseLines, currentLines)
  }
  return {
    hasUncommittedChanges: true,
    gitDiffStats,
    gitGutterLineMarkers: editorDiff
      ? gutterMarkers(editorDiff, currentRows)
      : EMPTY_GIT_GUTTER_LINE_MARKERS,
  }
}

// Match offsets are zero-based within the changed middle. Gutter rows are
// one-based in the full current file. A deletion is anchored to the next
// surviving row or the last available row at EOF.
function gutterMarkers(
  { matches, offset, baseLength, currentLength }: ChangedLines,
  currentRows: number
): GitGutterLineMarkers {
  const added: number[] = []
  const modified: number[] = []
  const deleted: number[] = []
  let baseStart = 0
  let currentStart = 0
  const end = { baseIndex: baseLength, currentIndex: currentLength }
  for (const { baseIndex, currentIndex } of [...matches, end]) {
    const removed = baseIndex > baseStart
    if (currentIndex > currentStart) {
      const target = removed ? modified : added
      for (let i = currentStart; i < currentIndex; i++) {
        target.push(offset + i + 1)
      }
    } else if (removed) {
      const anchor = Math.max(
        1,
        Math.min(currentRows, offset + currentIndex + 1)
      )
      if (deleted[deleted.length - 1] !== anchor) deleted.push(anchor)
    }
    baseStart = baseIndex + 1
    currentStart = currentIndex + 1
  }
  return { added, modified, deleted }
}
