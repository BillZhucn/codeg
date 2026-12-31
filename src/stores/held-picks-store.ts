import { create } from "zustand"

import type { AgentInstanceId } from "@/lib/agent-contract"
import {
  isModelConfigOption,
  MODEL_CONFIG_OPTION_ID,
  scopesModelList,
} from "@/lib/model-config-groups"
import type { AgentType, SessionConfigOptionInfo } from "@/lib/types"

/** The agent settings picked in a composer while its session couldn't take them:
 *  it was still coming up, had dropped, or takes them between turns only. */
export interface HeldPicks {
  /** What they were picked for; another agent or source has its own list. */
  agentType: AgentType
  /** `null`: not known yet when they were picked. */
  source: AgentInstanceId | null
  /** By option id, in the order they were picked. */
  options: Readonly<Record<string, string>>
  /** The mode, of a conversation; a draft keeps its own. */
  mode: string | null
  /** Explicitly rejected changes. Never replay one automatically. */
  failed?: readonly string[]
}

/** Replay in dependency order, retaining the user's order within each
 * group. A provider may change the model list, which in turn may change
 * the effort choices available on the next acknowledgement. */
export function orderedHeldOptions(
  held: HeldPicks,
  options: readonly SessionConfigOptionInfo[] | null
) {
  const picks = Object.entries(held.options)
  if (picks.length < 2) return picks
  const declared = options ?? []
  const model = declared.findIndex(isModelConfigOption)
  const rank = (key: string) => {
    const index = declared.findIndex((option) => option.id === key)
    if (index < 0) return key === MODEL_CONFIG_OPTION_ID ? 1 : 2
    if (isModelConfigOption(declared[index])) return 1
    return index < model && scopesModelList(declared[index]) ? 0 : 2
  }
  return picks.sort(([a], [b]) => rank(a) - rank(b))
}

interface HeldPicksStore {
  /** By {@link heldPicksKey}. Kept outside the view, which may be remounted
   *  meanwhile (a tab dragged to another group). */
  picks: Readonly<Record<string, HeldPicks>>
  /** The composer that sets them, by the same key: of several that show one
   *  conversation, one goes through them, in their order. */
  setters: Readonly<Record<string, string>>
}

export const useHeldPicksStore = create<HeldPicksStore>(() => ({
  picks: {},
  setters: {},
}))

/** Whose the picks are: a conversation's, wherever it is open (a tab, a card
 *  on the canvas), or a draft's own. */
export function heldPicksKey(
  contextKey: string,
  conversationId: number | null
): string {
  return conversationId === null ? contextKey : `conversation:${conversationId}`
}

/** The draft `from` has become the conversation `to`. */
export function moveHeldPicks(from: string, to: string): void {
  useHeldPicksStore.setState((state) => {
    const { [from]: moved, ...picks } = state.picks
    if (from === to || !moved) return state
    return { picks: { ...picks, [to]: picks[to] ?? moved } }
  })
}

/** `setter` sets the picks of `key` from now on, unless another one does. */
export function claimHeldPicks(key: string, setter: string): void {
  useHeldPicksStore.setState((state) =>
    state.setters[key] === undefined
      ? { setters: { ...state.setters, [key]: setter } }
      : state
  )
}

export function releaseHeldPicks(key: string, setter: string): void {
  useHeldPicksStore.setState((state) => {
    if (state.setters[key] !== setter) return state
    const setters = { ...state.setters }
    delete setters[key]
    return { setters }
  })
}

type PickedFor = Pick<HeldPicks, "agentType" | "source">

/** Whether they are picks for `of`, as far as either says its source. */
export function heldFor(held: HeldPicks, of: PickedFor): boolean {
  return (
    held.agentType === of.agentType &&
    (held.source === null || of.source === null || held.source === of.source)
  )
}

function put(
  key: string,
  of: PickedFor,
  change: (held: HeldPicks) => HeldPicks
): void {
  useHeldPicksStore.setState(({ picks }) => {
    const held = picks[key]
    const base =
      held && heldFor(held, of)
        ? { ...held, source: held.source ?? of.source }
        : { ...of, options: {}, mode: null }
    return { picks: { ...picks, [key]: change(base) } }
  })
}

export function holdOption(
  key: string,
  of: PickedFor,
  id: string,
  value: string,
  rejected = false
): void {
  put(key, of, (held) => {
    const options = { ...held.options }
    // Last in the order again: one pick can change what another offers.
    delete options[id]
    options[id] = value
    const failed = held.failed?.filter((option) => option !== id) ?? []
    if (rejected) failed.push(id)
    return { ...held, options, failed: failed.length ? failed : undefined }
  })
}

export function holdMode(key: string, of: PickedFor, mode: string): void {
  put(key, of, (held) => ({ ...held, mode }))
}

function take(
  key: string,
  change: (held: HeldPicks) => HeldPicks | null
): void {
  useHeldPicksStore.setState((state) => {
    const held = state.picks[key]
    if (!held) return state
    const left = change(held)
    if (left === held) return state
    const picks = { ...state.picks }
    if (left && (left.mode !== null || Object.keys(left.options).length > 0)) {
      picks[key] = left
    } else {
      delete picks[key]
    }
    return { picks }
  })
}

/** A late refusal must not pause another agent or a subsequent pick. */
export function failHeldOption(
  key: string,
  asked: HeldPicks,
  id: string
): void {
  take(key, (held) => {
    if (
      !heldFor(held, asked) ||
      held.options[id] !== asked.options[id] ||
      held.failed?.includes(id)
    )
      return held
    return { ...held, failed: [...(held.failed ?? []), id] }
  })
}

/** The session has this one. Another value picked meanwhile stays. */
export function dropHeldOption(key: string, id: string, value: string): void {
  take(key, (held) => {
    if (held.options[id] !== value) return held
    const options = { ...held.options }
    delete options[id]
    const failed = held.failed?.filter((option) => option !== id)
    return { ...held, options, failed: failed?.length ? failed : undefined }
  })
}

export function dropHeldMode(key: string, mode: string): void {
  take(key, (held) => (held.mode === mode ? { ...held, mode: null } : held))
}

export function dropHeldPicks(key: string): void {
  take(key, () => null)
}

/** Test-only: nothing is held. */
export function resetHeldPicksForTest(): void {
  useHeldPicksStore.setState({ picks: {}, setters: {} })
}
