"use client"

/**
 * The live sub-agent behind a `get_delegation_status` row: whether this window
 * holds its connection, what it is parked on right now, and until when a usage
 * limit holds it.
 *
 * A status poll returns a SNAPSHOT — "running, awaiting your decision" at the
 * moment of the check — while the decision itself lives on the sub-agent's own
 * conversation as its open requests. Reading those is what lets the row offer
 * the prompt where it says "awaiting approval" (#973), and drop the claim once
 * the prompt is answered instead of repeating a stale poll until the next one.
 *
 * The task id is resolved through `DelegationProvider`'s workspace-wide
 * bindings, so it is only looked up once the backend has vouched for it
 * (`DelegationTaskRow.runningConfirmed`): a poll's `task_ids` are arguments the
 * model wrote, and another conversation's id must not pull that conversation's
 * sub-agent into this one.
 *
 * Tolerates rendering outside the providers — then there is no live state and
 * the row is exactly what the poll said.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react"

import { useDelegationStatusContext } from "@/components/message/delegation-status-index-context"
import {
  useOptionalConnectionStore,
  type ConnectionState,
} from "@/contexts/acp-connections-context"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import { usePausedUntil } from "@/hooks/use-paused-until"
import type { AgentRequest } from "@/lib/agent-contract"
import { blockingPrompts, type BlockingPrompts } from "@/lib/blocking-prompts"
import type { BadgeStatus, DelegationTaskRow } from "@/lib/delegation-status"
import type { AgentType } from "@/lib/types"
import { selectOpenRequests } from "@/stores/conversation-runtime/selectors"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime/store"

export interface DelegationTaskLive {
  /** The sub-agent's connection — what every answer is routed through. */
  childConnectionId: string | null
  agentType: AgentType | null
  /** What the running sub-agent is parked on right now, if anything. */
  prompts: BlockingPrompts | null
  /** This window KNOWS the sub-agent is not waiting on the user: it holds the
   *  running sub-agent, its transcript is loaded and has no open request, or
   *  the delegation has ended. `false` also when nothing is known — not
   *  attached, or its transcript not loaded yet — then only the polls
   *  speak. */
  notWaiting: boolean
  /** When the running sub-agent, stopped by a usage limit, goes on by
   *  itself. */
  pausedUntil: string | null
}

interface ConnectionLiveSlice {
  attached: boolean
  agentType: AgentType | null
  pendingComputerAccess?: ConnectionState["pendingComputerAccess"]
}

const DETACHED_SLICE: ConnectionLiveSlice = {
  attached: false,
  agentType: null,
}

/** Per-hook snapshot getter so streaming text tokens on the child connection do
 *  not re-render subscribed status rows when its blocking prompts have not
 *  changed, while keeping snapshot object references stable regardless of how
 *  many distinct child connections are mounted simultaneously. */
function createLiveSliceSnapshot(
  store: ReturnType<typeof useOptionalConnectionStore>,
  childConnectionId: string | null
): () => ConnectionLiveSlice {
  let last: ConnectionLiveSlice = DETACHED_SLICE
  return () => {
    if (!store || !childConnectionId) {
      last = DETACHED_SLICE
      return DETACHED_SLICE
    }
    const conn = store.getConnection(childConnectionId)
    if (!conn) {
      last = DETACHED_SLICE
      return DETACHED_SLICE
    }
    const pendingComputerAccess = conn.pendingComputerAccess
    if (
      last.attached &&
      last.agentType === conn.agentType &&
      last.pendingComputerAccess === pendingComputerAccess
    ) {
      return last
    }
    last = {
      attached: true,
      agentType: conn.agentType,
      pendingComputerAccess,
    }
    return last
  }
}

const NO_SUBSCRIPTION = () => () => {}
const NO_REQUESTS: AgentRequest[] = []

export function useDelegationTaskLive(
  taskId: string | null,
  runningConfirmed: boolean
): DelegationTaskLive {
  const delegation = useOptionalDelegation()
  const binding =
    taskId && runningConfirmed ? delegation?.findByTaskId(taskId) : undefined
  const childConnectionId = binding?.childConnectionId ?? null

  const store = useOptionalConnectionStore()
  const subscribe = useCallback(
    (cb: () => void) =>
      store && childConnectionId
        ? store.subscribeKey(childConnectionId, cb)
        : NO_SUBSCRIPTION(),
    [store, childConnectionId]
  )
  const getSnapshot = useMemo(
    () => createLiveSliceSnapshot(store, childConnectionId),
    [store, childConnectionId]
  )
  const slice = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // Only a running delegation asks anything: once it has ended, whatever its
  // conversation still lists in the moments before it is released is moot.
  // Kept while the open requests are the same list, as the store keeps it
  // across the conversation's other updates: a new value re-renders the
  // prompt cards the row hands it to.
  const running = binding?.status === "running"
  const childConversationId = binding?.childConversationId ?? null
  const openRequests = useConversationRuntimeStore((state) =>
    childConversationId != null
      ? selectOpenRequests(state, childConversationId)
      : NO_REQUESTS
  )
  // Whether the child's transcript is loaded at all: until its snapshot is
  // in, "no open request" means "not known yet", not "nothing asked" — a
  // child attached while parked on a request has it only in the snapshot.
  const transcriptLoaded = useConversationRuntimeStore(
    (state) =>
      childConversationId != null &&
      state.byConversationId.get(childConversationId)?.transcript != null
  )
  const prompts = useMemo(
    () =>
      running
        ? blockingPrompts(
            openRequests,
            childConversationId,
            slice.pendingComputerAccess
          )
        : null,
    [running, openRequests, childConversationId, slice.pendingComputerAccess]
  )
  const pausedUntil = usePausedUntil(running ? childConversationId : null)
  return {
    childConnectionId,
    agentType: slice.agentType ?? binding?.agentType ?? null,
    prompts,
    notWaiting:
      binding != null &&
      (!running || (slice.attached && transcriptLoaded && prompts == null)),
    pausedUntil,
  }
}

