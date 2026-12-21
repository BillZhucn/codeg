"use client"

import { useState, useEffect, useRef, useCallback, useMemo } from "react"
import { formatDistanceToNow } from "date-fns"
import { enUS, zhCN, zhTW } from "date-fns/locale"
import { File, Folder, Loader2 } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions } from "@/contexts/tab-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useWorkspaceActions } from "@/contexts/workspace-context"
import { listAllConversations, searchConversationContents } from "@/lib/api"
import {
  excerptParts,
  shouldSearchConversationContent,
  stripExcerptMarkers,
} from "@/lib/search-excerpt"
import type {
  AgentType,
  ConversationContentSearchHit,
  ConversationStatus,
  DbConversationSummary,
} from "@/lib/types"
import { useFileTree, type FlatFileEntry } from "@/hooks/use-file-tree"
import { rankFileMatches } from "@/lib/file-search-match"
import { compareAgentType } from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { AgentIcon } from "@/components/agent-icon"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command"
import { cn } from "@/lib/utils"
import { formatConversationTitle } from "@/lib/conversation-title"

type SearchTab = "conversations" | "files"

interface SearchCommandDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function SearchCommandDialog({
  open,
  onOpenChange,
}: SearchCommandDialogProps) {
  const t = useTranslations("Folder.search")
  const locale = useLocale()
  const dateFnsLocale =
    locale === "zh-CN" ? zhCN : locale === "zh-TW" ? zhTW : enUS
  const { activeFolder: folder, activeFolderId } = useActiveFolder()
  const allConversations = useAppWorkspaceStore((s) => s.conversations)
  const folderId = activeFolderId ?? 0
  const conversations = useMemo(
    () =>
      activeFolderId == null
        ? []
        : allConversations.filter((c) => c.folder_id === activeFolderId),
    [allConversations, activeFolderId]
  )
  const { openTab } = useTabActions()
  const { openConversations } = useWorkbenchRoute()
  const { openFilePreview } = useWorkspaceActions()
  const { revealInFileTree } = useAuxPanelContext()

  const [activeTab, setActiveTab] = useState<SearchTab>("conversations")
  // The search box owns the keyboard: the dialog opens with the cursor in it,
  // and switching tabs or agent filters leaves it there, so typing always
  // searches.
  const inputRef = useRef<HTMLInputElement>(null)
  const switchTab = useCallback((tab: SearchTab) => {
    setActiveTab(tab)
    inputRef.current?.focus()
  }, [])
  const [query, setQuery] = useState("")
  const [agentFilter, setAgentFilter] = useState<AgentType | null>(null)
  const [titleResults, setTitleResults] = useState<DbConversationSummary[]>([])
  const [contentHits, setContentHits] = useState<
    ConversationContentSearchHit[]
  >([])
  const [contentTruncated, setContentTruncated] = useState(false)
  const [resultsKey, setResultsKey] = useState<string | null>(null)
  const [searchingTitle, setSearchingTitle] = useState(false)
  const [searchingContent, setSearchingContent] = useState(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const searchSeqRef = useRef(0)

  const trimmedQuery = query.trim()
  const hasActiveFilter = Boolean(trimmedQuery || agentFilter)
  const currentKey = `${folderId}\0${agentFilter ?? ""}\0${trimmedQuery}`
  const resultsCurrent = hasActiveFilter && resultsKey === currentKey
  const visibleTitleResults = useMemo(
    () => (resultsCurrent ? titleResults : []),
    [resultsCurrent, titleResults]
  )
  const visibleContentHits = resultsCurrent ? contentHits : []
  const visibleContentTruncated = resultsCurrent && contentTruncated
  const isSearching =
    hasActiveFilter && (!resultsCurrent || searchingTitle || searchingContent)

  const folderPath = folder?.path ?? ""

  // File search via shared hook (lazy-loaded when files tab is active)
  const {
    allFiles,
    loading: filesLoading,
    reset: resetFileTree,
  } = useFileTree({
    folderPath: folderPath || undefined,
    enabled: open && activeTab === "files",
    query,
  })

  // Compute which agent types exist in current folder
  const availableAgents = Array.from(
    new Set(conversations.map((c) => c.agent_type))
  ).sort(compareAgentType)

  // The backend ranks the whole workspace before capping the response, so a
  // deeply nested match remains reachable without retaining the full index.
  const filteredFiles = useMemo(
    () => rankFileMatches(query, allFiles, 100),
    [allFiles, query]
  )

  const parentTitleMap = useMemo(() => {
    const map = new Map<number, string>()
    for (const conv of allConversations) {
      const title = formatConversationTitle(conv.title).trim()
      if (title) map.set(conv.id, title)
    }
    for (const conv of visibleTitleResults) {
      const title = formatConversationTitle(conv.title).trim()
      if (title) map.set(conv.id, title)
    }
    return map
  }, [allConversations, visibleTitleResults])

  const doSearch = useCallback(
    async (q: string, agent: AgentType | null) => {
      const seq = ++searchSeqRef.current
      const trimmed = q.trim()
      const key = `${folderId}\0${agent ?? ""}\0${trimmed}`
      if (!trimmed && !agent) {
        setResultsKey(null)
        setTitleResults([])
        setContentHits([])
        setContentTruncated(false)
        setSearchingTitle(false)
        setSearchingContent(false)
        return
      }
      setSearchingTitle(true)
      setSearchingContent(false)
      setContentHits([])
      setContentTruncated(false)
      let matchedTitles: DbConversationSummary[] = []
      try {
        matchedTitles = await listAllConversations({
          folder_ids: folderId > 0 ? [folderId] : null,
          search: trimmed || null,
          agent_type: agent,
          include_children: true,
        })
        if (searchSeqRef.current !== seq) return
        setTitleResults(matchedTitles)
        setResultsKey(key)
      } catch {
        if (searchSeqRef.current !== seq) return
        setTitleResults([])
        setResultsKey(key)
      } finally {
        if (searchSeqRef.current === seq) {
          setSearchingTitle(false)
        }
      }

      if (searchSeqRef.current !== seq) return
      if (!shouldSearchConversationContent(trimmed)) {
        setContentHits([])
        setContentTruncated(false)
        setSearchingContent(false)
        return
      }

      setSearchingContent(true)
      try {
        const contentResult = await searchConversationContents({
          query: trimmed,
          folder_ids: folderId > 0 ? [folderId] : null,
          agent_type: agent,
          include_children: true,
          exclude_conversation_ids: matchedTitles.map((c) => c.id),
          limit: 30,
        })
        if (searchSeqRef.current !== seq) return
        setContentHits(contentResult.hits)
        setContentTruncated(contentResult.truncated)
      } catch {
        if (searchSeqRef.current !== seq) return
        setContentHits([])
        setContentTruncated(false)
      } finally {
        if (searchSeqRef.current === seq) {
          setSearchingContent(false)
        }
      }
    },
    [folderId]
  )

  // Debounced search on query change (conversations tab only).
  // Invalidate any in-flight request immediately so older responses cannot
  // publish during the debounce window after the query or filter changes.
  useEffect(() => {
    searchSeqRef.current += 1
    if (debounceRef.current) clearTimeout(debounceRef.current)
    if (!open || activeTab !== "conversations") return
    debounceRef.current = setTimeout(() => {
      doSearch(query, agentFilter)
    }, 300)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [open, query, agentFilter, doSearch, activeTab])

  // Reset state when dialog closes. Kept in an effect because it also resets
  // the shared file-tree hook (`resetFileTree`), which is not this component's
  // own state and so cannot be adjusted during render.
  useEffect(() => {
    if (!open) {
      searchSeqRef.current += 1
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset on close alongside the file-tree hook reset
      setQuery("")
      setAgentFilter(null)
      setResultsKey(null)
      setTitleResults([])
      setContentHits([])
      setContentTruncated(false)
      setSearchingTitle(false)
      setSearchingContent(false)
      setActiveTab("conversations")
      // Like the full re-list this replaced, each opening searches files as
      // they are now, not a native snapshot left over from before it opened.
      resetFileTree(true)
    }
  }, [open, resetFileTree])

  const handleSelectConversation = useCallback(
    (conv: DbConversationSummary) => {
      // Leave any workbench route (e.g. Automations) so the picked conversation
      // isn't stranded behind the route overlay — covers re-selecting the
      // already-active tab, which doesn't change activeTabId.
      openConversations()
      openTab(conv.folder_id, conv.id, conv.agent_type, true)
      onOpenChange(false)
    },
    [openTab, onOpenChange, openConversations]
  )

  const handleSelectFile = useCallback(
    (entry: FlatFileEntry) => {
      if (entry.kind === "dir") {
        revealInFileTree(entry.relativePath)
      } else {
        // Reveal parent directory in file tree, then open the file
        const lastSlash = entry.relativePath.lastIndexOf("/")
        if (lastSlash > 0) {
          revealInFileTree(entry.relativePath.slice(0, lastSlash))
        }
        openFilePreview(entry.relativePath)
      }
      onOpenChange(false)
    },
    [revealInFileTree, openFilePreview, onOpenChange]
  )

  const placeholder =
    activeTab === "conversations" ? t("placeholder") : t("filePlaceholder")

  return (
    <CommandDialog
      title={
        folder
          ? t("dialogTitleWithFolder", { name: folder.name })
          : t("dialogTitle")
      }
      open={open}
      onOpenChange={onOpenChange}
      shouldFilter={false}
      // Not `autoFocus`: an input focused while mounting takes focus before
      // the focus trap starts listening, so the trap never records it and has
      // nothing to pull focus back to when the chat composer behind the dialog
      // refocuses itself at the end of a turn — the rest of the query would be
      // typed into the composer.
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        inputRef.current?.focus()
      }}
    >
      {/* Folder context header */}
      {folder && (
        <div className="flex items-center gap-2 border-b px-4 py-2.5">
          <Folder className="w-4 h-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium truncate">
            {t("dialogTitleWithFolder", { name: folder.name })}
          </span>
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-0 border-b px-3">
        <button
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => switchTab("conversations")}
          className={cn(
            "relative h-9 px-3 text-sm font-medium transition-colors",
            activeTab === "conversations"
              ? "text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {t("tabConversations")}
          {activeTab === "conversations" && (
            <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-foreground rounded-full" />
          )}
        </button>
        <button
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => switchTab("files")}
          className={cn(
            "relative h-9 px-3 text-sm font-medium transition-colors",
            activeTab === "files"
              ? "text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {t("tabFiles")}
          {activeTab === "files" && (
            <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-foreground rounded-full" />
          )}
        </button>
      </div>

      <CommandInput
        ref={inputRef}
        placeholder={placeholder}
        value={query}
        onValueChange={setQuery}
      />

      {/* Agent filter (conversations tab only). Wraps: one chip per agent type
          present in the folder, each carrying a full name, so a workspace with
          a dozen enabled agents runs past the dialog — which is
          `overflow-hidden`, so the tail chips were clipped away and simply
          could not be clicked. Wrapping keeps every filter reachable and lets
          the block grow by a row instead of hiding options. */}
      {activeTab === "conversations" && availableAgents.length > 1 && (
        <div className="flex flex-wrap items-center gap-1 px-3 py-2 border-b">
          <button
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

      <CommandList className="min-h-96">
        {/* Conversations tab */}
        {activeTab === "conversations" && (
          <>
            <CommandEmpty>
              {isSearching
                ? t("searching")
                : !hasActiveFilter
                  ? t("typeToSearch")
                  : t("noResults")}
            </CommandEmpty>
            {visibleTitleResults.length > 0 && (
              <CommandGroup
                heading={
                  visibleContentHits.length > 0 ||
                  (resultsCurrent && searchingContent)
                    ? t("titleMatchesHeading")
                    : undefined
                }
              >
                {visibleTitleResults.map((conv) => {
                  const parentLabel =
                    conv.parent_id != null
                      ? (parentTitleMap.get(conv.parent_id) ??
                        `#${conv.parent_id}`)
                      : null
                  return (
                    <CommandItem
                      key={`title-${conv.id}`}
                      value={`title-${conv.id}-${formatConversationTitle(conv.title)}`}
                      onSelect={() => handleSelectConversation(conv)}
                    >
                      <ConversationStatusDot
                        status={conv.status as ConversationStatus}
                      />
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="truncate">
                          {formatConversationTitle(conv.title) ||
                            t("untitledConversation")}
                        </span>
                        {parentLabel && (
                          <span className="shrink-0 truncate max-w-44 text-xs text-muted-foreground">
                            {`↳ ${parentLabel}`}
                          </span>
                        )}
                      </span>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {getAgentLabel(conv.agent_type)}
                      </span>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {formatDistanceToNow(new Date(conv.created_at), {
                          addSuffix: true,
                          locale: dateFnsLocale,
                        })}
                      </span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            )}
            {visibleContentHits.length > 0 && (
              <CommandGroup heading={t("contentMatchesHeading")}>
                {visibleContentHits.map((hit) => {
                  const conv = hit.conversation
                  const parentLabel =
                    conv.parent_id != null
                      ? hit.parent_title
                        ? formatConversationTitle(hit.parent_title).trim()
                        : (parentTitleMap.get(conv.parent_id) ??
                          `#${conv.parent_id}`)
                      : null
                  const timestamp = conv.updated_at || conv.created_at
                  return (
                    <CommandItem
                      key={`content-${conv.id}`}
                      value={`content-${conv.id}-${formatConversationTitle(conv.title)}`}
                      onSelect={() => handleSelectConversation(conv)}
                      className="flex-col items-stretch gap-1"
                    >
                      <div className="flex w-full min-w-0 items-center gap-2">
                        <ConversationStatusDot
                          status={conv.status as ConversationStatus}
                        />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="truncate">
                            {formatConversationTitle(conv.title) ||
                              t("untitledConversation")}
                          </span>
                          {parentLabel && (
                            <span className="shrink-0 truncate max-w-44 text-xs text-muted-foreground">
                              {`↳ ${parentLabel}`}
                            </span>
                          )}
                        </span>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {getAgentLabel(conv.agent_type)}
                        </span>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {formatDistanceToNow(new Date(timestamp), {
                            addSuffix: true,
                            locale: dateFnsLocale,
                          })}
                        </span>
                      </div>
                      <div
                        className="flex min-w-0 items-center gap-1.5 ps-4 text-xs text-muted-foreground"
                        title={stripExcerptMarkers(hit.excerpt)}
                      >
                        <span className="shrink-0 rounded-sm bg-muted px-1 py-0.5 text-[0.625rem] leading-none text-muted-foreground">
                          {hit.role === "user"
                            ? t("roleUser")
                            : t("roleAssistant")}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          {excerptParts(hit.excerpt).map((part, idx) =>
                            part.mark ? (
                              <mark
                                key={idx}
                                className="rounded-xs bg-amber-500/20 px-0.5 text-foreground"
                              >
                                {part.text}
                              </mark>
                            ) : (
                              <span key={idx}>{part.text}</span>
                            )
                          )}
                        </span>
                        {hit.match_count > 1 && (
                          <span className="shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground">
                            {t("matchCount", { count: hit.match_count })}
                          </span>
                        )}
                      </div>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            )}
            {resultsCurrent &&
              searchingContent &&
              visibleTitleResults.length > 0 && (
                <div className="flex items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  <span>{t("searchingContent")}</span>
                </div>
              )}
            {visibleContentTruncated && (
              <div className="px-3 py-1.5 text-xs italic text-muted-foreground">
                {t("contentTruncatedHint")}
              </div>
            )}
          </>
        )}

        {/* Files tab */}
        {activeTab === "files" && (
          <>
            <CommandEmpty>
              {filesLoading
                ? t("searching")
                : !query.trim()
                  ? t("typeToSearchFiles")
                  : t("noResults")}
            </CommandEmpty>
            {filteredFiles.length > 0 && (
              <CommandGroup>
                {filteredFiles.map((entry) => (
                  <CommandItem
                    key={entry.relativePath}
                    value={entry.relativePath}
                    onSelect={() => handleSelectFile(entry)}
                  >
                    {entry.kind === "dir" ? (
                      <Folder className="w-4 h-4 shrink-0 text-blue-500" />
                    ) : (
                      <File className="w-4 h-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="flex-1 truncate">{entry.name}</span>
                    <span className="text-xs text-muted-foreground shrink-0 truncate max-w-48">
                      {entry.relativePath}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </>
        )}
      </CommandList>
    </CommandDialog>
  )
}
