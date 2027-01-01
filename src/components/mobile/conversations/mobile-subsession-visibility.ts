import { waitsForBackgroundWork } from "@/lib/background-work"
import type { ConversationStop } from "@/lib/agent-contract"
import type { AttentionKind } from "@/lib/conversation-attention"
import type { DbConversationSummary } from "@/lib/types"

import {
  MAX_MOBILE_SUBSESSION_DEPTH,
  type ConversationRowData,
} from "../rows/conversation-row"

export interface MobileSubsessionNodeInfo {
  id: number
  childCount: number
  activeChildCount: number
  /** Non-null on top-level roots whose inbox entry names a waiting child. */
  waitingChildId: number | null
}

export interface MobileSubsessionPeekContext {
  expandedIds: ReadonlySet<number>
  childrenByParent: ReadonlyMap<number, readonly DbConversationSummary[]>
  loadingParentIds: ReadonlySet<number>
  failedParentIds: ReadonlySet<number>
  attention: ReadonlyMap<number, AttentionKind> | null
  stops: Readonly<Record<number, ConversationStop | undefined>>
  selectedId: number | null
  /** Live inbox connection: when false (offline/cached snapshot), running
   *  flags may be stale and subtrees cannot be auto-fetched. */
  live: boolean
  activeAncestorIds: ReadonlySet<number>
  selectedAncestorIds: ReadonlySet<number>
}

export interface MobileSubsessionDisplayState {
  canToggle: boolean
  expanded: boolean
  showLoadingRow: boolean
  visibleKids: readonly DbConversationSummary[]
}

/** Combine persisted `parentByConversationId` with currently loaded subtrees so
 *  ancestor walks stay O(depth) without scanning `childrenByParent`. */
export function buildMobileParentLookup(
  parentByConversationId: ReadonlyMap<number, number>,
  childrenByParent: ReadonlyMap<number, readonly DbConversationSummary[]>
): ReadonlyMap<number, number> {
  if (childrenByParent.size === 0) return parentByConversationId
  const lookup = new Map<number, number>(parentByConversationId)
  for (const [parentId, kids] of childrenByParent) {
    for (const kid of kids) {
      lookup.set(kid.id, parentId)
    }
  }
  return lookup
}

function collectAncestors(
  targetId: number,
  parentLookup: ReadonlyMap<number, number>,
  out: Set<number>
): void {
  const seen = new Set<number>([targetId])
  let cursor = targetId
  for (let step = 0; step < MAX_MOBILE_SUBSESSION_DEPTH + 1; step += 1) {
    const pid = parentLookup.get(cursor)
    if (pid == null || seen.has(pid)) break
    seen.add(pid)
    out.add(pid)
    cursor = pid
  }
}

/** Precompute ancestor sets for all attention, stop, waiting-child, and
 *  selected targets so per-row visibility checks are O(1). */
export function buildMobileAncestorSets({
  parentLookup,
  attention,
  stops,
  visibleRoots,
  selectedId,
}: {
  parentLookup: ReadonlyMap<number, number>
  attention: ReadonlyMap<number, AttentionKind> | null
  stops: Readonly<Record<number, ConversationStop | undefined>>
  visibleRoots: readonly ConversationRowData[]
  selectedId: number | null
}): {
  activeAncestorIds: ReadonlySet<number>
  selectedAncestorIds: ReadonlySet<number>
} {
  const activeAncestorIds = new Set<number>()
  const selectedAncestorIds = new Set<number>()

  if (attention) {
    for (const id of attention.keys()) {
      collectAncestors(id, parentLookup, activeAncestorIds)
    }
  }
  for (const [rawId, stop] of Object.entries(stops)) {
    if (stop == null) continue
    const id = Number(rawId)
    if (Number.isSafeInteger(id)) {
      collectAncestors(id, parentLookup, activeAncestorIds)
    }
  }
  for (const root of visibleRoots) {
    if (root.waitingChildId != null) {
      collectAncestors(root.waitingChildId, parentLookup, activeAncestorIds)
    }
  }
  if (selectedId != null) {
    collectAncestors(selectedId, parentLookup, selectedAncestorIds)
  }

  return { activeAncestorIds, selectedAncestorIds }
}

function childNodeInfoOf(
  child: DbConversationSummary
): MobileSubsessionNodeInfo {
  return {
    id: child.id,
    childCount: child.child_count,
    activeChildCount: child.running_child_count ?? 0,
    waitingChildId: null,
  }
}

/** Whether a loaded sub-session row must remain visible (peeked) even while its
 *  parent is collapsed: it is running, waiting on user input, stopped, open
 *  beside the list, or leads to a descendant that is. */
export function isChildRowLockedVisible(
  child: DbConversationSummary,
  waitingChildId: number | null,
  ctx: MobileSubsessionPeekContext,
  visited: Set<number> = new Set()
): boolean {
  if (visited.has(child.id)) return false
  if (
    waitingChildId === child.id ||
    ctx.attention?.has(child.id) === true ||
    ctx.stops[child.id] != null ||
    (ctx.selectedId != null && ctx.selectedId === child.id) ||
    (ctx.live &&
      (child.status === "in_progress" || waitsForBackgroundWork(child)))
  ) {
    return true
  }
  visited.add(child.id)
  const hasLockedDescendant = hasActiveOrSelectedMobileDescendant(
    childNodeInfoOf(child),
    waitingChildId,
    ctx,
    visited
  )
  visited.delete(child.id)
  return hasLockedDescendant
}

/** True when `node` currently has a running, waiting, stopped, or selected
 *  descendant (loaded in `childrenByParent`, or reported by unloaded counts /
 *  ancestor indexes). Mirrors the desktop sidebar's active-descendant peek. */
