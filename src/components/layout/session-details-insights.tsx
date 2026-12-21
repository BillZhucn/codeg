"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ArrowUpRightIcon,
  BotIcon,
  Check,
  ChevronDown,
  ListChecks,
  Loader2,
  MessageCircleQuestionMark,
  MessageCirclePlus,
  MessagesSquare,
  PanelRight,
  RefreshCw,
  ShieldCheck,
  Unlink,
  Users,
  Workflow,
} from "lucide-react"

import { AgentIcon } from "@/components/agent-icon"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { useDetachAskConversation } from "@/components/conversations/use-detach-ask-conversation"
import { RailIcon } from "@/components/message/activity/rail-icon"
import { StatusFigure } from "@/components/message/activity/step-visuals"
import {
  MessageNavList,
  SubAgentItemRow,
} from "@/components/message/conversation-message-nav"
import { useIdentityAssistant } from "@/components/message/delegation-identity"
import { BotAvatar } from "@/components/personal-agent/bot-avatar"
import { getPriorityKey, getStatusKey } from "@/components/message/plan-card"
import { SelectionAskComposer } from "@/components/message/selection-ask-composer"
import { SessionViewerHost } from "@/components/message/session-viewer-host"
import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import { SwarmStatusBadge } from "@/components/message/swarm-board-drawer"
import {
  TeamworkPhaseBadge,
  TeamworkStatusBadge,
} from "@/components/message/teamwork-board-drawer"
import { Badge } from "@/components/ui/badge"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  useLinkedConversations,
  type LinkedConversationKind,
} from "@/hooks/use-ask-conversations"
import { useAntigravitySwarmBoard } from "@/hooks/use-antigravity-swarm-board"
import { useAntigravityTeamworkBoard } from "@/hooks/use-antigravity-teamwork-board"
import { useChildSubAgentConversations } from "@/hooks/use-child-subagent-conversations"
import type { StepStatus } from "@/lib/activity/types"
import { shortAgentId } from "@/lib/collab-tool"
import { formatConversationTitle } from "@/lib/conversation-title"
import {
  useSessionDetailsMessageNavOrder,
  useSessionDetailsSectionOpen,
} from "@/lib/session-details-prefs"
import {
  dedupeDbChildSubAgents,
  EMPTY_SUB_AGENT_ITEMS,
  isDelegationSubAgent,
  mergeConversationSubAgents,
  subAgentItemKey,
  type AgentSessionSubAgentItem,
  type TranscriptSwarmSummary,
} from "@/lib/session-subagents"
import type {
  AgentType,
  AntigravitySwarmBoard,
  AntigravityTeamworkBoard,
  ConversationStatus,
  DbConversationSummary,
  PlanEntryInfo,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { useOptionalWorkspaceActions } from "@/contexts/workspace-context"
import { SESSION_DETAILS_GUTTER } from "./session-details-layout"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAskConversationDrawerStore } from "@/stores/ask-conversation-drawer-store"
import {
  demandTranscriptNav,
  useTranscriptInsightsPart,
} from "@/stores/transcript-insights-store"

/** What a question asked from the panel starts from: the conversation's own
 *  agent, in its folder — where the ask's row is created. */
export interface SessionDetailsAskTarget {
  agentType: AgentType
  folderId: number
  workingDir: string
  /** The conversation's title, for the composer's mention of it. */
  title: string | null
}

interface SessionDetailsInsightsProps {
  /** The active tab's runtime conversation id (`runtimeConversationId ??
   *  conversationId`) — the key its transcript publishes under. */
  conversationId: number | null
  /** The active tab's persisted conversation id — what its ask and check
   *  conversations are linked to. */
  dbConversationId: number | null
  /** Agent owning the active session (used for Antigravity `/swarm` state). */
  agentType?: AgentType | null
  /** External native session id on disk (used for Antigravity `/swarm` dir). */
  externalId?: string | null
  /** Where a question asked from the ask section goes; `null` while the
   *  conversation has nowhere to open one (no folder known yet). */
  askTarget?: SessionDetailsAskTarget | null
  /** The panel and this tab are on screen. The navigator's rows are only
   *  computed while they are. */
  active: boolean
}

/**
 * The part of the Session Details side panel that follows the conversation's
 * transcript, each part a section under the summary: the agent's plan,
 * the ask conversations opened from it ("ask about this selection"), the
 * personal agent's checks of its messages ("is this right?") and the message
 * navigator, whose messages carry
 * the sub-agents they started and the files they changed — what the
 * conversation page used to stack as chips over the messages' top inline-start
 * corner. The transcript derives them and publishes them to the insights store
 * (see `MessageListView`'s `insightsInSidebar`); each section reads its own
 * part and renders nothing while that part is empty.
 *
 * Both lay their rows, headers included, on one grid: a narrow left column
 * — the headers' icons, the plan's step icons, the navigator's message
 * numbers — and the text beside it. Nothing reaches past the hairlines
 * between the sections: rows run from where they start to where they end, and
 * take no fill.
 *
 * The navigator's sub-agent cards open their "查看会话" drawer through a host
 * of their own: the transcript's host is in another branch of the tree, and
 * keeping the drawer here rather than in a card means a card leaving the list
 * doesn't close it. File rows use it too, to open a file beside the transcript
 * on routes that cover the workspace's file column.
 */
