import { useEffect, useMemo, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ArrowLeft, ChevronRight, Loader2 } from "lucide-react"

import { ConversationStatusDot } from "./conversation-status-dot"
import {
  handleControlKey,
  useConversationSearch,
  type SearchScope,
} from "./use-conversation-search"
import { searchConversationPage } from "@/lib/api"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import { formatFolderLabelWithAlias } from "@/lib/folder-display"
import { excerptParts, stripExcerptMarkers } from "@/lib/search-excerpt"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import type {
  ConversationSearchHit,
  ConversationSearchScope,
  ConversationStatus,
  DbConversationSummary,
  SearchTurnMatch,
} from "@/lib/types"
import { CommandGroup, CommandItem, CommandList } from "@/components/ui/command"

interface Props {
  rows: DbConversationSummary[]
  titles: Set<number>
  parentTitles: Map<number, string>
  query: string
  scope: SearchScope
  allProjects: boolean
  select: (row: DbConversationSummary, match?: SearchTurnMatch) => void
}

const listClass = "h-[min(24rem,45dvh)] max-h-none min-h-0"
const actionClass =
  "shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-2"

function Excerpt({ match }: { match: SearchTurnMatch }) {
  const t = useTranslations("Folder.search")
  return (
    <div
      className="line-clamp-2 w-full break-words text-xs leading-5 text-muted-foreground"
      title={stripExcerptMarkers(match.excerpt)}
    >
      <span className="me-2 font-medium text-foreground">
        {match.role === "user" ? t("roleUser") : t("roleAssistant")}
      </span>
      {excerptParts(match.excerpt).map(({ text, mark }, i) =>
        mark ? (
          <mark key={i} className="rounded-xs bg-amber-500/25 text-foreground">
            {text}
          </mark>
        ) : (
          text
        )
      )}
    </div>
  )
}

function MatchingMessages({
  row,
  query,
  scope,
  select,
  back,
}: Pick<Props, "query" | "select"> & {
  row: DbConversationSummary
  scope: ConversationSearchScope
  back: () => void
}) {
  const t = useTranslations("Folder.search")
  const [matches, setMatches] = useState<SearchTurnMatch[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading")
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    searchConversationPage({ query, scope, conversation_ids: [row.id], offset })
      .then((result) => {
        if (cancelled) return
        const hit = result.hits[0]
        if (!hit?.matches.length) {
          setStatus("error")
          return
        }
        setMatches((old) => [...old, ...hit.matches])
        setTotal(hit.match_count)
        setStatus("ready")
      })
      .catch(() => {
        if (!cancelled) setStatus("error")
      })
    return () => {
      cancelled = true
    }
  }, [query, scope, row.id, offset, attempt])

  return (
    <>
      <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
        <button
          onKeyDown={handleControlKey}
          type="button"
          onClick={back}
          className={actionClass}
          aria-label={t("back")}
        >
          <ArrowLeft className="size-4 rtl:rotate-180" />
        </button>
        <span className="truncate">
          {formatConversationTitle(row.title) || t("untitledConversation")}
        </span>
        {total > 0 && (
          <span className="ms-auto shrink-0 text-muted-foreground">
            {t("matchCount", { count: total })}
          </span>
        )}
      </div>
      <CommandList className={listClass}>
        <CommandGroup>
          {matches.map((match) => (
            <CommandItem
              key={match.turn_index}
              value={`turn-${match.turn_index}`}
              onSelect={() => select(row, match)}
            >
              <Excerpt match={match} />
            </CommandItem>
          ))}
          {status === "loading" && (
            <div className="p-3 text-sm">{t("searching")}</div>
          )}
          {status === "error" && (
            <CommandItem
              value="retry"
              onSelect={() => {
                setStatus("loading")
                setAttempt((n) => n + 1)
              }}
            >
              {t("failed")} · {t("retry")}
            </CommandItem>
          )}
          {status === "ready" && matches.length < total && (
            <CommandItem
              value="more"
              onSelect={() => {
                setStatus("loading")
                setOffset(matches.length)
              }}
            >
              {t("more")}
            </CommandItem>
          )}
        </CommandGroup>
      </CommandList>
    </>
  )
}

