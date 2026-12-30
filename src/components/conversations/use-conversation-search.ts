import { useCallback, useEffect, useRef, useState } from "react"

import { searchConversationPage } from "@/lib/api"
import type {
  ConversationSearchHit,
  ConversationSearchScope,
  DbConversationSummary,
} from "@/lib/types"

export type SearchScope = ConversationSearchScope | "titles"

// cmdk handles these at the dialog root. A focused filter or action must
// receive its own navigation keys without also selecting a conversation.
export function handleControlKey(event: React.KeyboardEvent) {
  if (["Enter", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.stopPropagation()
  }
}

export function titleRank(title: string | null, query: string) {
  if (!query) return 1
  const text = (title ?? "").toLowerCase()
  const phrase = query.toLowerCase()
  if (text === phrase) return 4
  if (text.startsWith(phrase)) return 3
  if (text.includes(phrase)) return 2
  return phrase.split(/\s+/).every((term) => text.includes(term)) ? 1 : 0
}

type Phase = "searching" | "paused" | "finished" | "error"

interface Scan {
  phase: Phase
  hits: Map<number, ConversationSearchHit>
  checked: number
  unavailable: number
}

/**
 * One mounted result list owns one immutable query and one ordered snapshot.
 * Probe the bounded memory cache first, even for older conversations. Only the
 * remaining IDs need disk reads. A pause takes effect at a page boundary.
 */
export function useConversationSearch(
  rows: DbConversationSummary[],
  query: string,
  scope: SearchScope
) {
  const enabled = Boolean(query) && scope !== "titles" && rows.length > 0
  const [state, setState] = useState<Scan>(() => ({
    phase: enabled ? "searching" : "finished",
    hits: new Map(),
    checked: 0,
    unavailable: 0,
  }))
  const pause = useRef(false)
  const resume = useRef<() => void>(() => {})

  useEffect(() => {
    if (!query || scope === "titles" || !rows.length) return
    const searchScope = scope
    let disposed = false
    let running = false
    let probed = 0
    let read = 0
    let unavailable = 0
    const pending: number[] = []
    const hits = new Map<number, ConversationSearchHit>()
    const report = (phase: Phase) => {
      if (!disposed) {
        setState({
          phase,
          hits: new Map(hits),
          checked: probed - pending.length + read,
          unavailable,
        })
      }
    }

    async function scan(full: boolean) {
      if (running || disposed) return
      running = true
      if (full) pause.current = false
      report("searching")
      const started = performance.now()
      try {
        while (probed < rows.length || read < pending.length) {
          if (pause.current) {
            report("paused")
            return
          }
          const cacheOnly = probed < rows.length
          const ids = cacheOnly
            ? rows.slice(probed, probed + 128).map((row) => row.id)
            : pending.slice(read, read + 12)
          const page = await searchConversationPage({
            query,
            scope: searchScope,
            conversation_ids: ids,
            cache_only: cacheOnly,
          })
          if (disposed) return
          if (cacheOnly) {
            probed += ids.length
            pending.push(...page.pending)
          } else {
            // The first pass may have shown an indexed preview. A full page
            // supersedes it even on a miss (for example, after a rewind).
            // The backend includes retained index hits for unavailable files.
            for (const id of ids) hits.delete(id)
            read += ids.length
          }
          unavailable += page.unavailable
          for (const hit of page.hits) hits.set(hit.conversation_id, hit)
          if (probed === rows.length && read === pending.length) break
          const quickLimit =
            !full &&
            !cacheOnly &&
            (read >= 120 || performance.now() - started >= 2000)
          if (pause.current || quickLimit) {
            report("paused")
            return
          }
          report("searching")
        }
        report("finished")
      } catch {
        report("error")
      } finally {
        running = false
      }
    }

    resume.current = () => void scan(true)
    const timer = setTimeout(() => void scan(false), 300)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [rows, query, scope])

  const stop = useCallback(() => {
    pause.current = true
  }, [])
  return { ...state, stop, resume: () => resume.current() }
}