export function hasActiveOrSelectedMobileDescendant(
  node: MobileSubsessionNodeInfo,
  waitingChildId: number | null,
  ctx: MobileSubsessionPeekContext,
  visited: Set<number> = new Set()
): boolean {
  if (node.childCount <= 0 && !ctx.childrenByParent.has(node.id)) {
    return false
  }
  if (
    node.waitingChildId != null ||
    ctx.activeAncestorIds.has(node.id) ||
    ctx.selectedAncestorIds.has(node.id)
  ) {
    return true
  }
  const kids = ctx.childrenByParent.get(node.id)
  if (kids === undefined) {
    return ctx.live && node.activeChildCount > 0
  }
  visited.add(node.id)
  let hasLockedKid = false
  for (const kid of kids) {
    if (isChildRowLockedVisible(kid, waitingChildId, ctx, visited)) {
      hasLockedKid = true
      break
    }
  }
  visited.delete(node.id)
  if (hasLockedKid) return true
  return (
    ctx.loadingParentIds.has(node.id) && ctx.live && node.activeChildCount > 0
  )
}

/**
 * Resolve a row's sub-session toggle state, loading placeholder visibility,
 * and visible direct children.
 *
 * Mirrors the desktop sidebar: collapsed parents automatically peek running /
 * waiting / stopped / selected sub-sessions while keeping settled historical
 * siblings collapsed. When every direct child is already locked visible (e.g.
 * 1/1 running), the toggle pill is hidden so it never becomes a no-op control.
 */
export function resolveMobileSubsessionDisplay(
  node: MobileSubsessionNodeInfo,
  waitingChildId: number | null,
  depth: number,
  ctx: MobileSubsessionPeekContext
): MobileSubsessionDisplayState {
  if (depth >= MAX_MOBILE_SUBSESSION_DEPTH || node.childCount <= 0) {
    return {
      canToggle: false,
      expanded: false,
      showLoadingRow: false,
      visibleKids: [],
    }
  }

  const isManuallyExpanded = ctx.expandedIds.has(node.id)
  const kids = ctx.childrenByParent.get(node.id)
  const isLoading = ctx.loadingParentIds.has(node.id)
  const isFailed = ctx.failedParentIds.has(node.id)

  if (kids === undefined || (kids.length === 0 && isLoading)) {
    if (isManuallyExpanded) {
      return {
        canToggle: true,
        expanded: true,
        showLoadingRow: true,
        visibleKids: [],
      }
    }
    const hasActive = hasActiveOrSelectedMobileDescendant(
      node,
      waitingChildId,
      ctx
    )
    const peeking = hasActive && (ctx.live || isLoading || isFailed)
    return {
      canToggle: !(peeking && node.childCount <= 1),
      expanded: false,
      showLoadingRow: peeking,
      visibleKids: [],
    }
  }

  if (kids.length === 0) {
    return {
      canToggle: false,
      expanded: false,
      showLoadingRow: false,
      visibleKids: [],
    }
  }

  const visibleKids = isManuallyExpanded
    ? kids
    : kids.filter((kid) => isChildRowLockedVisible(kid, waitingChildId, ctx))

  if (isLoading && isManuallyExpanded) {
    return {
      canToggle: true,
      expanded: true,
      showLoadingRow: false,
      visibleKids,
    }
  }

  const allShown =
    (!isLoading || kids.length >= node.childCount) &&
    visibleKids.length === kids.length
  const hasCollapsibleVisible = visibleKids.some(
    (kid) => !isChildRowLockedVisible(kid, waitingChildId, ctx)
  )
  const canToggle = !allShown || hasCollapsibleVisible
  const expanded = canToggle && allShown
  return {
    canToggle,
    expanded,
    showLoadingRow: false,
    visibleKids,
  }
}

/** Collect every visible parent (manually expanded OR auto-peeking active /
 *  selected descendants) whose direct children have not been fetched yet. */
export function collectEligibleMobileSubsessionParents(
  visibleRoots: readonly ConversationRowData[],
  ctx: MobileSubsessionPeekContext
): number[] {
  const eligibleIds: number[] = []
  const eligibleSet = new Set<number>()
  const visited = new Set<number>()

  const collect = (
    node: MobileSubsessionNodeInfo,
    waitingChildId: number | null,
    depth: number
  ) => {
    if (depth >= MAX_MOBILE_SUBSESSION_DEPTH || node.childCount <= 0) return
    if (visited.has(node.id)) return
    visited.add(node.id)

    const isManuallyExpanded = ctx.expandedIds.has(node.id)
    const wantsChildren =
      isManuallyExpanded ||
      hasActiveOrSelectedMobileDescendant(node, waitingChildId, ctx)
    if (!wantsChildren) return

    const kids = ctx.childrenByParent.get(node.id)
    if (kids === undefined) {
      if (!eligibleSet.has(node.id)) {
        eligibleSet.add(node.id)
        eligibleIds.push(node.id)
      }
      return
    }

    const visibleKids = isManuallyExpanded
      ? kids
      : kids.filter((kid) => isChildRowLockedVisible(kid, waitingChildId, ctx))
    for (const kid of visibleKids) {
      collect(childNodeInfoOf(kid), waitingChildId, depth + 1)
    }
  }

  for (const root of visibleRoots) {
    collect(
      {
        id: root.id,
        childCount: root.childCount,
        activeChildCount: root.activeChildCount,
        waitingChildId: root.waitingChildId,
      },
      root.waitingChildId,
      0
    )
  }
  return eligibleIds
}
