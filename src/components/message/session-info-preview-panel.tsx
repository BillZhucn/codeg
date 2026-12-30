"use client"

/**
 * Inline read-only session preview panel for `get_session_info` (`读取会话 #<id>`).
 *
 * Isolation: unlike `LiveTranscriptView`, this panel holds its own React
 * state via read-only metadata and normalized history snapshots and NEVER
 * writes to or removes from `conversation-runtime-store`, so previewing a
 * session that is already open (or streaming) in a tab never disturbs it.
 *
 * Header actions:
 * - "Raw output" / "Session preview" toggle (when `rawOutput` is present) so
 *   the user can inspect the exact text `get_session_info` handed to the agent
 *   as pre-wrapped monospace text rather than corrupted Markdown.
 * - "Open session" button to open/focus the referenced conversation as a
 *   pinned workspace tab (opening its folder first if closed).
 */

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Loader2,
  MessageSquare,
} from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
import { Message, MessageContent } from "@/components/ai-elements/message"
import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import {
  ActivityLiveProvider,
  type ActivityLiveValue,
} from "@/components/message/activity/activity-live-context"
import { TimelineRevealContext } from "@/components/message/activity/use-timeline-window"
import { ContentPartsRenderer } from "@/components/message/content-parts-renderer"
import { DelegationStatusIndexProvider } from "@/components/message/delegation-status-index-context"
import { FileReferenceMenuContext } from "@/components/message/file-reference-actions"
import {
  GoalControlProvider,
  NO_GOAL_ACTIONS,
  type GoalControlValue,
} from "@/components/message/goal-control-context"
import { KnownInvocationsProvider } from "@/components/message/known-invocations-context"
import { MessageScrollProvider } from "@/components/message/message-scroll-context"
import { ModelLabelProvider } from "@/components/message/model-label-context"
import { RunningBackgroundAgentsProvider } from "@/components/message/running-background-agents-context"
import {
  TurnAgentProvider,
  type TurnAgent,
} from "@/components/message/turn-agent-context"
import { UserImageAttachments } from "@/components/message/user-image-attachments"
import { UserResourceLinks } from "@/components/message/user-resource-links"
import { Button } from "@/components/ui/button"
import { useTabStore } from "@/contexts/tab-context"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { EMPTY_TOOL_APPROVALS } from "@/lib/activity/approval"
import { createTimelineAdapter } from "@/lib/adapters/ai-elements-adapter"
import { timelineViewsOf } from "@/lib/adapters/timeline-views"
import { getFolderConversation } from "@/lib/api"
import {
  getConversationTranscript,
  getConversationTranscriptPage,
  getConversationTranscriptItems,
} from "@/lib/api/history-transcript"
import { isStaleTranscriptCursor } from "@/lib/api/transcript"
import {
  sessionsOf,
  accountLeftWith,
  agentOf,
  transcriptFromSnapshot,
  prependPage,
  replaceItems,
  type ClientTranscript,
} from "@/stores/conversation-runtime/transcript"
import { OwnConnectionProvider } from "./own-connection-context"
import { toErrorMessage } from "@/lib/app-error"
import { usePageHandoffName } from "@/lib/browser/use-page-handoff-name"
import { formatConversationTitle } from "@/lib/conversation-title"
import {
  collectDelegationStatusTasks,
  createDelegationStatusIndexer,
} from "@/lib/delegation-status-index"
import type { ConversationStatus, DbConversationSummary } from "@/lib/types"
import { cn, copyTextToClipboard } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const PREVIEW_TAIL_TURNS = 40
const PREVIEW_OLDER_PAGE_TURNS = 40

// Isolate nested transcripts from the enclosing live conversation's controls
// and status so read-only previews never trigger actions or badges on an outer tab.
const READONLY_GOAL_CONTROL: GoalControlValue = {
  onGoalControl: null,
  currentStep: null,
  actions: NO_GOAL_ACTIONS,
}

const READONLY_ACTIVITY_LIVE: ActivityLiveValue = {
  awaitingToolCallId: null,
  awaitingUser: false,
  approvals: EMPTY_TOOL_APPROVALS,
}

