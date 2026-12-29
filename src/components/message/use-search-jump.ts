import { useEffect, useRef, useState, type RefObject } from "react"
import type { MessageScrollContextValue } from "./message-scroll-context"
import {
  useSearchJumpStore,
  finishSearchJump,
  type SearchJump,
} from "@/stores/search-jump-store"
import type { MessageTurn } from "@/lib/types"

interface Options {
  conversationId: number
  dbId: number
  ready: boolean
  offset: number
  items: readonly { key: string; sourceTurns?: MessageTurn[] }[]
  scrollApiRef: RefObject<MessageScrollContextValue | null>
  loadOlderTurnsThrough: (id: number, index: number) => Promise<boolean>
}

// Search can target assistant turns (including a sub-turn inside a merged
// reply). The sidebar navigator only knows about user turns.
export function useSearchJump({
  conversationId,
  dbId,
  ready,
  offset,
  items,
  scrollApiRef,
  loadOlderTurnsThrough,
}: Options) {
  const target = useSearchJumpStore((s) =>
    s.target?.conversationId === dbId ? s.target : null
  )
  const loading = useRef<SearchJump | null>(null)
  const [highlight, setHighlight] = useState<{
    key: string
    id: number
  } | null>(null)
  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(null), 3000)
    return () => clearTimeout(timer)
  }, [highlight])

  useEffect(() => {
    if (!ready || !target) return
    if (offset > target.turnIndex) {
      if (loading.current === target) return
      loading.current = target
      void loadOlderTurnsThrough(conversationId, target.turnIndex).then(
        (reached) => {
          if (!reached) finishSearchJump(target, false)
        },
        () => finishSearchJump(target, false)
      )
      return
    }
    const index = items.findIndex((item) =>
      item.sourceTurns?.some(
        (turn) =>
          turn.role === target.role &&
          (turn.id === target.turnId || turn.source_turn_id === target.turnId)
      )
    )
    const frame = requestAnimationFrame(() => {
      if (useSearchJumpStore.getState().target !== target) return
      if (index < 0 || !scrollApiRef.current) {
        finishSearchJump(target, false)
        return
      }
      scrollApiRef.current.scrollToIndex(index, {
        align: "start",
        smooth: false,
      })
      setHighlight({ key: items[index].key, id: dbId })
      finishSearchJump(target, true)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    ready,
    target,
    dbId,
    conversationId,
    offset,
    items,
    scrollApiRef,
    loadOlderTurnsThrough,
  ])
  return highlight?.id === dbId ? highlight.key : null
}