export function SessionDetailsInsights({
  conversationId,
  dbConversationId,
  agentType = null,
  externalId = null,
  askTarget = null,
  active,
}: SessionDetailsInsightsProps) {
  const swarmSessionId =
    agentType === "antigravity" && externalId ? externalId : null
  const transcriptSwarm = useTranscriptInsightsPart(
    conversationId,
    (i) => i.swarm ?? null
  )
  const roundRunning = useTranscriptInsightsPart(conversationId, (i) =>
    Boolean(i.nav.running)
  )
  const liveHint = Boolean(roundRunning)
  const {
    board: swarmBoard,
    refreshing: swarmRefreshing,
    refresh: refreshSwarm,
  } = useAntigravitySwarmBoard({
    sessionId: swarmSessionId,
    active: active && swarmSessionId != null,
    liveHint,
    postsLimit: 0,
  })
  const {
    board: teamworkBoard,
    refreshing: teamworkRefreshing,
    refresh: refreshTeamwork,
  } = useAntigravityTeamworkBoard({
    sessionId: swarmSessionId,
    active: active && swarmSessionId != null,
    liveHint,
    includeDocs: false,
  })
  const publishedSubAgents = useTranscriptInsightsPart(
    conversationId,
    (i) => i.subAgents ?? null
  )
  const transcriptTeamworkSentinels = useMemo(() => {
    if (!publishedSubAgents || publishedSubAgents.length === 0) return []
    const out: AgentSessionSubAgentItem[] = []
    const seen = new Set<string>()
    for (const item of publishedSubAgents) {
      if (
        !isDelegationSubAgent(item) &&
        item.kind === "agentSession" &&
        item.agentType === "antigravity" &&
        item.subagentType?.toLowerCase() === "teamwork" &&
        !seen.has(item.sessionId)
      ) {
        seen.add(item.sessionId)
        out.push(item)
      }
    }
    return out
  }, [publishedSubAgents])
  const excludedSubAgentSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const member of swarmBoard?.members ?? []) {
      if (member.conversation_id && member.conversation_id !== swarmSessionId) {
        ids.add(member.conversation_id)
      }
    }
    for (const run of teamworkBoard?.runs ?? []) {
      if (run.sentinel_id && run.sentinel_id !== swarmSessionId) {
        ids.add(run.sentinel_id)
      }
      for (const member of run.members) {
        if (
          member.conversation_id &&
          member.conversation_id !== swarmSessionId
        ) {
          ids.add(member.conversation_id)
        }
      }
    }
    for (const item of transcriptTeamworkSentinels) {
      if (item.sessionId && item.sessionId !== swarmSessionId) {
        ids.add(item.sessionId)
      }
    }
    return ids
  }, [swarmBoard, teamworkBoard, transcriptTeamworkSentinels, swarmSessionId])

  return (
    // The sections are the tab's own children, spaced like the rest of it.
    <SessionViewerHost conversationId={conversationId}>
      <PlanSection conversationId={conversationId} />
      <SwarmSection
        swarmSessionId={swarmSessionId}
        board={swarmBoard}
        transcriptSwarm={transcriptSwarm}
        refreshing={swarmRefreshing}
        liveHint={liveHint}
        onRefresh={() => void refreshSwarm()}
      />
      <TeamworkSection
        teamworkSessionId={swarmSessionId}
        board={teamworkBoard}
        fallbackSentinels={transcriptTeamworkSentinels}
        refreshing={teamworkRefreshing}
        liveHint={liveHint}
        onRefresh={() => void refreshTeamwork()}
      />
      <SubAgentsSection
        conversationId={conversationId}
        dbConversationId={dbConversationId}
        excludeSessionIds={excludedSubAgentSessionIds}
      />
      <LinkedConversationsSection
        kind="ask"
        parentConversationId={dbConversationId}
        askTarget={askTarget}
      />
      <LinkedConversationsSection
        kind="check"
        parentConversationId={dbConversationId}
      />
      <MessageNavSection conversationId={conversationId} active={active} />
    </SessionViewerHost>
  )
}

/**
 * A section of the panel: a header row — the section's icon and title, then
 * at its end a summary of what it holds and the chevron that folds it — then
 * its body. The icon takes the rows' left column, over their step icons and
 * message numbers, so the title lines up with the text of the rows under it.
 * The body renders in either state: what a section still shows while folded
 * is its own business. A `sticky` header stays at the top of the panel while
 * the section scrolls under it, painted the panel's colour across its full
 * width so the rows going under it don't show through.
 */
function InsightsSection({
  icon,
  title,
  summary,
  open,
  onOpenChange,
  sticky = false,
  headerAction,
  children,
}: {
  icon: ReactNode
  title: string
  summary: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  sticky?: boolean
  headerAction?: ReactNode
  children: ReactNode
}) {
  return (
    <section className={cn("min-w-0 py-1.5", open && "pb-3")}>
      <h3
        className={cn(
          "flex min-w-0 items-center gap-1",
          sticky && cn("ws-surface sticky top-0 z-10", SESSION_DETAILS_GUTTER)
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          className="group/section flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span
            aria-hidden="true"
            className="flex w-5 shrink-0 justify-center text-foreground [&>svg]:size-4"
          >
            {icon}
          </span>
          {/* Hovered, the header says it is a control the way a link does:
              its title underlined. */}
          <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold text-foreground decoration-foreground/40 underline-offset-4 group-hover/section:underline">
            {title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums transition-colors group-hover/section:text-foreground">
            {summary}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/section:text-foreground motion-safe:transition-[color,rotate]",
              // Folded it points along the line, at the end it sits at;
              // open, down at what it shows.
              !open && "-rotate-90 rtl:rotate-90"
            )}
          />
        </button>
        {headerAction}
      </h3>
      {children}
    </section>
  )
}

/** The plan's progress, one segment per step: done, under way, to do. */
function PlanProgress({ entries }: { entries: readonly PlanEntryInfo[] }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "mt-0.5 mb-1.5 flex",
        entries.length > 12 ? "gap-0.5" : "gap-1"
      )}
    >
      {entries.map((entry, index) => (
        <span
          key={index}
          data-plan-segment={entry.status}
          className={cn(
            "h-1 min-w-0 flex-1 rounded-full",
            entry.status === "completed"
              ? "bg-emerald-500"
              : entry.status === "in_progress"
                ? "bg-blue-500"
                : "bg-muted-foreground/15"
          )}
        />
      ))}
    </div>
  )
}

