"use client"

import { useEffect, useSyncExternalStore } from "react"

export interface FileDiffStats {
  additions: number
  deletions: number
}

export interface FilePanelControls {
  /** Current 1-based cursor line in the active Monaco editor, when mounted. */
  cursorLine: number | null
  /** Live uncommitted additions/deletions against HEAD for a tracked text file. */
  gitDiffStats: FileDiffStats | null
  /** In-place working-tree diff toggle (`显示更改` / `隐藏更改`). */
  changesToggle: {
    active: boolean
    available: boolean
    toggle: () => void
  } | null
  /** Trigger in-file search (`Ctrl/Cmd+F`) across Monaco, Diff, Markdown, or PDF. */
  find: {
    active: boolean
    trigger: () => void
  } | null
  /** Word-wrap toggle published when Monaco is active. */
  wordWrap: {
    on: boolean
    toggle: () => void
  } | null
}

const publishedPanel = new Map<string, FilePanelControls>()
const publishedChildFind = new Map<
  string,
  { active: boolean; trigger: () => void }
>()
const inPlaceDiffTabIds = new Set<string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function usePublishFilePanelControls(
  tabId: string | null,
  controls: FilePanelControls | null
): void {
  useEffect(() => {
    if (!tabId || !controls) return
    publishedPanel.set(tabId, controls)
    emit()
    return () => {
      if (publishedPanel.get(tabId) !== controls) return
      publishedPanel.delete(tabId)
      emit()
    }
  }, [controls, tabId])
}

/**
 * Allows nested non-Monaco viewers (Markdown preview, PDF viewer, DiffViewer)
 * to register their own in-document find trigger for `tabId`, overriding or
 * supplying `find` while mounted.
 */
export function usePublishFileTabFind(
  tabId: string | null,
  find: { active: boolean; trigger: () => void } | null
): void {
  useEffect(() => {
    if (!tabId || !find) return
    publishedChildFind.set(tabId, find)
    emit()
    return () => {
      if (publishedChildFind.get(tabId) !== find) return
      publishedChildFind.delete(tabId)
      emit()
    }
  }, [find, tabId])
}

export function useFilePanelControls(
  tabId: string | null
): FilePanelControls | null {
  const base = useSyncExternalStore(
    subscribe,
    () => (tabId ? (publishedPanel.get(tabId) ?? null) : null),
    () => null
  )
  const childFind = useSyncExternalStore(
    subscribe,
    () => (tabId ? (publishedChildFind.get(tabId) ?? null) : null),
    () => null
  )
  if (!base && !childFind) return null
  if (!childFind) return base
  return {
    cursorLine: base?.cursorLine ?? null,
    gitDiffStats: base?.gitDiffStats ?? null,
    changesToggle: base?.changesToggle ?? null,
    wordWrap: base?.wordWrap ?? null,
    find: childFind,
  }
}

export function useInPlaceDiffActive(tabId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (tabId ? inPlaceDiffTabIds.has(tabId) : false),
    () => false
  )
}

export function setInPlaceDiffActive(tabId: string, active: boolean): void {
  const had = inPlaceDiffTabIds.has(tabId)
  if (active === had) return
  if (active) inPlaceDiffTabIds.add(tabId)
  else inPlaceDiffTabIds.delete(tabId)
  emit()
}

export function toggleInPlaceDiffActive(tabId: string): void {
  setInPlaceDiffActive(tabId, !inPlaceDiffTabIds.has(tabId))
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n")
}

export function splitDiffLines(text: string): string[] {
  if (!text) return []
  return normalizeLineEndings(text).split("\n")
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

export function computeLcsMatches(
  baseLines: string[],
  currentLines: string[],
  options?: { failOnSkippedRepeatedLines?: boolean }
): Array<{ baseIndex: number; currentIndex: number }> | null {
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

  const tokens: Array<{ baseIndex: number; currentIndex: number }> = []
  for (const [currentIndex, line] of currentLines.entries()) {
    const positions = basePositions.get(line)
    if (!positions) continue
    if (positions.length > MAX_MATCHES_PER_LINE) {
      if (options?.failOnSkippedRepeatedLines) return null
      continue
    }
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

  const matches: Array<{ baseIndex: number; currentIndex: number }> = []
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

function trimTrailingEmptyLine(lines: string[]): string[] {
  return lines.length > 0 && lines[lines.length - 1] === ""
    ? lines.slice(0, -1)
    : lines
}

export function computeGitDiffStats(
  baseContent: string,
  currentContent: string
): FileDiffStats | null {
  const MAX_TOTAL_LINES = 20_000
  if (baseContent === currentContent) return null
  if (
    normalizeLineEndings(baseContent) === normalizeLineEndings(currentContent)
  ) {
    return null
  }
  const baseLines = trimTrailingEmptyLine(splitDiffLines(baseContent))
  const currentLines = trimTrailingEmptyLine(splitDiffLines(currentContent))
  if (baseLines.length + currentLines.length > MAX_TOTAL_LINES) return null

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
  if (baseMiddle.length === 0 && currentMiddle.length === 0) return null
  if (baseMiddle.length === 0) {
    return { additions: currentMiddle.length, deletions: 0 }
  }
  if (currentMiddle.length === 0) {
    return { additions: 0, deletions: baseMiddle.length }
  }

  const matches = computeLcsMatches(baseMiddle, currentMiddle, {
    failOnSkippedRepeatedLines: true,
  })
  if (matches === null) return null
  const additions = Math.max(0, currentMiddle.length - matches.length)
  const deletions = Math.max(0, baseMiddle.length - matches.length)
  if (additions === 0 && deletions === 0) return null
  return { additions, deletions }
}

/** Tests only. */
export function resetFilePanelControlsForTests(): void {
  publishedPanel.clear()
  publishedChildFind.clear()
  inPlaceDiffTabIds.clear()
  emit()
}
