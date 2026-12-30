"use client"

import { useState, useEffect, useMemo, type RefObject } from "react"
import { useTranslations } from "next-intl"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { listAllConversations } from "@/lib/api"
import type {
  AgentType,
  DbConversationSummary,
  SearchTurnMatch,
} from "@/lib/types"
import { ConversationSearchResults } from "../conversation-search-results"
import {
  handleControlKey,
  titleRank,
  type SearchScope,
} from "../use-conversation-search"
import { compareAgentType } from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { AgentIcon } from "@/components/agent-icon"
import { cn } from "@/lib/utils"
import { formatConversationTitle } from "@/lib/conversation-title"

interface DeepSearchProps {
  query: string
  inputRef: RefObject<HTMLInputElement | null>
  folderId: number | null
  activeFolderId: number | null
  agentFilter: AgentType | null
  setAgentFilter: (agent: AgentType | null) => void
  setAll: (all: boolean) => void
  select: (row: DbConversationSummary, match?: SearchTurnMatch) => void
}
/** Mounted only on explicit request. The full scan runs on a stable snapshot,
 * including child conversations the indexed search may not list. */
export function DeepConversationSearch({
  query,
  inputRef,
  folderId,
  activeFolderId,
  agentFilter,
  setAgentFilter,
  setAll,
  select,
}: DeepSearchProps) {
  const t = useTranslations("Folder.search")
  const allConversations = useAppWorkspaceStore((s) => s.conversations)
  const [scope, setScope] = useState<SearchScope>("all")
  const [days, setDays] = useState(0)
  const [snapshot, setSnapshot] = useState<DbConversationSummary[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [openedAt, setOpenedAt] = useState(() => Date.now())
  const all = folderId === null
  const trimmed = query.trim()
  const key = JSON.stringify([folderId, agentFilter, days, scope, trimmed])

  // One summary snapshot per opening, including children. Refreshing for every
  // keystroke would also re-read the native thread-name index.
  useEffect(() => {
    let ignore = false
    listAllConversations({ include_children: true })
      .then((rows) => {
        if (!ignore) {
          setOpenedAt(Date.now())
          setSnapshot(rows)
        }
      })
      .catch(() => {
        if (!ignore) setFailed(true)
      })
    return () => {
      ignore = true
    }
  }, [attempt])

  const source = snapshot ?? allConversations
  const conversations = useMemo(() => {
    return folderId == null
      ? source
      : source.filter((row) => row.folder_id === folderId)
  }, [source, folderId])

  const parentTitles = useMemo(() => {
    const map = new Map<number, string>()
    for (const row of [...allConversations, ...(snapshot ?? [])]) {
      if (row.title) map.set(row.id, formatConversationTitle(row.title))
    }
    return map
  }, [allConversations, snapshot])

  const { rows, titles } = useMemo(() => {
    const ranks = new Map<number, number>()
    const cutoff = openedAt - days * 86400000
    const filtered = conversations.filter((row) => {
      if (agentFilter && row.agent_type !== agentFilter) return false
      if (days && Date.parse(row.updated_at) < cutoff) return false
      const rank =
        !trimmed || scope === "all" || scope === "titles"
          ? titleRank(row.title, trimmed)
          : 0
      if (rank) ranks.set(row.id, rank)
      return scope !== "titles" || rank > 0
    })
    // The snapshot is newest first. Keep recency as the tie-breaker.
    filtered.sort((a, b) => (ranks.get(b.id) ?? 0) - (ranks.get(a.id) ?? 0))
    return { rows: filtered, titles: new Set(ranks.keys()) }
  }, [conversations, agentFilter, days, openedAt, trimmed, scope])
  const availableAgents = useMemo(
    () =>
      Array.from(new Set(conversations.map((c) => c.agent_type))).sort(
        compareAgentType
      ),
    [conversations]
  )
  return (
    <>
      <div className="px-3 pt-2 text-xs text-muted-foreground">
        {t("deepSearchHint")}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-xs [&_select]:max-w-full [&_select]:rounded-md [&_select]:border [&_select]:bg-background [&_select]:px-1.5 [&_select]:py-1">
        {activeFolderId != null && (
          <select
            onKeyDown={handleControlKey}
            aria-label={t("projects")}
            value={all ? "all" : "current"}
            onChange={(e) => {
              setAll(e.target.value === "all")
              setAgentFilter(null)
              inputRef.current?.focus()
            }}
          >
            <option value="current">{t("currentProject")}</option>
            <option value="all">{t("allProjects")}</option>
          </select>
        )}
        <select
          onKeyDown={handleControlKey}
          aria-label={t("searchIn")}
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as SearchScope)
            inputRef.current?.focus()
          }}
        >
          <option value="all">{t("everywhere")}</option>
          <option value="titles">{t("titles")}</option>
          <option value="messages">{t("messages")}</option>
          <option value="user">{t("mine")}</option>
          <option value="assistant">{t("replies")}</option>
        </select>
        <select
          onKeyDown={handleControlKey}
          aria-label={t("updated")}
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value))
            inputRef.current?.focus()
          }}
        >
          <option value="0">{t("anyTime")}</option>
          {[1, 7, 30, 90].map((n) => (
            <option key={n} value={n}>
              {t("days", { days: n })}
            </option>
          ))}
        </select>
      </div>
      {/* Agent filter (conversations tab only). Wraps: one chip per agent type
          present in the folder, each carrying a full name, so a workspace with
          a dozen enabled agents runs past the dialog — which is
          `overflow-hidden`, so the tail chips were clipped away and simply
          could not be clicked. Wrapping keeps every filter reachable and lets
          the block grow by a row instead of hiding options. */}
      {(availableAgents.length > 1 || agentFilter) && (
        <div className="flex max-h-20 flex-wrap items-center gap-1 overflow-y-auto px-3 py-2 border-b">
          <button
            onKeyDown={handleControlKey}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setAgentFilter(null)}
            className={cn(
              "h-6 shrink-0 text-xs px-2 rounded-md transition-colors",
              agentFilter === null
                ? "bg-secondary text-secondary-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {t("allAgents")}
          </button>
          {availableAgents.map((at) => (
            <button
              onKeyDown={handleControlKey}
              key={at}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setAgentFilter(at)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 h-6 text-xs px-2 rounded-md transition-colors",
                agentFilter === at
                  ? "bg-secondary text-secondary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <AgentIcon agentType={at} className="w-3.5 h-3.5" />
              {getAgentLabel(at)}
            </button>
          ))}
        </div>
      )}
      {failed ? (
        <button
          onKeyDown={handleControlKey}
          className="p-6 text-sm"
          onClick={() => {
            setFailed(false)
            setAttempt((n) => n + 1)
          }}
        >
          {t("failed")} · {t("retry")}
        </button>
      ) : !snapshot ||
        !rows.length ||
        Array.from(trimmed).length > 200 ||
        (!trimmed && !agentFilter && !days) ? (
        <div className="h-[min(24rem,45dvh)] py-8 text-center text-sm text-muted-foreground">
          {Array.from(trimmed).length > 200
            ? t("tooLong")
            : !trimmed && !agentFilter && !days
              ? t("typeToSearch")
              : !snapshot
                ? t("searching")
                : t("noResults")}
        </div>
      ) : (
        <ConversationSearchResults
          key={key}
          rows={rows}
          titles={titles}
          parentTitles={parentTitles}
          query={trimmed}
          scope={scope}
          allProjects={folderId == null}
          select={select}
        />
      )}
    </>
  )
}
