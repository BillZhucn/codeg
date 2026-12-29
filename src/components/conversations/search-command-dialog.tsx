"use client"

import { useState, useEffect, useRef, useCallback, useMemo } from "react"
import { File, Folder } from "lucide-react"
import { useTranslations } from "next-intl"
import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions } from "@/contexts/tab-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useWorkspaceActions } from "@/contexts/workspace-context"
import { listAllConversations } from "@/lib/api"
import type {
  AgentType,
  DbConversationSummary,
  SearchTurnMatch,
} from "@/lib/types"
import { requestSearchJump } from "@/stores/search-jump-store"
import { ConversationSearchResults } from "./conversation-search-results"
import {
  handleControlKey,
  titleRank,
  type SearchScope,
} from "./use-conversation-search"
import { useFileTree, type FlatFileEntry } from "@/hooks/use-file-tree"
import { rankFileMatches } from "@/lib/file-search-match"
import { compareAgentType } from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { AgentIcon } from "@/components/agent-icon"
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
  const { activeFolder: folder, activeFolderId } = useActiveFolder()
  const allConversations = useAppWorkspaceStore((s) => s.conversations)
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
  const [all, setAll] = useState(false)
  const [scope, setScope] = useState<SearchScope>("all")
  const [days, setDays] = useState(0)
  const [snapshot, setSnapshot] = useState<DbConversationSummary[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [openedAt, setOpenedAt] = useState(() => Date.now())
  const folderId = all ? null : activeFolderId
  const trimmed = query.trim()
  const key = JSON.stringify([folderId, agentFilter, days, scope, trimmed])

  // One summary snapshot per opening, including children. Refreshing for every
  // keystroke would also re-read the native thread-name index.
  useEffect(() => {
    if (!open) return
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
  }, [open, attempt])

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

  useEffect(() => {
    if (!open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear the query and both snapshots on close
      setQuery("")
      setAgentFilter(null)
      setScope("all")
      setDays(0)
      setAll(false)
      setFailed(false)
      setSnapshot(null)
      setActiveTab("conversations")
      resetFileTree(true)
    }
  }, [open, resetFileTree])

  const handleSelectConversation = useCallback(
    (conv: DbConversationSummary, match?: SearchTurnMatch) => {
      requestSearchJump(conv.id, match, t("jumpFailed"))
      openConversations()
      openTab(conv.folder_id, conv.id, conv.agent_type, true)
      onOpenChange(false)
    },
    [openTab, onOpenChange, openConversations, t]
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
        folder && (activeTab === "files" || !all)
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
      {/* Tabs */}
      <div className="flex items-center gap-0 border-b ps-3 pe-11">
        <button
          onKeyDown={handleControlKey}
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
            <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-foreground rounded-4xl" />
          )}
        </button>
        <button
          onKeyDown={handleControlKey}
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
            <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-foreground rounded-4xl" />
          )}
        </button>
        {folder && (
          <span
            className="ms-auto min-w-0 truncate text-xs text-muted-foreground"
            title={folder.path}
          >
            {activeTab === "conversations" && all
              ? t("allProjects")
              : folder.name}
          </span>
        )}
      </div>

      <CommandInput
        ref={inputRef}
        placeholder={placeholder}
        value={query}
        onValueChange={setQuery}
      />

      {activeTab === "conversations" && (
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
      )}
      {/* Agent filter (conversations tab only). Wraps: one chip per agent type
          present in the folder, each carrying a full name, so a workspace with
          a dozen enabled agents runs past the dialog — which is
          `overflow-hidden`, so the tail chips were clipped away and simply
          could not be clicked. Wrapping keeps every filter reachable and lets
          the block grow by a row instead of hiding options. */}
      {activeTab === "conversations" &&
        (availableAgents.length > 1 || agentFilter) && (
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

      {activeTab === "conversations" &&
        open &&
        (failed ? (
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
            select={handleSelectConversation}
          />
        ))}
      {activeTab === "files" && (
        <CommandList className="h-[min(24rem,45dvh)] max-h-none">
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
        </CommandList>
      )}
    </CommandDialog>
  )
}