export function ConversationSearchResults({
  rows,
  titles,
  parentTitles,
  query,
  scope,
  allProjects,
  select,
}: Props) {
  const t = useTranslations("Folder.search")
  const locale = useLocale()
  const date = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }),
    [locale]
  )
  const folders = useAppWorkspaceStore((s) => s.allFolders)
  const folderById = useMemo(
    () => new Map(folders?.map((f) => [f.id, f])),
    [folders]
  )
  const { hits, checked, unavailable, phase, stop, resume } =
    useConversationSearch(rows, query, scope)
  const [limit, setLimit] = useState(40)
  const [drill, setDrill] = useState<DbConversationSummary | null>(null)
  const titleRows = rows.filter((row) => titles.has(row.id))
  const contentRows = rows
    .filter((row) => !titles.has(row.id) && hits.has(row.id))
    .sort(
      (a, b) =>
        (hits.get(b.id)?.matches[0]?.quality ?? 0) -
        (hits.get(a.id)?.matches[0]?.quality ?? 0)
    )
  const total = titleRows.length + contentRows.length
  const searching = phase === "searching"
  const showProgress = Boolean(query) && scope !== "titles"

  if (drill && scope !== "titles") {
    return (
      <MatchingMessages
        row={drill}
        query={query}
        scope={scope}
        select={select}
        back={() => setDrill(null)}
      />
    )
  }

  function result(row: DbConversationSummary) {
    const hit: ConversationSearchHit | undefined = hits.get(row.id)
    const match = hit?.matches[0]
    const folder = folderById.get(row.folder_id)
    const title =
      formatConversationTitle(row.title) || t("untitledConversation")
    const parent =
      row.parent_id != null
        ? parentTitles.get(row.parent_id) || `#${row.parent_id}`
        : null
    const updated = new Date(row.updated_at || row.created_at)
    return (
      <CommandItem
        key={row.id}
        value={`conversation-${row.id}`}
        onSelect={() => select(row, match)}
        className="flex-col items-stretch gap-1.5"
      >
        <div className="flex min-w-0 items-center gap-2">
          <ConversationStatusDot status={row.status as ConversationStatus} />
          <span className="min-w-0 flex-1 truncate font-medium" title={title}>
            {title}
          </span>
          {hit && hit.match_count > 1 && (
            <button
              type="button"
              className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5 text-xs hover:bg-background"
              onMouseDown={(e) => e.preventDefault()}
              onKeyDown={handleControlKey}
              onClick={(event) => {
                event.stopPropagation()
                stop()
                setDrill(row)
              }}
            >
              {t("matchCount", { count: hit.match_count })}
              <ChevronRight className="size-3 rtl:rotate-180" />
            </button>
          )}
        </div>
        {match && <Excerpt match={match} />}
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {allProjects && (
            <span className="max-w-44 truncate" title={folder?.path}>
              {folder
                ? formatFolderLabelWithAlias(folder)
                : `#${row.folder_id}`}
            </span>
          )}
          <span className="shrink-0">{getAgentLabel(row.agent_type)}</span>
          {parent && <span className="truncate">{`↳ ${parent}`}</span>}
          {match?.quality === 0 && (
            <span className="shrink-0">{t("spread")}</span>
          )}
          <span
            className="ms-auto shrink-0"
            title={updated.toLocaleString(locale)}
          >
            {Number.isFinite(updated.getTime()) ? date.format(updated) : ""}
          </span>
        </div>
      </CommandItem>
    )
  }

  // Reserve room for body hits even when dozens of titles share a word.
  const titleLimit = contentRows.length
    ? Math.max(limit / 5, limit - contentRows.length)
    : limit
  const titleCount = Math.min(titleLimit, titleRows.length)
  const visibleContent = contentRows.slice(0, limit - titleCount)
  return (
    <>
      {showProgress && (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1 text-xs text-muted-foreground">
          {searching && (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          )}
          <span role="status">
            {phase === "error"
              ? t("failed")
              : t("progress", { checked, total: rows.length })}
          </span>
          {unavailable > 0 && (
            <span>{t("unavailable", { count: unavailable })}</span>
          )}
          <div className="ms-auto">
            {phase !== "finished" && (
              <button
                onKeyDown={handleControlKey}
                type="button"
                className={actionClass}
                onMouseDown={(e) => e.preventDefault()}
                onClick={searching ? stop : resume}
              >
                {searching
                  ? t("pause")
                  : phase === "error"
                    ? t("retry")
                    : t("continue")}
              </button>
            )}
          </div>
        </div>
      )}
      <CommandList className={listClass}>
        {total === 0 && (
          <div className="py-8 text-center text-sm text-muted-foreground">
            {searching
              ? t("searching")
              : phase !== "finished" || unavailable
                ? t("partial")
                : t("noResults")}
          </div>
        )}
        {titleCount > 0 && (
          <CommandGroup heading={query ? t("titleMatchesHeading") : undefined}>
            {titleRows.slice(0, titleCount).map(result)}
          </CommandGroup>
        )}
        {visibleContent.length > 0 && (
          <CommandGroup heading={t("contentMatchesHeading")}>
            {visibleContent.map(result)}
          </CommandGroup>
        )}
        {total > titleCount + visibleContent.length && (
          <CommandItem
            value="more-results"
            onSelect={() => setLimit((n) => n + 40)}
          >
            {t("more")}
          </CommandItem>
        )}
      </CommandList>
    </>
  )
}