const EMPTY_RUNNING_BACKGROUND_AGENTS: ReadonlySet<string> = new Set()

async function readPreview(conversationId: number) {
  const [detail, snapshot] = await Promise.all([
    getFolderConversation(conversationId, {
      tailTurns: PREVIEW_TAIL_TURNS,
      withoutReplies: true,
    }),
    getConversationTranscript(conversationId),
  ])
  return {
    summary: detail.summary,
    transcript: transcriptFromSnapshot(snapshot, null),
  }
}

export interface SessionInfoPreviewPanelProps {
  conversationId: number
  rawOutput?: string | null
  isError?: boolean
}

export function SessionInfoPreviewPanel({
  conversationId,
  rawOutput = null,
  isError = false,
}: SessionInfoPreviewPanelProps) {
  return (
    <SessionInfoPreviewBody
      key={conversationId}
      conversationId={conversationId}
      rawOutput={rawOutput}
      isError={isError}
    />
  )
}

function SessionInfoPreviewBody({
  conversationId,
  rawOutput,
  isError,
}: {
  conversationId: number
  rawOutput: string | null
  isError: boolean
}) {
  const t = useTranslations("Folder.chat.codegMcpTool")
  const sharedT = useTranslations("Folder.chat.shared")
  const pageHandoffName = usePageHandoffName()
  const route = useOptionalWorkbenchRoute()
  const openSession = useContext(SessionLinkOpenerContext)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)

  const trimmedRaw = rawOutput?.trim() ?? ""
  const hasRaw = trimmedRaw.length > 0

  const [viewMode, setViewMode] = useState<"preview" | "raw">(() =>
    isError && hasRaw ? "raw" : "preview"
  )
  const [summary, setSummary] = useState<DbConversationSummary | null>(null)
  const [transcript, setTranscript] = useState<ClientTranscript | null>(null)
  const cursor = transcript?.older
  const turnsOffset = cursor?.before ?? 0
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [olderError, setOlderError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [copiedRaw, setCopiedRaw] = useState(false)

  const mountedRef = useRef(true)
  const copyTimerRef = useRef<number | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const didInitialScrollRef = useRef(false)
  const prependScrollAnchorRef = useRef<{
    scrollHeight: number
    scrollTop: number
  } | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    void readPreview(conversationId)
      .then((result) => {
        if (cancelled) return
        setSummary(result.summary)
        setTranscript(result.transcript)
      })
      .catch((err) => {
        if (cancelled) return
        setError(toErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [conversationId])

  // Expand trimmed tool payloads only while the preview is visible. Never
  // let an old read replace a newly loaded snapshot or a prepended page.
  useEffect(() => {
    if (!transcript || !transcript.trimmed.size || viewMode !== "preview")
      return
    let cancelled = false
    void getConversationTranscriptItems(conversationId, [
      ...transcript.trimmed,
    ]).then(
      ({ items = [] }) => {
        if (cancelled || items.length === 0) return
        setTranscript((current) =>
          current === transcript ? replaceItems(current, items) : current
        )
      },
      () => {
        /* Keep the trimmed previews readable when the session moved. */
      }
    )
    return () => {
      cancelled = true
    }
  }, [conversationId, transcript, viewMode])
  const [adapter] = useState(createTimelineAdapter)
  const text = useMemo(
    () => ({
      attachedResources: sharedT("attachedResources"),
      toolCallFailed: sharedT("toolCallFailed"),
      pageHandoffName,
    }),
    [sharedT, pageHandoffName]
  )
  const messages = useMemo(() => {
    if (!transcript) return []
    const ctx = { text, trimmed: transcript.trimmed }
    return timelineViewsOf(transcript.items, transcript.turns, false).flatMap(
      (view) => adapter.adapt(view, ctx)
    )
  }, [adapter, transcript, text])

  const [indexDelegationStatus] = useState(() =>
    createDelegationStatusIndexer()
  )
  const delegationStatusIndex = useMemo(
    () =>
      indexDelegationStatus(
        messages.map((message) => collectDelegationStatusTasks(message.content))
      ),
    [indexDelegationStatus, messages]
  )

  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const anchor = prependScrollAnchorRef.current
    if (anchor) {
      prependScrollAnchorRef.current = null
      container.scrollTop =
        anchor.scrollTop + (container.scrollHeight - anchor.scrollHeight)
      return
    }
    if (
      !didInitialScrollRef.current &&
      viewMode === "preview" &&
      !loading &&
      messages.length > 0
    ) {
      didInitialScrollRef.current = true
      container.scrollTop = container.scrollHeight
    }
  }, [loading, messages.length, viewMode])

  const handleLoadEarlier = useCallback(async () => {
    if (loadingOlder || !cursor || !transcript) return
    setLoadingOlder(true)
    setOlderError(null)
    try {
      const page = await getConversationTranscriptPage(
        conversationId,
        cursor,
        PREVIEW_OLDER_PAGE_TURNS
      ).catch((err) => {
        if (!isStaleTranscriptCursor(err)) throw err
        return null
      })
      if (!mountedRef.current) return
      if (!page) {
        const fresh = await readPreview(conversationId)
        if (!mountedRef.current) return
        setSummary(fresh.summary)
        setTranscript(fresh.transcript)
        return
      }
      const container = scrollContainerRef.current
      if (container) {
        prependScrollAnchorRef.current = {
          scrollHeight: container.scrollHeight,
          scrollTop: container.scrollTop,
        }
      }
      setTranscript((current) =>
        current && current.loaded === transcript.loaded
          ? prependPage(current, page)
          : current
      )
    } catch (err) {
      if (!mountedRef.current) return
      setOlderError(toErrorMessage(err))
    } finally {
      if (mountedRef.current) setLoadingOlder(false)
    }
  }, [conversationId, loadingOlder, cursor, transcript])

  const canOpen =
    summary?.kind !== "personal" &&
    (summary != null || (!error && openSession != null)) &&
    (route != null || openSession != null)

  const handleOpenSession = useCallback(async () => {
    if (opening || summary?.kind === "personal") return
    setOpening(true)
    try {
      if (summary && route) {
        const workspace = useAppWorkspaceStore.getState()
        if (
          workspace.foldersHydrated &&
          !workspace.folders.some((f) => f.id === summary.folder_id)
        ) {
          await workspace.addFolderToWorkspaceById(summary.folder_id)
        }
        route.openConversations()
        useTabStore
          .getState()
          .openTab(
            summary.folder_id,
            summary.id,
            summary.agent_type,
            true,
            summary.title ?? undefined
          )
        return
      }
      if (openSession) {
        openSession(conversationId)
      }
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      if (mountedRef.current) setOpening(false)
    }
  }, [conversationId, openSession, opening, route, summary])

  const handleCopyRaw = useCallback(async () => {
    if (!trimmedRaw) return
    const ok = await copyTextToClipboard(trimmedRaw)
    if (!ok || !mountedRef.current) return
    setCopiedRaw(true)
    if (copyTimerRef.current != null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setCopiedRaw(false)
    }, 1500)
  }, [trimmedRaw])

  const imageRoot = useMemo(
    () =>
      summary?.origin_cwd ??
      (summary
        ? (allFolders.find((f) => f.id === summary.folder_id)?.path ?? null)
        : null),
    [allFolders, summary]
  )

  const previewSessions = useMemo(
    () => (transcript ? sessionsOf(transcript) : null),
    [transcript]
  )
  const previewTurnAgent = useMemo<TurnAgent>(
    () => ({
      agentType: summary?.agent_type ?? null,
      accountOf: (itemId) =>
        (previewSessions && accountLeftWith(previewSessions, itemId)) ??
        previewSessions?.instance ??
        summary?.agent_instance ??
        null,
      conversationId,
    }),
    [
      conversationId,
      summary?.agent_type,
      summary?.agent_instance,
      previewSessions,
    ]
  )

  const headerTitle = summary?.title
    ? formatConversationTitle(summary.title)
    : t("sessionPreviewTitle", { id: conversationId })

  const subtitle = [
    `#${conversationId}`,
    summary?.model ?? null,
    summary?.git_branch ?? null,
  ]
    .filter(Boolean)
    .join(" · ")

  const status = summary?.status as ConversationStatus | undefined

  return (
    <section
      aria-label={t("sessionPreviewDescription")}
      data-testid="session-info-preview-panel"
      className="flex min-w-0 flex-col"
    >
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {summary ? (
            <AgentIcon
              agentType={summary.agent_type}
              className="size-3.5 shrink-0"
            />
          ) : null}
          {status ? (
            <ConversationStatusDot
              status={status}
              size="sm"
              className={cn(
                status === "in_progress" && "motion-safe:animate-pulse"
              )}
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-semibold text-foreground">
              {headerTitle}
            </div>
            {subtitle ? (
              <div className="truncate text-3xs text-muted-foreground">
                {subtitle}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasRaw ? (
            <div
              role="group"
              aria-label={t("sessionPreviewDescription")}
              className="inline-flex items-center rounded-md border border-border/60 bg-muted/30 p-0.5"
            >
              <Button
                type="button"
                variant={viewMode === "preview" ? "secondary" : "ghost"}
                size="xs"
                className={cn(
                  "h-6 gap-1 px-2",
                  viewMode === "preview"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
                aria-pressed={viewMode === "preview"}
                onClick={() => setViewMode("preview")}
              >
                <MessageSquare className="size-3" aria-hidden />
                {t("sessionPreviewViewTranscript")}
              </Button>
              <Button
                type="button"
                variant={viewMode === "raw" ? "secondary" : "ghost"}
                size="xs"
                className={cn(
                  "h-6 gap-1 px-2",
                  viewMode === "raw"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
                aria-pressed={viewMode === "raw"}
                onClick={() => setViewMode("raw")}
              >
                <Code2 className="size-3" aria-hidden />
                {t("sessionPreviewViewRaw")}
              </Button>
            </div>
          ) : null}
          {canOpen ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="gap-1 px-2"
              disabled={opening}
              onClick={() => void handleOpenSession()}
            >
              {t("sessionPreviewOpen")}
              <ArrowUpRight className="size-3 rtl:-scale-x-100" aria-hidden />
            </Button>
          ) : null}
        </div>
      </header>

      {viewMode === "raw" && hasRaw ? (
        <div className="flex max-h-96 min-w-0 flex-col overflow-y-auto overscroll-contain px-3 py-2.5 [overflow-anchor:none]">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span
              className={cn(
                "text-xs",
                isError ? "text-destructive" : "text-muted-foreground"
              )}
            >
              {isError
                ? t("sessionPreviewRawErrorHint")
                : t("sessionPreviewRawHint")}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0 gap-1 text-muted-foreground hover:text-foreground"
              onClick={() => void handleCopyRaw()}
            >
              {copiedRaw ? (
                <>
                  <Check className="size-3" aria-hidden />
                  {t("sessionPreviewCopiedRaw")}
                </>
              ) : (
                <>
                  <Copy className="size-3" aria-hidden />
                  {t("sessionPreviewCopyRaw")}
                </>
              )}
            </Button>
          </div>
          <pre
            dir="auto"
            data-testid="session-preview-raw-output"
            className={cn(
              "whitespace-pre-wrap break-words rounded-lg border p-2.5 font-mono text-xs leading-5 select-text",
              isError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border/60 bg-muted/40 text-foreground/90"
            )}
          >
            {trimmedRaw}
          </pre>
        </div>
      ) : (
        <>
          {!loading && !error && messages.length > 0 ? (
            <div
              data-testid="session-preview-live-hint"
              className="border-b border-border/50 bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground"
            >
              {t("sessionPreviewLiveHint")}
            </div>
          ) : null}
          <div
            ref={scrollContainerRef}
            className="chat-scroll-port max-h-96 min-w-0 overflow-y-auto overscroll-contain px-3 py-3 [overflow-anchor:none]"
          >
            {loading && messages.length === 0 ? (
              <div className="flex min-h-24 items-center justify-center py-6 text-xs text-muted-foreground">
                <Loader2 className="mr-2 size-3.5 animate-spin" aria-hidden />
                {t("sessionPreviewLoading")}
              </div>
            ) : error && messages.length === 0 ? (
              <div className="flex flex-col items-start gap-2.5">
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
                {hasRaw ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      {t("sessionPreviewErrorWithRaw")}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setViewMode("raw")}
                    >
                      <Code2 className="size-3" aria-hidden />
                      {t("sessionPreviewViewRaw")}
                    </Button>
                  </>
                ) : null}
              </div>
            ) : messages.length > 0 ? (
              <OwnConnectionProvider value={null}>
                <GoalControlProvider value={READONLY_GOAL_CONTROL}>
                  <ActivityLiveProvider value={READONLY_ACTIVITY_LIVE}>
                    <RunningBackgroundAgentsProvider
                      value={EMPTY_RUNNING_BACKGROUND_AGENTS}
                    >
                      <TurnAgentProvider value={previewTurnAgent}>
                        <ModelLabelProvider value={null}>
                          <KnownInvocationsProvider value={null}>
                            <MessageScrollProvider value={null}>
                              <TimelineRevealContext.Provider value={null}>
                                <FileReferenceMenuContext.Provider value={null}>
                                  <MarkdownImageProvider rootPath={imageRoot}>
                                    <DelegationStatusIndexProvider
                                      value={delegationStatusIndex}
                                    >
                                      <div className="flex min-w-0 flex-col gap-3">
                                        {turnsOffset > 0 ? (
                                          <div className="flex flex-col items-center gap-1.5">
                                            <Button
                                              type="button"
                                              variant="outline"
                                              size="xs"
                                              disabled={loadingOlder}
                                              onClick={() =>
                                                void handleLoadEarlier()
                                              }
                                            >
                                              {loadingOlder ? (
                                                <Loader2
                                                  className="size-3 animate-spin"
                                                  aria-hidden
                                                />
                                              ) : null}
                                              {t("sessionPreviewLoadEarlier", {
                                                count: turnsOffset,
                                              })}
                                            </Button>
                                            {olderError ? (
                                              <p
                                                className="text-xs text-destructive"
                                                role="alert"
                                              >
                                                {olderError}
                                              </p>
                                            ) : null}
                                          </div>
                                        ) : null}
                                        {messages.map((message) => (
                                          <TurnAgentProvider
                                            key={message.id}
                                            value={
                                              previewSessions?.starts.length
                                                ? {
                                                    ...previewTurnAgent,
                                                    agentType:
                                                      agentOf(
                                                        previewSessions,
                                                        message.id
                                                      ) ??
                                                      previewTurnAgent.agentType,
                                                  }
                                                : previewTurnAgent
                                            }
                                          >
                                            {message.role === "system" ? (
                                              <div className="rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                                                <ContentPartsRenderer
                                                  parts={message.content}
                                                  role="system"
                                                />
                                              </div>
                                            ) : (
                                              <Message
                                                from={
                                                  message.role === "user"
                                                    ? "user"
                                                    : "assistant"
                                                }
                                              >
                                                {message.role === "user" &&
                                                message.userImages &&
                                                message.userImages.length >
                                                  0 ? (
                                                  <UserImageAttachments
                                                    images={message.userImages}
                                                    className="self-end"
                                                  />
                                                ) : null}
                                                <MessageContent>
                                                  <ContentPartsRenderer
                                                    parts={message.content}
                                                    role={message.role}
                                                  />
                                                </MessageContent>
                                                {message.role === "user" &&
                                                message.userResources &&
                                                message.userResources.length >
                                                  0 ? (
                                                  <UserResourceLinks
                                                    resources={
                                                      message.userResources
                                                    }
                                                    className="self-end"
                                                  />
                                                ) : null}
                                              </Message>
                                            )}
                                          </TurnAgentProvider>
                                        ))}
                                      </div>
                                    </DelegationStatusIndexProvider>
                                  </MarkdownImageProvider>
                                </FileReferenceMenuContext.Provider>
                              </TimelineRevealContext.Provider>
                            </MessageScrollProvider>
                          </KnownInvocationsProvider>
                        </ModelLabelProvider>
                      </TurnAgentProvider>
                    </RunningBackgroundAgentsProvider>
                  </ActivityLiveProvider>
                </GoalControlProvider>
              </OwnConnectionProvider>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("sessionPreviewEmpty")}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  )
}