interface RowLiveSpec {
  polledStatus: BadgeStatus
  superseded: boolean
  watchLive: boolean
  hasBinding: boolean
  bindingRunning: boolean
  childConnectionId: string | null
  childConversationId: number | null
}

const EMPTY_BADGE_STATUSES: readonly BadgeStatus[] = []

/**
 * Effective badge status of every task row in a grouped `get_delegation_status`
 * card, resolved directly from the transcript's status index, live delegation
 * bindings, and child connections — whether the group is open or folded.
 *
 * Folding a group unmounts its member `DelegationStatusRow`s; relying solely on
 * mounted children to report answered or superseded "waiting" polls caused a
 * closed group to revert to its stale polled "waiting" status, flip back to
 * "awaiting", re-open, report "checked", slide shut, and oscillate endlessly.
 */
export function useDelegationRowsBadgeStatus(
  rows: readonly DelegationTaskRow[]
): readonly BadgeStatus[] {
  const transcript = useDelegationStatusContext()
  const delegation = useOptionalDelegation()
  const store = useOptionalConnectionStore()

  const index = transcript?.index
  const specs: RowLiveSpec[] = rows.map((row) => {
    const taskId = row.taskId
    const indexed = taskId != null ? index?.get(taskId) : undefined
    const superseded =
      indexed != null &&
      row.latestPollId != null &&
      indexed.latestPollId !== row.latestPollId
    const waitOpen = row.badge.status !== "ok" && row.badge.status !== "err"
    const confirmed = row.runningConfirmed || indexed?.runningConfirmed === true
    const watchLive = waitOpen && !superseded && taskId != null && confirmed
    const binding = watchLive ? delegation?.findByTaskId(taskId) : undefined
    return {
      polledStatus: row.badge.status,
      superseded,
      watchLive,
      hasBinding: binding != null,
      bindingRunning: binding?.status === "running",
      childConnectionId: binding?.childConnectionId ?? null,
      childConversationId: binding?.childConversationId ?? null,
    }
  })

  const ids = new Set<string>()
  for (const spec of specs) {
    if (spec.watchLive && spec.bindingRunning && spec.childConnectionId) {
      ids.add(spec.childConnectionId)
    }
  }
  const watchKey = Array.from(ids).join("\n")

  const watchedIds = useMemo(
    () => (watchKey ? watchKey.split("\n") : []),
    [watchKey]
  )

  const subscribe = useCallback(
    (cb: () => void) => {
      if (!store || watchedIds.length === 0) return NO_SUBSCRIPTION()
      const offs = watchedIds.map((id) => store.subscribeKey(id, cb))
      offs.push(useConversationRuntimeStore.subscribe(cb))
      return () => {
        for (const off of offs) off()
      }
    },
    [store, watchedIds]
  )

  const getSnapshot = (): string => {
    if (specs.length === 0) return ""
    const runtime = useConversationRuntimeStore.getState()
    const out: BadgeStatus[] = new Array(specs.length)
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!
      let status: BadgeStatus = spec.polledStatus
      if (spec.superseded) {
        if (status === "waiting") status = "checked"
      } else if (spec.watchLive) {
        const conn =
          spec.childConnectionId && store
            ? store.getConnection(spec.childConnectionId)
            : undefined
        const transcript =
          spec.childConversationId != null
            ? runtime.byConversationId.get(spec.childConversationId)?.transcript
            : null
        const pending =
          spec.bindingRunning &&
          (conn?.pendingComputerAccess != null ||
            (transcript?.openRequests.length ?? 0) > 0)
        const notWaiting =
          spec.hasBinding &&
          (!spec.bindingRunning ||
            (conn != null && transcript != null && !pending))
        if (pending) {
          status = "waiting"
        } else if (notWaiting && status === "waiting") {
          status = "checked"
        }
      }
      out[i] = status
    }
    return out.join(",")
  }

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return useMemo(
    () =>
      snapshot ? (snapshot.split(",") as BadgeStatus[]) : EMPTY_BADGE_STATUSES,
    [snapshot]
  )
}
