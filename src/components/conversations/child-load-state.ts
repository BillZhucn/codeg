import type { SidebarChildLoadScheduler } from "@/lib/sidebar-child-loader"
import type { DbConversationSummary } from "@/lib/types"
import { mergeChildrenById } from "./sidebar-conversation-grouping"

type Children = Map<number, DbConversationSummary[]>

export interface ChildLoadResult {
  id: number
  seqAtRequest: number
  fetched?: DbConversationSummary[]
  failed?: boolean
}

// A placeholder routes live upserts into the cache while the request runs.
export function reserveChildRows(
  prev: Children,
  ids: readonly number[]
): Children {
  let next: Children | undefined
  for (const id of ids) {
    if ((next ?? prev).has(id)) continue
    next ??= new Map(prev)
    next.set(id, [])
  }
  return next ?? prev
}

export function mergeChildBatch(
  prev: Children,
  batch: readonly ChildLoadResult[],
  filterLive: (
    parentId: number,
    seq: number,
    rows: DbConversationSummary[]
  ) => DbConversationSummary[]
): Children {
  let next: Children | undefined
  for (const { id, fetched, failed, seqAtRequest } of batch) {
    const buffered = (next ?? prev).get(id)
    if (failed || !fetched) {
      // Keep live rows on failure. Remove only the empty loading placeholder.
      if (buffered?.length === 0) {
        next ??= new Map(prev)
        next.delete(id)
      }
      continue
    }
    const live = filterLive(id, seqAtRequest, fetched)
    next ??= new Map(prev)
    next.set(id, buffered?.length ? mergeChildrenById(live, buffered) : live)
  }
  return next ?? prev
}

export function updateParentIds(
  prev: ReadonlySet<number>,
  ids: readonly number[],
  action: "add" | "delete"
) {
  let next: Set<number> | undefined
  for (const id of ids) {
    if ((next ?? prev).has(id) === (action === "add")) continue
    next ??= new Set(prev)
    next[action](id)
  }
  return next ?? prev
}

export function updateFailedParents(
  prev: ReadonlySet<number>,
  batch: readonly ChildLoadResult[],
  scheduler: SidebarChildLoadScheduler
) {
  let next: Set<number> | undefined
  for (const { id, failed } of batch) {
    const exhausted = Boolean(failed) && scheduler.isAutoRetryExhausted(id)
    if ((next ?? prev).has(id) === exhausted) continue
    next ??= new Set(prev)
    if (exhausted) next.add(id)
    else next.delete(id)
  }
  return next ?? prev
}
