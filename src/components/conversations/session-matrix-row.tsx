"use client"

import {
  useCallback,
  useId,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react"
import { ChevronRight, GitFork } from "lucide-react"
import { useTranslations } from "next-intl"
import { useOptionalConnectionStore } from "@/contexts/acp-connections-context"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import { useIdentityAssistant } from "@/components/message/delegation-identity"
import { getAgentLabel } from "@/lib/custom-agents"
import type { DbConversationSummary } from "@/lib/types"
import type { BlockingPromptKind } from "@/lib/blocking-prompts"
import { formatConversationTitle } from "@/lib/conversation-title"
import { connectionPhase, sessionPhase } from "./session-matrix-phase"
import type { MatrixPhase } from "./session-matrix-frames"
import { SessionMatrixIcon, type MatrixMotion } from "./session-matrix-icon"
import styles from "./session-matrix.module.css"

interface Props {
  conversation: DbConversationSummary
  isSelected: boolean
  isOpenInTab?: boolean
  awaiting?: BlockingPromptKind | null
  unchecked: boolean
  expanded: boolean
  onToggleExpand?: (id: number) => void
  onClick: () => void
  onDoubleClick: () => void
  projectLabel?: string | null
  time: ReactNode
  tags: ReactNode
  source: ReactNode
  actions: ReactNode
  depth: number
  previousDepth: number
  nextDepth: number
  connectionKey?: string
  motion: MatrixMotion
  runningChildren: number
  waitingChildren: number
  unreadChildren: number
}

const phaseKeys = {
  think: "phaseThinking",
  tool: "phaseTool",
  team: "phaseDelegating",
  write: "phaseWriting",
  running: "statusRunningBadge",
  unread: "statusUnread",
  failed: "statusUncheckedShort",
  cancel: "statusCancelledBadge",
} as const

/** Icons and text share one scalar snapshot. A token appended within the
 * same phase must not cause the card or the virtualizer to rerender. */
export function SessionMatrixRow(props: Props) {
  const { conversation, runningChildren } = props
  const status = sessionPhase(
    conversation.status,
    !!props.awaiting,
    props.unchecked
  )
  const connectionKey = status === "running" ? props.connectionKey : undefined
  const store = useOptionalConnectionStore()
  const delegation = useOptionalDelegation()
  const childKey =
    status === "running" && conversation.parent_id != null
      ? delegation?.findByChildConversationId(conversation.id)
          ?.childConnectionId
      : undefined
  const subscribe = useCallback(
    (notify: () => void) => {
      const tab = connectionKey
        ? store?.subscribeKey(connectionKey, notify)
        : undefined
      const child =
        childKey && childKey !== connectionKey
          ? store?.subscribeKey(childKey, notify)
          : undefined
      return () => {
        tab?.()
        child?.()
      }
    },
    [store, connectionKey, childKey]
  )
  const snapshot = useCallback(
    () =>
      (childKey ? connectionPhase(store?.getConnection(childKey)) : null) ??
      (connectionKey
        ? connectionPhase(store?.getConnection(connectionKey))
        : null) ??
      (runningChildren > 0 ? "team" : "running"),
    [childKey, connectionKey, store, runningChildren]
  )
  const live = useSyncExternalStore(subscribe, snapshot, snapshot)
  // Keep the same button mounted across phase changes so keyboard focus survives.
  return <Row {...props} phase={status === "running" ? live : status} />
}

function AssistantName({
  conversation,
  agent,
}: {
  conversation: DbConversationSummary
  agent: string
}) {
  const assistant = useIdentityAssistant({
    assistantId: conversation.assistant_id ?? null,
    botUid: conversation.bot_uid ?? null,
  })
  const name = assistant?.name || conversation.assistant_name
  return name ? (
    <span className={styles.who} title={name + " · " + agent}>
      {name}
    </span>
  ) : (
    <span className={styles.who}>{agent}</span>
  )
}

function AgentName({ conversation }: { conversation: DbConversationSummary }) {
  const label = getAgentLabel(conversation.agent_type)
  if (
    conversation.assistant_id != null ||
    conversation.bot_uid != null ||
    conversation.assistant_name
  ) {
    return <AssistantName conversation={conversation} agent={label} />
  }
  const short =
    conversation.agent_type === "claude_code"
      ? "Claude"
      : conversation.agent_type === "antigravity"
        ? "Antigravity"
        : conversation.agent_type === "gemini"
          ? "Gemini"
          : label
  return (
    <span className={styles.who} title={label}>
      {conversation.agent_type === "antigravity" ? (
        short
      ) : short === label ? (
        label
      ) : (
        <>
          <span className={styles.fullName}>{label}</span>
          <span className={styles.shortName}>{short}</span>
        </>
      )}
    </span>
  )
}

// Keep the same axis on both sides of a virtual row boundary. A level ends
// whenever the next row returns to its parent, including the end of a group.
export function MatrixRails({
  depth,
  previousDepth,
  nextDepth,
}: Pick<Props, "depth" | "previousDepth" | "nextDepth">) {
  return Array.from({ length: Math.min(depth, MAX_GUIDES) }, (_, level) => (
    <span
      key={level}
      data-subsession-rail=""
      aria-hidden="true"
      className={styles.rail}
      data-start={previousDepth <= level || undefined}
      data-end={nextDepth <= level || undefined}
      style={{ "--level": level } as CSSProperties}
    />
  ))
}

// Cap indentation on pathological trees to protect the title in a narrow pane.
const MAX_GUIDES = 4

function Row({
  conversation: c,
  isSelected,
  isOpenInTab,
  awaiting,
  unchecked,
  expanded,
  onToggleExpand,
  onClick,
  onDoubleClick,
  projectLabel,
  time,
  tags,
  source,
  actions,
  depth,
  previousDepth,
  nextDepth,
  motion,
  phase,
  runningChildren,
  waitingChildren,
  unreadChildren,
}: Props & { phase: MatrixPhase }) {
  const t = useTranslations("Folder.sidebar")
  const card = useTranslations("Folder.conversationCard")
  const status = useTranslations("Folder.statusLabels")
  const child = c.parent_id != null
  const hasChildren = c.child_count > 0 && !!onToggleExpand
  const waiting = phase === "wait"
  const label =
    phase === "wait"
      ? t(`statusAwaiting.${awaiting ?? "permission"}`)
      : phase === "review"
        ? status("pending_review")
        : phase === "done"
          ? status("completed")
          : t(phaseKeys[phase])
  const title = formatConversationTitle(c.title) || card("untitledConversation")
  const hint =
    phase === "failed"
      ? t("statusUncheckedFailedBadge")
      : phase === "unread"
        ? t("statusUncheckedBadge")
        : label
  const notice = expanded
    ? null
    : waitingChildren > 0
      ? ["wait", t("awaitingCountBadge", { count: waitingChildren })]
      : runningChildren > 0
        ? ["running", t("runningCountBadge", { count: runningChildren })]
        : unreadChildren > 0
          ? ["unread", t("uncheckedCountBadge", { count: unreadChildren })]
          : null
  const descriptionId = useId()
  const toggleLabel = card(
    expanded ? "collapseSubsessions" : "expandSubsessions"
  )
  const countLabel = t("conversationCountUnit", { count: c.child_count })
  const foldTitle = [toggleLabel, countLabel, notice?.[1]]
    .filter(Boolean)
    .join(" · ")
  const marked =
    unchecked && (phase === "unread" || phase === "failed")
      ? phase === "failed"
        ? "failed"
        : "ready"
      : undefined

  return (
    <div
      className={styles.box}
      data-child={child || undefined}
      data-phase={phase}
      data-unchecked={marked}
      style={{ "--depth": Math.min(depth, MAX_GUIDES) } as CSSProperties}
    >
      <MatrixRails
        depth={depth}
        previousDepth={previousDepth}
        nextDepth={nextDepth}
      />
      <div
        className={styles.row + " group"}
        data-selected={isSelected || undefined}
        data-open={isOpenInTab || undefined}
        data-children={hasChildren || undefined}
      >
        <button
          type="button"
          className={styles.select}
          data-conversation-id={c.id}
          aria-current={isSelected || undefined}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
        >
          <span
            className={styles.slot}
            data-attention={awaiting ?? undefined}
            data-unchecked-badge={marked}
            title={hint}
          >
            <SessionMatrixIcon
              phase={phase}
              selected={isSelected}
              motion={motion}
            />
          </span>
          <span className={styles.titleLine}>
            <span className={styles.title}>{title}</span>
            {tags}
            {source}
          </span>
          <span className={styles.meta}>
            <AgentName conversation={c} />
            <span className={styles.phase} title={hint} aria-label={hint}>
              {label}
            </span>
            {!child && projectLabel ? (
              <span
                data-project-chip=""
                className={styles.project}
                title={projectLabel}
              >
                {projectLabel}
              </span>
            ) : null}
            {(!child || (!hasChildren && !waiting)) && (
              <span className={styles.time}>{time}</span>
            )}
          </span>
        </button>
        {hasChildren && onToggleExpand && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={toggleLabel}
            aria-describedby={descriptionId}
            title={foldTitle}
            className={styles.expand}
            onClick={(e) => {
              e.stopPropagation()
              onToggleExpand(c.id)
            }}
          >
            <span id={descriptionId} className="sr-only">
              {[countLabel, notice?.[1]].filter(Boolean).join(" · ")}
            </span>
            {notice && (
              <span
                aria-hidden="true"
                className={styles.notice}
                data-notice={notice[0]}
              />
            )}
            <GitFork className={styles.fork} aria-hidden="true" />
            {c.child_count}
            <ChevronRight aria-hidden="true" className={styles.arrow} />
          </button>
        )}
        {!child && <div className={styles.quick}>{actions}</div>}
      </div>
    </div>
  )
}