function PlanStepIcon({
  status,
  streaming,
}: {
  status: string
  streaming: boolean
}) {
  if (status === "completed") {
    return (
      <span className="flex size-3.5 items-center justify-center rounded-full bg-emerald-500 text-white">
        <Check className="size-2.5" strokeWidth={3} />
      </span>
    )
  }
  if (status === "in_progress") {
    // Spinning only while the agent is at work; a reply that stopped leaves
    // the step it was on marked, not moving.
    return streaming ? (
      <Loader2 className="size-3.5 animate-spin text-blue-500" />
    ) : (
      <span className="flex size-3.5 items-center justify-center rounded-full border-[1.5px] border-blue-500">
        <span className="size-1.5 rounded-full bg-blue-500" />
      </span>
    )
  }
  return (
    <span className="size-3.5 rounded-full border-[1.5px] border-muted-foreground/35" />
  )
}

/** Plan steps, one line each, the whole step — with its status and priority
 *  — in its tooltip. The step under way is set in a heavier weight. */
function PlanSteps({
  entries,
  streaming,
}: {
  entries: readonly PlanEntryInfo[]
  streaming: boolean
}) {
  const t = useTranslations("Folder.chat.agentPlanOverlay")
  return (
    <ul className="space-y-px">
      {entries.map((entry, index) => {
        const status = t(getStatusKey(entry.status))
        const priority = t(getPriorityKey(entry.priority))
        return (
          <li
            key={`${entry.content}-${index}`}
            title={`${entry.content}\n${status} · ${priority}`}
            className="flex h-7 min-w-0 items-center gap-2"
          >
            <span
              aria-hidden="true"
              className="flex w-5 shrink-0 justify-center"
            >
              <PlanStepIcon status={entry.status} streaming={streaming} />
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[0.8125rem]",
                entry.status === "completed"
                  ? "text-muted-foreground line-through decoration-muted-foreground/40"
                  : entry.status === "in_progress"
                    ? "font-medium text-foreground"
                    : "text-foreground/85"
              )}
            >
              {entry.content}
            </span>
            <span className="sr-only">{status}</span>
          </li>
        )
      })}
    </ul>
  )
}

function PlanSection({ conversationId }: { conversationId: number | null }) {
  const t = useTranslations("Folder.chat.agentPlanOverlay")
  const plan = useTranscriptInsightsPart(conversationId, (i) => i.plan)
  const [open, setOpen] = useSessionDetailsSectionOpen("plan")
  if (plan == null || plan.entries.length === 0) return null
  const completed = plan.entries.filter(
    (entry) => entry.status === "completed"
  ).length
  // Folded, the plan still shows how far it has come and the step under way:
  // what the agent is doing now.
  const steps = open
    ? plan.entries
    : plan.entries.filter((entry) => entry.status === "in_progress")
  return (
    <InsightsSection
      icon={<ListChecks />}
      title={t("title")}
      summary={`${completed}/${plan.entries.length}`}
      open={open}
      onOpenChange={setOpen}
    >
      <PlanProgress entries={plan.entries} />
      {steps.length > 0 && (
        <PlanSteps entries={steps} streaming={plan.streaming} />
      )}
    </InsightsSection>
  )
}

function dbChildStepStatus(status: string): StepStatus {
  switch (status) {
    case "in_progress":
    case "running":
      return "running"
    case "error":
    case "failed":
      return "failed"
    case "cancelled":
    case "canceled":
      return "cancelled"
    default:
      return "succeeded"
  }
}

