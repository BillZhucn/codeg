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

/** Tests only. */
export function resetFilePanelControlsForTests(): void {
  publishedPanel.clear()
  publishedChildFind.clear()
  inPlaceDiffTabIds.clear()
  emit()
}