function DbChildSubAgentRow({
  conversation,
}: {
  conversation: DbConversationSummary
}) {
  const t = useTranslations("Folder.chat.delegation")
  const tActivity = useTranslations("Folder.chat.activity")
  const viewerHost = useSessionViewerHost()
  const title =
    formatConversationTitle(conversation.title) ||
    (conversation.external_id
      ? `#${shortAgentId(conversation.external_id)}`
      : t("unknownAgent"))
  const stepStatus = dbChildStepStatus(conversation.status)
  const openable = viewerHost != null

  const statusWord =
    stepStatus === "running" ? (
      t("status.running")
    ) : stepStatus === "failed" ? (
      <StatusFigure status="failed" />
    ) : stepStatus === "cancelled" ? (
      <StatusFigure status="cancelled" />
    ) : (
      tActivity("metric.done")
    )

  const body = (
    <>
      <span
        aria-hidden="true"
        className="flex h-5 w-5 shrink-0 items-center justify-center"
      >
        <RailIcon
          glyph={<LinkedRowIcon conversation={conversation} />}
          status={stepStatus}
          label={tActivity("kind.agent")}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex h-5 min-w-0 items-center gap-1.5 text-xs">
          <span
            dir="auto"
            className="min-w-0 truncate font-semibold text-foreground transition-colors group-hover/agent:text-primary"
          >
            {title}
          </span>
          <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
            {statusWord}
          </span>
          <span className="flex w-3.5 shrink-0 justify-center">
            {openable ? (
              <ArrowUpRightIcon
                aria-hidden="true"
                className="size-3.5 text-muted-foreground transition-colors group-hover/agent:text-primary rtl:-scale-x-100"
              />
            ) : null}
          </span>
        </span>
      </span>
    </>
  )

  const line = "flex w-full min-w-0 items-start gap-2 rounded-lg py-1"
  if (openable) {
    return (
      <button
        type="button"
        data-testid="session-sub-agent-child"
        title={t("openDetail")}
        onClick={() =>
          viewerHost.open({ kind: "childConversation", conversation })
        }
        className={cn(
          line,
          "group/agent text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        )}
      >
        {body}
      </button>
    )
  }
  return (
    <div data-testid="session-sub-agent-child" className={line}>
      {body}
    </div>
  )
}

function SwarmSection({
  swarmSessionId,
  board,
  transcriptSwarm,
  refreshing,
  liveHint,
  onRefresh,
}: {
  swarmSessionId: string | null
  board: AntigravitySwarmBoard | null
  transcriptSwarm: TranscriptSwarmSummary | null
  refreshing: boolean
  liveHint: boolean
  onRefresh: () => void
}) {
  const t = useTranslations("Folder.chat.swarmBoard")
  const viewerHost = useSessionViewerHost()
  const [open, setOpen] = useSessionDetailsSectionOpen("swarm")

  const displayMembers = useMemo(() => {
    if (board && board.members.length > 0) {
      return board.members.map((member) => ({
        name: member.name,
        conversationId: member.conversation_id,
        role: member.role,
        status: member.status,
        model: member.model,
        task: board.plan?.tasks[member.name] ?? null,
      }))
    }
    if (transcriptSwarm && transcriptSwarm.members.length > 0) {
      return transcriptSwarm.members.map((member) => ({
        name: member.name,
        conversationId: null as string | null,
        role: "worker",
        status: member.status,
        model: member.model,
        task: member.brief,
      }))
    }
    return []
  }, [board, transcriptSwarm])

  if (board == null && transcriptSwarm == null) return null

  const activeCount = displayMembers.filter(
    (m) => m.status === "working" || m.status === "waiting"
  ).length
  const title = board?.title || transcriptSwarm?.title || t("title")
  const summary =
    activeCount > 0
      ? t("activeSummary", {
          active: activeCount,
          total: displayMembers.length,
        })
      : t("memberCount", { count: displayMembers.length })

  const headerAction = swarmSessionId ? (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        data-testid="swarm-section-refresh"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={t("refresh")}
        title={t("refresh")}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        <RefreshCw
          aria-hidden="true"
          className={cn("size-3.5", refreshing && "animate-spin")}
        />
      </button>
      {board != null && viewerHost ? (
        <button
          type="button"
          data-testid="swarm-open-board"
          onClick={() =>
            viewerHost.open({
              kind: "swarmBoard",
              sessionId: swarmSessionId,
              liveHint,
            })
          }
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span>{t("openBoard")}</span>
          <ArrowUpRightIcon
            aria-hidden="true"
            className="size-3 rtl:-scale-x-100"
          />
        </button>
      ) : null}
    </div>
  ) : null

  return (
    <InsightsSection
      icon={<Users />}
      title={title}
      summary={summary}
      open={open}
      onOpenChange={setOpen}
      headerAction={headerAction}
    >
      {open && (
        <div
          data-testid="swarm-section-body"
          className="ws-msg-scope max-h-72 space-y-px overflow-y-auto overscroll-contain"
        >
          {board == null && transcriptSwarm != null ? (
            <p className="pb-1 text-2xs text-muted-foreground">
              {t("fallbackRosterHint")}
            </p>
          ) : null}
          {displayMembers.map((member) => {
            const canOpen = Boolean(
              viewerHost &&
              member.conversationId &&
              member.conversationId !== swarmSessionId
            )
            const stepStatus: StepStatus =
              member.status === "working" || member.status === "waiting"
                ? "running"
                : "succeeded"
            const isCoordinator = member.role.toLowerCase() === "coordinator"

            const body = (
              <>
                <span
                  aria-hidden="true"
                  className="flex h-5 w-5 shrink-0 items-center justify-center"
                >
                  <RailIcon
                    glyph={
                      <AgentIcon agentType="antigravity" className="size-4" />
                    }
                    status={stepStatus}
                    label={member.name}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex h-5 min-w-0 items-center gap-1.5 text-xs">
                    <span
                      dir="auto"
                      className={cn(
                        "min-w-0 truncate font-semibold text-foreground",
                        canOpen &&
                          "transition-colors group-hover/swarm:text-primary"
                      )}
                    >
                      {member.name}
                    </span>
                    {isCoordinator ? (
                      <Badge
                        variant="secondary"
                        className="h-4 px-1 text-[10px]"
                      >
                        {t("role.coordinator")}
                      </Badge>
                    ) : null}
                    {member.model ? (
                      <span
                        title={member.model}
                        className="hidden max-w-28 truncate font-mono text-2xs text-muted-foreground sm:inline"
                      >
                        {member.model}
                      </span>
                    ) : null}
                    <span className="ms-auto shrink-0">
                      <SwarmStatusBadge status={member.status} />
                    </span>
                    <span className="flex w-3.5 shrink-0 justify-center">
                      {canOpen ? (
                        <ArrowUpRightIcon
                          aria-hidden="true"
                          className="size-3.5 text-muted-foreground transition-colors group-hover/swarm:text-primary rtl:-scale-x-100"
                        />
                      ) : null}
                    </span>
                  </span>
                  {member.task ? (
                    <span
                      dir="auto"
                      className="block truncate text-2xs text-muted-foreground"
                    >
                      {member.task}
                    </span>
                  ) : null}
                </span>
              </>
            )

            const rowClass =
              "flex w-full min-w-0 items-start gap-2 rounded-lg py-1"
            return canOpen ? (
              <button
                key={member.name}
                type="button"
                data-testid={`swarm-member-${member.name}`}
                title={t("openTranscript")}
                onClick={() =>
                  viewerHost?.open({
                    kind: "agentSession",
                    sessionId: member.conversationId!,
                    agentType: "antigravity",
                    subagentType: member.name,
                    description: member.model ?? member.task,
                    ...(swarmSessionId ? { swarmSessionId } : {}),
                    live:
                      member.status === "working" ||
                      member.status === "waiting",
                  })
                }
                className={cn(
                  rowClass,
                  "group/swarm text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                )}
              >
                {body}
              </button>
            ) : (
              <div
                key={member.name}
                data-testid={`swarm-member-${member.name}`}
                className={rowClass}
              >
                {body}
              </div>
            )
          })}
        </div>
      )}
    </InsightsSection>
  )
}

function TeamworkSection({
  teamworkSessionId,
  board,
  fallbackSentinels,
  refreshing,
  liveHint,
  onRefresh,
}: {
  teamworkSessionId: string | null
  board: AntigravityTeamworkBoard | null
  fallbackSentinels: readonly AgentSessionSubAgentItem[]
  refreshing: boolean
  liveHint: boolean
  onRefresh: () => void
}) {
  const t = useTranslations("Folder.chat.teamworkBoard")
  const viewerHost = useSessionViewerHost()
  const [open, setOpen] = useSessionDetailsSectionOpen("teamwork")

  const primaryRun = board && board.runs.length > 0 ? board.runs[0] : null

  const displayMembers = useMemo(() => {
    if (primaryRun && primaryRun.members.length > 0) {
      return primaryRun.members.map((member) => ({
        conversationId: member.conversation_id,
        role: member.role,
        tier: member.tier,
        agentName: member.agent_name,
        status: member.status,
        stepCount: member.step_count,
        detail:
          [member.milestone, member.owned_files, member.status_detail]
            .filter(Boolean)
            .join(" · ") || null,
      }))
    }
    if (fallbackSentinels.length > 0) {
      return fallbackSentinels.map((item) => ({
        conversationId: item.sessionId,
        role: item.description ?? "Sentinel",
        tier: "sentinel",
        agentName: item.subagentType ?? "teamwork",
        status:
          item.live || item.status === "running" || item.status === "launched"
            ? "working"
            : item.status === "failed"
              ? "failed"
              : "completed",
        stepCount: 0,
        detail: item.prompt,
      }))
    }
    return []
  }, [primaryRun, fallbackSentinels])

  if (primaryRun == null && fallbackSentinels.length === 0) return null

  const activeCount = displayMembers.filter(
    (m) => m.status === "working" || m.status === "waiting"
  ).length
  const title = primaryRun?.title || t("title")
  const summary =
    activeCount > 0
      ? t("activeSummary", {
          active: activeCount,
          total: displayMembers.length,
        })
      : t("memberCount", { count: displayMembers.length })

  const headerAction = teamworkSessionId ? (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        data-testid="teamwork-section-refresh"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={t("refresh")}
        title={t("refresh")}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        <RefreshCw
          aria-hidden="true"
          className={cn("size-3.5", refreshing && "animate-spin")}
        />
      </button>
      {primaryRun != null && viewerHost ? (
        <button
          type="button"
          data-testid="teamwork-open-board"
          onClick={() =>
            viewerHost.open({
              kind: "teamworkBoard",
              sessionId: teamworkSessionId,
              liveHint,
            })
          }
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span>{t("openBoard")}</span>
          <ArrowUpRightIcon
            aria-hidden="true"
            className="size-3 rtl:-scale-x-100"
          />
        </button>
      ) : null}
    </div>
  ) : null

  return (
    <InsightsSection
      icon={<Workflow />}
      title={title}
      summary={summary}
      open={open}
      onOpenChange={setOpen}
      headerAction={headerAction}
    >
      {open && (
        <div
          data-testid="teamwork-section-body"
          className="ws-msg-scope max-h-72 space-y-px overflow-y-auto overscroll-contain"
        >
          {primaryRun ? (
            <div className="mb-1 flex flex-wrap items-center gap-1.5 pb-0.5">
              <TeamworkPhaseBadge phase={primaryRun.phase} />
              {primaryRun.verdict ? (
                <Badge
                  variant="outline"
                  className="h-4.5 gap-1 px-1.5 text-[10px]"
                >
                  <ShieldCheck aria-hidden="true" className="size-2.5" />
                  {primaryRun.verdict}
                </Badge>
              ) : null}
              {board && board.runs.length > 1 ? (
                <span className="ms-auto text-2xs text-muted-foreground tabular-nums">
                  {t("runCount", { count: board.runs.length })}
                </span>
              ) : null}
            </div>
          ) : (
            <p className="pb-1 text-2xs text-muted-foreground">
              {t("fallbackRosterHint")}
            </p>
          )}
          {displayMembers.map((member) => {
            const canOpen = Boolean(
              viewerHost &&
              member.conversationId &&
              member.conversationId !== teamworkSessionId
            )
            const stepStatus: StepStatus =
              member.status === "working" || member.status === "waiting"
                ? "running"
                : member.status === "failed"
                  ? "failed"
                  : "succeeded"
            const isOrchestrator = member.tier === "orchestrator"
            const isSentinel = member.tier === "sentinel"

            const body = (
              <>
                <span
                  aria-hidden="true"
                  className="flex h-5 w-5 shrink-0 items-center justify-center"
                >
                  <RailIcon
                    glyph={
                      <AgentIcon agentType="antigravity" className="size-4" />
                    }
                    status={stepStatus}
                    label={member.role}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex h-5 min-w-0 items-center gap-1.5 text-xs">
                    <span
                      dir="auto"
                      className={cn(
                        "min-w-0 truncate font-semibold text-foreground",
                        canOpen &&
                          "transition-colors group-hover/teamwork:text-primary"
                      )}
                    >
                      {member.role}
                    </span>
                    {isOrchestrator ? (
                      <Badge
                        variant="secondary"
                        className="h-4 shrink-0 px-1 text-[10px]"
                      >
                        {t("tier.orchestrator")}
                      </Badge>
                    ) : isSentinel ? (
                      <Badge
                        variant="secondary"
                        className="h-4 shrink-0 px-1 text-[10px]"
                      >
                        {t("tier.sentinel")}
                      </Badge>
                    ) : null}
                    {member.stepCount > 0 ? (
                      <span className="hidden shrink-0 text-2xs text-muted-foreground tabular-nums sm:inline">
                        {t("stepCount", { count: member.stepCount })}
                      </span>
                    ) : null}
                    <span className="ms-auto shrink-0">
                      <TeamworkStatusBadge status={member.status} />
                    </span>
                    <span className="flex w-3.5 shrink-0 justify-center">
                      {canOpen ? (
                        <ArrowUpRightIcon
                          aria-hidden="true"
                          className="size-3.5 text-muted-foreground transition-colors group-hover/teamwork:text-primary rtl:-scale-x-100"
                        />
                      ) : null}
                    </span>
                  </span>
                  {member.detail ? (
                    <span
                      dir="auto"
                      className="block truncate text-2xs text-muted-foreground"
                    >
                      {member.detail}
                    </span>
                  ) : null}
                </span>
              </>
            )

            const rowClass =
              "flex w-full min-w-0 items-start gap-2 rounded-lg py-1"
            return canOpen ? (
              <button
                key={member.conversationId}
                type="button"
                data-testid={`teamwork-member-${member.conversationId}`}
                title={t("openTranscript")}
                onClick={() =>
                  viewerHost?.open({
                    kind: "agentSession",
                    sessionId: member.conversationId,
                    agentType: "antigravity",
                    subagentType: member.agentName,
                    description: member.role,
                    ...(teamworkSessionId ? { teamworkSessionId } : {}),
                    live:
                      member.status === "working" ||
                      member.status === "waiting",
                  })
                }
                className={cn(
                  rowClass,
                  "group/teamwork text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                )}
              >
                {body}
              </button>
            ) : (
              <div
                key={member.conversationId}
                data-testid={`teamwork-member-${member.conversationId}`}
                className={rowClass}
              >
                {body}
              </div>
            )
          })}
        </div>
      )}
    </InsightsSection>
  )
}

/**
 * Unified conversation-level list of every sub-agent spawned or linked under
 * this session — combining transcript sub-agent calls (Codex, Claude Code,
 * Antigravity `invoke_subagent` / `run_workflow`, Grok, `codeg-mcp`
 * delegations) with persisted DB child conversations (`parent_id` linked,
 * including legacy or re-parented sub-agent sessions).
 */
function SubAgentsSection({
  conversationId,
  dbConversationId,
  excludeSessionIds,
}: {
  conversationId: number | null
  dbConversationId: number | null
  excludeSessionIds?: ReadonlySet<string>
}) {
  const t = useTranslations("Folder.chat.subAgentOverlay")
  const tNav = useTranslations("Folder.chat.messageNav")
  const publishedSubAgents = useTranscriptInsightsPart(
    conversationId,
    (i) => i.subAgents ?? null
  )
  const nav = useTranscriptInsightsPart(conversationId, (i) => i.nav)
  const actions = useTranscriptInsightsPart(conversationId, (i) => i.actions)
  const dbChildren = useChildSubAgentConversations(dbConversationId)
  const [open, setOpen] = useSessionDetailsSectionOpen("subAgents")

  const rawTranscriptItems = useMemo(() => {
    if (publishedSubAgents && publishedSubAgents.length > 0) {
      return mergeConversationSubAgents(publishedSubAgents)
    }
    if (nav && nav.entries.length > 0) {
      const fromNav = nav.entries.flatMap((entry) => entry.subAgents)
      return fromNav.length > 0 ? mergeConversationSubAgents(fromNav) : []
    }
    return EMPTY_SUB_AGENT_ITEMS
  }, [publishedSubAgents, nav])

  const transcriptItems = useMemo(() => {
    if (!excludeSessionIds || excludeSessionIds.size === 0) {
      return rawTranscriptItems
    }
    return rawTranscriptItems.filter(
      (item) =>
        isDelegationSubAgent(item) ||
        item.kind !== "agentSession" ||
        !excludeSessionIds.has(item.sessionId)
    )
  }, [rawTranscriptItems, excludeSessionIds])

  const extraDbChildren = useMemo(() => {
    const deduped = dedupeDbChildSubAgents(rawTranscriptItems, dbChildren)
    if (!excludeSessionIds || excludeSessionIds.size === 0) return deduped
    return deduped.filter(
      (child) => !child.external_id || !excludeSessionIds.has(child.external_id)
    )
  }, [rawTranscriptItems, dbChildren, excludeSessionIds])

  const handleRevealTurn = useCallback(
    (turnId: string | null | undefined, turnIndex?: number | null) => {
      if (!turnId || !actions) return
      const entry = nav?.entries.find(
        (candidate) => candidate.turnId === turnId
      )
      if (entry) {
        actions.selectNavEntry(entry)
        return
      }
      actions.revealTurn?.(turnId, turnIndex ?? null)
    },
    [nav, actions]
  )

  const totalCount = transcriptItems.length + extraDbChildren.length
  if (totalCount === 0) return null

  return (
    <InsightsSection
      icon={<BotIcon />}
      title={t("title")}
      summary={tNav("subAgentCount", { count: totalCount })}
      open={open}
      onOpenChange={setOpen}
    >
      {open && (
        <div className="ws-msg-scope max-h-72 space-y-px overflow-y-auto overscroll-contain">
          {transcriptItems.map((item) => (
            <SubAgentItemRow
              key={subAgentItemKey(item)}
              item={item}
              onRevealTurn={handleRevealTurn}
            />
          ))}
          {extraDbChildren.map((child) => (
            <DbChildSubAgentRow key={`db-${child.id}`} conversation={child} />
          ))}
        </div>
      )}
    </InsightsSection>
  )
}

/** What each list of `LinkedConversationsSection` is called and drawn by. */
const LINKED_SECTION = {
  ask: {
    namespace: "Folder.askConversations",
    icon: <MessageCircleQuestionMark />,
    pref: "askConversations",
  },
  check: {
    namespace: "Folder.checkConversations",
    icon: <ShieldCheck />,
    pref: "checkConversations",
  },
} as const

/**
 * The conversations linked to this one, newest first — the same rows the
 * sidebar nests under it: the asks opened from its transcript ("ask about this
 * selection"), or the personal agent's checks of its messages ("is this
 * right?"), a section each. A row opens its conversation in the ask drawer to go
 * on with it (or watch it), and its button turns it into an ordinary
 * conversation, which moves it to the root of the sidebar.
 *
 * The asks' section is always there for a conversation that exists, empty or
 * not: it is also where a question about the whole conversation is asked
 * (`AskThisConversation`), no selection needed. The checks' renders nothing
 * while there are none.
 */
function LinkedConversationsSection({
  kind,
  parentConversationId,
  askTarget = null,
}: {
  kind: LinkedConversationKind
  parentConversationId: number | null
  askTarget?: SessionDetailsAskTarget | null
}) {
  const section = LINKED_SECTION[kind]
  // The words of converting, and its dialog's, are the asks' for both.
  const t = useTranslations("Folder.askConversations")
  const tSection = useTranslations(section.namespace)
  const asks = useLinkedConversations(parentConversationId, kind)
  const [open, setOpen] = useSessionDetailsSectionOpen(section.pref)
  const openExisting = useAskConversationDrawerStore((s) => s.openExisting)
  const openId = useAskConversationDrawerStore(
    (s) => s.target?.conversationId ?? null
  )
  const openAskTab = useOptionalWorkspaceActions()?.openAskTab ?? null
  const detach = useDetachAskConversation()
  const revealDrawer = useRevealAskDrawer()
  // The row to confirm converting, kept after the dialog closes so its text
  // doesn't empty out while it animates away.
  const [confirming, setConfirming] = useState<{
    id: number
    title: string
  } | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // The section outlives a switch to another tab — it is handed the new
  // tab's conversation — so a confirmation left open belongs to the last
  // one: drop it rather than let it convert that conversation's row from here.
  const [confirmParentId, setConfirmParentId] = useState(parentConversationId)
  if (confirmParentId !== parentConversationId) {
    setConfirmParentId(parentConversationId)
    setConfirmOpen(false)
    setConfirming(null)
  }
  const resident = kind === "ask"
  if (
    parentConversationId == null ||
    (!resident && (asks == null || asks.length === 0))
  ) {
    return null
  }
  const rows = asks ?? []
  const handleOpen = (ask: DbConversationSummary) => {
    const workingDir =
      useAppWorkspaceStore
        .getState()
        .allFolders.find((folder) => folder.id === ask.folder_id)?.path ?? null
    if (kind === "ask" && openAskTab) {
      const title = formatConversationTitle(ask.title) || tSection("untitled")
      openAskTab({
        kind,
        conversationId: ask.id,
        parentConversationId,
        agentType: ask.agent_type,
        folderId: ask.folder_id,
        workingDir,
        title,
      })
      return
    }
    const opened = openExisting({
      kind,
      parentConversationId,
      conversationId: ask.id,
      agentType: ask.agent_type,
      folderId: ask.folder_id,
      // The folder list resolves the cwd by id; this is only its fallback.
      workingDir,
    })
    if (opened) revealDrawer()
    else toast.warning(t("pendingFirstMessage"))
  }
  return (
    <InsightsSection
      icon={section.icon}
      title={tSection("title")}
      summary={t("total", { count: rows.length })}
      open={open}
      onOpenChange={setOpen}
    >
      {resident && askTarget && (
        // Folded, it is only hidden: a question half typed survives folding.
        <div hidden={!open}>
          <AskThisConversation
            // A draft belongs to the conversation it was typed against.
            key={parentConversationId}
            parentConversationId={parentConversationId}
            target={askTarget}
          />
        </div>
      )}
      {open && rows.length > 0 && (
        <ul className="space-y-px">
          {rows.map((ask) => {
            const title =
              formatConversationTitle(ask.title) || tSection("untitled")
            const status = ask.status as ConversationStatus
            return (
              <li
                key={ask.id}
                className="group/ask flex h-7 min-w-0 items-center gap-1"
              >
                {/* The agent's icon — the assistant's avatar, for a row run as
                    one — takes the header icon's column, its status a dot on
                    its corner as the summary draws it, so the title lines
                    up with the section's. */}
                <button
                  type="button"
                  title={title}
                  onClick={() => handleOpen(ask)}
                  className="group/askrow flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <span
                    aria-hidden="true"
                    className="flex w-5 shrink-0 justify-center"
                  >
                    <span className="relative flex">
                      <LinkedRowIcon conversation={ask} />
                      <ConversationStatusDot
                        status={status}
                        size="sm"
                        className={cn(
                          "absolute -end-0.5 -bottom-0.5 ring-2 ring-background",
                          status === "in_progress" &&
                            "motion-safe:animate-pulse"
                        )}
                      />
                    </span>
                  </span>
                  {/* No fill on hover: only the title turns the accent
                      colour, as a navigator row's does. The one open in the
                      drawer stays in it. */}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-[0.8125rem] transition-colors group-hover/askrow:text-primary",
                      openId === ask.id
                        ? "font-medium text-primary"
                        : "text-foreground/85"
                    )}
                  >
                    {title}
                  </span>
                </button>
                {openAskTab && kind !== "ask" && (
                  <button
                    type="button"
                    aria-label={t("openBesideFiles")}
                    title={t("openBesideFiles")}
                    onClick={() => {
                      const workingDir =
                        useAppWorkspaceStore
                          .getState()
                          .allFolders.find(
                            (folder) => folder.id === ask.folder_id
                          )?.path ?? null
                      openAskTab({
                        kind,
                        conversationId: ask.id,
                        parentConversationId,
                        agentType: ask.agent_type,
                        folderId: ask.folder_id,
                        workingDir,
                        title,
                      })
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity outline-none group-hover/ask:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 [@media(hover:none)]:opacity-100"
                  >
                    <PanelRight className="size-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t("convertToRegular")}
                  title={t("convertToRegular")}
                  onClick={() => {
                    setConfirming({ id: ask.id, title })
                    setConfirmOpen(true)
                  }}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity outline-none group-hover/ask:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 [@media(hover:none)]:opacity-100"
                >
                  <Unlink className="size-3.5" />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <AlertDialog
        open={confirmOpen && confirming != null}
        onOpenChange={setConfirmOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("convertConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("convertConfirmDescription", {
                title: confirming?.title ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirming) detach(confirming.id)
              }}
            >
              {t("convertConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </InsightsSection>
  )
}

/**
 * Bring the ask drawer into view after opening something in it. The drawer is
 * mounted by the conversation column, which a maximized file hides — drawer
 * included — while this panel stays on screen: without this, what was just
 * opened (or sent) would run unseen until the column came back.
 */
function useRevealAskDrawer(): () => void {
  const workspace = useOptionalWorkspaceActions()
  const activate = workspace?.activateConversationPane
  return useCallback(() => activate?.(), [activate])
}

/**
 * Ask about the conversation as a whole: the same composer the selection
 * bubble opens ("ask about this selection"), minus the quote — it holds only
 * the mention of this conversation, the question typed after it. Sending opens
 * the ask in the side drawer, linked to this conversation, as a selection's
 * ask does. Folded to a row until clicked: the composer probes its agent's
 * options as it opens.
 */
function AskThisConversation({
  parentConversationId,
  target,
}: {
  parentConversationId: number
  target: SessionDetailsAskTarget
}) {
  const t = useTranslations("Folder.askConversations")
  const openNew = useAskConversationDrawerStore((s) => s.openNew)
  const openNewAskTab = useOptionalWorkspaceActions()?.openNewAskTab ?? null
  const revealDrawer = useRevealAskDrawer()
  const [composing, setComposing] = useState(false)
  if (!composing) {
    return (
      <button
        type="button"
        onClick={() => setComposing(true)}
        className="group/askthis flex h-7 w-full min-w-0 items-center gap-2 rounded-md text-start outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <span
          aria-hidden="true"
          className="flex w-5 shrink-0 justify-center text-muted-foreground transition-colors group-hover/askthis:text-primary"
        >
          <MessageCirclePlus className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[0.8125rem] text-muted-foreground transition-colors group-hover/askthis:text-primary">
          {t("askThis")}
        </span>
      </button>
    )
  }
  return (
    <div className="pt-1.5 pb-1">
      <SelectionAskComposer
        selection=""
        mention={{
          conversationId: parentConversationId,
          label:
            formatConversationTitle(target.title).trim() ||
            `#${parentConversationId}`,
        }}
        defaultAgentType={target.agentType}
        defaultPath={target.workingDir}
        placeholder={t("askThisPlaceholder")}
        onClose={() => setComposing(false)}
        onSubmit={(draft, pick) => {
          if (openNewAskTab) {
            openNewAskTab({
              parentConversationId,
              agentType: pick.agentType,
              folderId: target.folderId,
              workingDir: target.workingDir,
              initialSend: { draft, modeId: pick.modeId },
              configValues: pick.configValues,
            })
            setComposing(false)
            return true
          }
          const opened = openNew({
            parentConversationId,
            agentType: pick.agentType,
            folderId: target.folderId,
            workingDir: target.workingDir,
            initialSend: { draft, modeId: pick.modeId },
            configValues: pick.configValues,
          })
          // The drawer still holds another ask's unsent first message: keep
          // this one in the composer rather than dropping either.
          if (opened) {
            setComposing(false)
            revealDrawer()
          } else toast.warning(t("pendingFirstMessage"))
          return opened
        }}
      />
    </div>
  )
}

/** A linked conversation's icon: the assistant it ran as, else its agent. */
function LinkedRowIcon({
  conversation,
}: {
  conversation: DbConversationSummary
}) {
  const ranAs =
    conversation.assistant_id != null || conversation.bot_uid != null
  return ranAs ? (
    <LinkedRowAssistantAvatar conversation={conversation} />
  ) : (
    <AgentIcon agentType={conversation.agent_type} className="size-4" />
  )
}

function LinkedRowAssistantAvatar({
  conversation,
}: {
  conversation: DbConversationSummary
}) {
  const assistant = useIdentityAssistant({
    assistantId: conversation.assistant_id ?? null,
    botUid: conversation.bot_uid ?? null,
  })
  return (
    <BotAvatar
      avatar={assistant?.avatar ?? null}
      name={assistant?.name ?? conversation.assistant_name ?? ""}
      size={16}
    />
  )
}

function MessageNavSection({
  conversationId,
  active,
}: {
  conversationId: number | null
  active: boolean
}) {
  const t = useTranslations("Folder.chat.messageNav")
  const nav = useTranscriptInsightsPart(conversationId, (i) => i.nav)
  const actions = useTranscriptInsightsPart(conversationId, (i) => i.actions)
  const [open, setOpen] = useSessionDetailsSectionOpen("messageNav")
  const [order, setOrder] = useSessionDetailsMessageNavOrder()
  const count = nav?.count ?? 0
  // Ask the transcript for the rows only while they are on screen: building
  // them parses every turn's diffs.
  const showRows = active && open && count > 0
  useEffect(() => {
    if (!showRows || conversationId == null) return
    return demandTranscriptNav(conversationId)
  }, [showRows, conversationId])
  if (nav == null || actions == null || count === 0) return null
  const sortLabel =
    order === "desc" ? t("sortNewestFirst") : t("sortOldestFirst")
  const sortToggle = open ? (
    <button
      type="button"
      data-testid="message-nav-order-toggle"
      onClick={() => setOrder(order === "desc" ? "asc" : "desc")}
      aria-label={sortLabel}
      title={sortLabel}
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      {order === "desc" ? (
        <ArrowDownWideNarrow aria-hidden="true" className="size-3.5" />
      ) : (
        <ArrowUpNarrowWide aria-hidden="true" className="size-3.5" />
      )}
    </button>
  ) : null
  return (
    <InsightsSection
      icon={<MessagesSquare />}
      title={t("title")}
      summary={t("total", { count })}
      open={open}
      onOpenChange={setOpen}
      headerAction={sortToggle}
      sticky
    >
      {open && (
        <MessageNavList
          // What is open is one conversation's: turn ids repeat across
          // conversations.
          key={conversationId}
          entries={nav.entries}
          order={order}
          onSelect={actions.selectNavEntry}
          revealingTurnId={nav.revealingTurnId}
          currentTurnId={nav.currentTurnId}
          running={nav.running}
          earlier={nav.earlier}
          onRetryEarlier={actions.retryEarlierNav}
        />
      )}
    </InsightsSection>
  )
}
