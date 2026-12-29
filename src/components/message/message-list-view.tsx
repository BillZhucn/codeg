"use client"

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react"
import {
  isLiveTurnId,
  useConversationRuntimeActions,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import { useTabHibernationHold } from "@/contexts/tab-hibernation-hold-context"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useMessageTextareaKeys } from "@/hooks/use-message-textarea-keys"
import { useVisibleRuntimeSession } from "@/hooks/use-visible-runtime-session"
import { useWebLinkDown } from "@/hooks/use-web-link"
import { useDocumentVisible } from "@/lib/document-visibility"
import { isWindowedDetail } from "@/lib/turn-window"
import {
  extractForgeWatchWakeDisplayText,
  parseForgeWatchWakeEnvelope,
} from "@/lib/forge-watch-wake-envelope"
import {
  extractPortableHandoffDisplayText,
  parsePortableHandoffEnvelope,
  replacePortableHandoffContinuation,
} from "@/lib/portable-handoff-envelope"
import { parseSessionMessageEnvelope } from "@/lib/session-message-envelope"
import { CompletedTurnContent } from "./completed-turn-content"
import { ContextCompactionCard } from "./context-compaction-card"
import { CollapsibleUserMessage } from "./collapsible-user-message"
import { CollapsibleSystemMessage } from "./collapsible-system-message"
import { ContentPartsRenderer } from "./content-parts-renderer"
import {
  contextCompactionPayload,
  contextCompactionSummary,
  isContextCompactionMeta,
} from "@/lib/context-compaction"
import {
  createMessageTurnAdapter,
  mergeRunParts,
  type AdaptedContentPart,
  type AdaptedMessage,
  type AdaptedToolCallPart,
  type MergedRunParts,
  type MessageTurnAdapter,
  type ToolCallState,
  type UserImageDisplay,
  type UserResourceDisplay,
} from "@/lib/adapters/ai-elements-adapter"
import { TurnStats } from "./turn-stats"
import { LiveTurnStats } from "./live-turn-stats"
import { LiveRunsChip, type LiveRunsList } from "./live-runs-chip"
import { SlideSlot } from "./slide-slot"
import { ModelLabelProvider } from "./model-label-context"
import { TurnAgentProvider } from "./turn-agent-context"
import { KnownInvocationsProvider } from "./known-invocations-context"
import { RunningBackgroundAgentsProvider } from "./running-background-agents-context"
import { DelegationStatusIndexProvider } from "./delegation-status-index-context"
import { useTranscriptKnownInvocations } from "./use-transcript-known-invocations"
import { ReplyArtifacts } from "./reply-artifacts"
import {
  CheckMarks,
  MessageChecksProvider,
  useMessageChecks,
  type CheckAsk,
} from "./message-checks"
import { UserResourceLinks } from "./user-resource-links"
import { UserImageAttachments } from "./user-image-attachments"
import {
  AgentPlanOverlay,
  getLatestPlanEntries,
} from "@/components/chat/agent-plan-overlay"
import { SubAgentOverlay } from "@/components/chat/sub-agent-overlay"
import { SessionViewerHost } from "@/components/message/session-viewer-host"
import {
  ExtensionSurfaceVisibleProvider,
  ExtensionTimelineItems,
} from "@/components/extensions/mounts/timeline-items"
import { useExtensionUiEnabled } from "@/components/extensions/use-extension-ui"
import {
  collectDelegationStatusTasks,
  createDelegationStatusIndexer,
  type DelegationStatusTaskRef,
} from "@/lib/delegation-status-index"
import {
  MessageThread,
  MessageThreadScrollButton,
} from "@/components/ai-elements/message-thread"
import {
  Message,
  MessageContent,
  MessageAction,
} from "@/components/ai-elements/message"
import {
  AlertCircle,
  CheckIcon,
  CopyIcon,
  Loader2,
  PencilIcon,
  Plus,
  RefreshCw,
  ListTodo,
} from "lucide-react"
import { useCreateTaskFromMessage } from "./use-create-task-from-message"
import { BranchSwitcher } from "./branch-switcher"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useTranslations } from "next-intl"
import {
  buildPlanKey,
  extractLatestPlanEntriesFromMessages,
} from "@/lib/agent-plan"
import type {
  AgentType,
  AsyncTaskRecord,
  AvailableCommandInfo,
  BackgroundOutstandingTask,
  BranchSwitcherInfo,
  ConnectionStatus,
  MessageTurn,
  PlanEntryInfo,
} from "@/lib/types"
import {
  collectLiveRuns,
  runningSubAgentCalls,
  subAgentCallsById,
} from "@/lib/live-runs"
import {
  useOptionalDelegation,
  type DelegationBinding,
} from "@/contexts/delegation-context"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  VirtualizedMessageThread,
  type ViewportTop,
} from "@/components/message/virtualized-message-thread"
import { SelectionActionBubble } from "@/components/message/selection-action-bubble"
import {
  TranscriptQuoteAnnotations,
  type TranscriptQuoteAnnotationItem,
} from "@/components/message/selection-comment-popover"
import {
  resolveQuoteSelectionAnchor,
  type QuoteSelectionAnchor,
} from "@/lib/selection-quote-anchor"
import type { MessageNavEntry } from "@/components/message/conversation-message-nav"
import type { MessageScrollContextValue } from "@/components/message/message-scroll-context"
import {
  buildMessageNavEntries,
  indexOutlineSubAgents,
  type LoadedMessageSubAgents,
} from "@/components/message/message-nav-entries"
import {
  EMPTY_SUB_AGENT_ITEMS,
  extractOutlineSwarmEntries,
  extractPartsSubAgents,
  extractTranscriptSwarmEntries,
  mergeConversationSubAgents,
  mergeTranscriptSwarmSummaries,
  subAgentItemKey,
  type SessionSubAgentItem,
} from "@/lib/session-subagents"
import { useMessageNavJump } from "@/components/message/use-message-nav-jump"
import { useSearchJump } from "@/components/message/use-search-jump"
import { useConversationOutline } from "@/hooks/use-conversation-outline"
import {
  publishTranscriptInsights,
  retractTranscriptInsights,
  useTranscriptNavDemanded,
  type TranscriptInsights,
  type TranscriptInsightsActions,
  type TranscriptRunningRound,
} from "@/stores/transcript-insights-store"
import { useModelLabels } from "@/hooks/use-model-labels"
import { useChatAnimationsEnabled } from "@/hooks/use-appearance"
import { usePageHandoffName } from "@/lib/browser/use-page-handoff-name"
import { unescapeComposerText } from "@/lib/composer-copy-text"
import { extractKatexSelectionText } from "@/lib/selection-text"
import {
  previewWorktreeCheckpointRestore,
  type PreviewWorktreeCheckpointRestoreInput,
  type WorktreeCheckpointRestorePreview,
  type WorktreeRestoreOptions,
} from "@/lib/worktree-checkpoints-api"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"

interface MessageListViewProps {
  conversationId: number
  /** This transcript's working directory, including new-chat drafts. */
  imageRoot?: string | null
  agentType: AgentType
  /**
   * The slash commands this transcript's agent advertises right now (the same
   * list behind the composer's `/` menu). A bare `/word` in a sent user message
   * is shown as a command badge only when it names one of these (or, for Codex,
   * one of its `$` skills).
   *
   * `null`/`undefined` while the agent has not advertised (no connection, or
   * one still coming up): the transcript then badges what this agent last
   * advertised in this folder, and no command if it never has. `[]` is an
   * answer, not that gap: the agent offers no commands, so only Codex's disk
   * skills can badge.
   *
   * Required, though it may be null: a surface that left it out would badge
   * from whatever this agent last advertised in the folder, on any
   * connection, instead of from its own connection's list, so every surface
   * mounting a transcript must decide.
   */
  availableCommands: readonly AvailableCommandInfo[] | null | undefined
  connStatus?: ConnectionStatus | null
  isActive?: boolean
  /** Whether the mounted transcript is shown, including unfocused tiles. */
  isVisible?: boolean
  sendSignal?: number
  detailLoading?: boolean
  detailError?: string | null
  /**
   * Set when the agent rejected `session/load` non-recoverably (e.g. the
   * historical session_id was deleted, or the conversation's folder is gone).
   * Replaces the message area only when nothing is renderable; when the local
   * DB has the message history, the transcript stays visible and the owning
   * panel surfaces this error as a banner in the composer area instead (with
   * Reload / New session actions), since the agent can't continue the thread.
   */
  acpLoadError?: string | null
  hideEmptyState?: boolean
  onReload?: () => void
  onNewSession?: () => void
  /**
   * Where this transcript's message navigator, plan and sub-agents show. The
   * conversation page sets it: they move to the Session Details side panel
   * (published to `transcript-insights-store` for the panel to read) and the
   * transcript draws none of them over its messages. Every other surface — a
   * canvas card, the read-only sub-agent and task drawers — leaves it unset and
   * keeps the plan and sub-agent chips in the transcript's top inline-start
   * corner, with no navigator.
   */
  insightsInSidebar?: boolean
  /**
   * Optional phase label for a user turn (work-task transcripts label each
   * engine-dispatched round: work / retry / return / merge). Called at render
   * time per user-role turn; MUST be pure — the thread is virtualized, so
   * items render in arbitrary order and multiplicity. `null` = no divider.
   */
  userTurnHeader?: ((group: ResolvedMessageGroup) => string | null) | null
  /**
   * Optional content under a user turn (extension traces: "rewritten by … ·
   * View original", text an extension appended). Called at render time per
   * user-role turn; MUST be pure — the thread is virtualized. `null` = nothing.
   */
  userTurnFooter?: ((group: ResolvedMessageGroup) => ReactNode) | null
  /**
   * Quote a text selection made in this transcript into the conversation
   * composer. Enables the "quote" entry on the selection bubble; omitted on
   * read-only surfaces (sub-agent dialog, task transcripts), which then offer
   * copy alone. MUST be referentially stable.
   */
  onQuoteSelection?: (text: string, anchor?: QuoteSelectionAnchor) => void
  /** Draft quote/comment annotations pinned to selections in this transcript. */
  quoteAnnotations?: readonly TranscriptQuoteAnnotationItem[]
  /** Quote annotation whose inline comment popover is open. */
  activeQuoteId?: string | null
  /** Quote annotation currently hovered from a pin or composer chip. */
  hoveredQuoteId?: string | null
  onActiveQuoteChange?: (id: string | null) => void
  onHoverQuoteChange?: (id: string | null) => void
  onSaveQuoteComment?: (
    id: string,
    comment: string,
    opts?: { focusComposer?: boolean }
  ) => void
  onRemoveQuote?: (id: string) => void
  onActiveQuoteAnchorVisibleChange?: (visible: boolean) => void
  /**
   * Ask a question about a text selection made in this transcript: the
   * selection bubble's "ask" entry opens what this returns — the host's ask
   * composer, holding the selection — in place of its buttons (see
   * `SelectionActionBubble.renderAskComposer`). Enables the entry on the same
   * terms as `onQuoteSelection`. MUST be referentially stable.
   */
  renderAskComposer?: (selection: string, close: () => void) => ReactNode
  /**
   * This surface sits beside the ask conversation drawer (the conversation
   * page mounts it): a check's "how it was checked" opens the check's
   * conversation there. Elsewhere it opens in a tab of its own.
   */
  checksOpenInDrawer?: boolean
  /**
   * Keep a text selection from this transcript as a note next to it. Only the
   * canvas has a board to put one on, so every other surface omits it and the
   * action isn't offered. MUST be referentially stable.
   */
  onSaveNoteSelection?: (text: string) => void
  /**
   * Fork the session at a rendered assistant turn ("fork from here"). Undefined
   * hides the affordance everywhere in this view — pass it only where a fork
   * can actually run (live connection, agent supports `session/fork`). Embeds
   * that are not the owning conversation surface leave it unset.
   *
   * "No turn in flight" is deliberately NOT part of this gate: that condition
   * is transient and comes back, so the view renders it as a disabled button
   * (see `forkBusy`) rather than making every reply's footer flicker.
   */
  onForkFromTurn?: (turnId: string) => void
  /**
   * Edit one of the user's sent messages and send it again in its place
   * ("edit and resend": the session either branches at the edit point when
   * `editMode === "branch"` or rewinds when `editMode === "rewind"`). Resolves
   * whether it went through, so the inline editor knows to close. Undefined
   * hides the affordance — pass it only where the connection supports one of
   * those edit modes.
   *
   * Like fork, a turn in flight greys the button out rather than hiding it.
   */
  onEditUserTurn?: (
    turnId: string,
    text: string,
    options?: WorktreeRestoreOptions
  ) => Promise<boolean>
  /** How message edits are executed (`"branch"` vs `"rewind"`). */
  editMode?: "branch" | "rewind" | null
  /** Branch version switchers (`< 1 / 2 >`) along the active branch path. */
  branchSwitchers?: readonly BranchSwitcherInfo[]
  /** Switch the conversation to another version branch id. */
  onSwitchBranch?: (branchId: string) => void | Promise<void>
  /** True while switching is temporarily unavailable (turn in flight / editing). */
  branchSwitchDisabled?: boolean
  /** Branch id currently switching, used to show a spinner on the arrow. */
  switchingBranchId?: string | null
  /**
   * The connection's work that can outlive a turn, for the "N running" chip
   * on the live activity row above the composer (see `LiveRunsChip`). Every
   * surface with a connection passes it — the conversation page, a canvas
   * card, the read-only sub-agent and task drawers (those without the stop).
   * Omitted, the row shows the running turn's figures only. MUST be
   * referentially stable while its contents are unchanged.
   */
  liveRuns?: LiveRunsSource | null
  /** Stable key (e.g. `tabId`) for scroll persistence across hide/hibernation. */
  scrollRestoreKey?: string | number
}

/** What `MessageListView` lists under its "N running" chip. */
export interface LiveRunsSource {
  /** The backend connection id: whose delegations these are. */
  connectionId: string | null
  asyncTasks: readonly AsyncTaskRecord[]
  backgroundTasks: readonly BackgroundOutstandingTask[]
  delegatedChildren: readonly string[]
  /** Stops one async task. Omitted on read-only surfaces — a viewer has no
   *  connection to send the stop on, so no row offers one. */
  onStopAsyncTask?: (taskId: string) => Promise<boolean>
  /** The agent's display name, for the row of a turn it started on its own. */
  agentName?: string
}

export interface ResolvedMessageGroup {
  id: string
  role: "user" | "assistant" | "system"
  parts: AdaptedContentPart[]
  resources: UserResourceDisplay[]
  images: UserImageDisplay[]
  usage?: import("@/lib/types").TurnUsage | null
  duration_ms?: number | null
  model?: string | null
  models?: string[]
  /**
   * Wall-clock completion time supplied by the Rust parser. For merged
   * sub-turns this is the latest non-null completion across the run — the
   * post-turn metadata patch may sit on any sub-turn, not just the last.
   */
  completed_at?: string | null
}

export type ThreadRenderItem =
  | {
      key: string
      kind: "turn"
      group: ResolvedMessageGroup
      phase: "persisted" | "optimistic" | "streaming"
      isResponseComplete: boolean
      showStats: boolean
      isRoleTransition: boolean
      previousUserIndex: number | null
      /** The owner's message this reply answers (the closest user turn
       *  before it): what a check of the reply is handed (10.3). */
      previousUserGroup: ResolvedMessageGroup | null
      /** The newest assistant reply in the thread. Together with the view's
       *  `armed` flag this is what makes a run "the current round" — see the
       *  fold state below. */
      isLastAssistantRun: boolean
      /** Nothing follows this item in the thread — not a user message, not a
       *  compaction divider. Distinct from `isLastAssistantRun`, which is still
       *  true for a reply the user interrupted at its very end (that promotes
       *  as assistant then user message, so the newest REPLY is not the tail).
       *  Read by the fork gate, where the two differ by a wrong fork point. */
      isThreadTail: boolean
      /** Raw assistant sub-turn(s) that compose this reply — fed to the
       *  per-reply artifacts card so it can list files changed this reply. */
      sourceTurns: MessageTurn[]
    }
  | {
      key: string
      kind: "typing"
    }
  | {
      // A context-compaction event hoisted OUT of an assistant turn into its own
      // standalone timeline element. In history the compaction lands as its own
      // (assistant-role) turn between the reply that preceded `/compact` and the
      // next message; rendering it as a "turn" would let
      // `mergeConsecutiveAssistantTurns` fold it into the preceding reply (so the
      // divider showed up wedged before that reply's file cards + footer). As a
      // dedicated kind it breaks the assistant-merge run and renders as a
      // chrome-less centered divider in the correct between-turns position.
      // Only one a reply does not go on after: a compaction the agent ran
      // mid-turn stays a turn and is merged into that reply as one of its steps
      // (`hoistedCompaction`), as it is drawn live.
      key: string
      kind: "compaction"
      meta: Record<string, unknown> | null
      /** The retained summary, when the backend claimed one for this call
       *  (see `contextCompactionSummary`). */
      summary?: string | null
      /** The call's lifecycle, so a `/compact` still running reads as
       *  compacting and its summary streams. */
      state?: ToolCallState
      /** The compaction call's id — the event's own name wherever the live
       *  and history channels agree on one (see `dedupeCompactionItems`). */
      callId?: string
    }
  | {
      // The extensions' items of the conversation (plan §8.5
      // `timelineItems`), one block after everything else. Appended last,
      // after the thread's own flags are computed, and only while extensions
      // are on: it is never a turn, never the tail, never a navigation
      // target.
      key: string
      kind: "extension-timeline"
      conversationId: number
    }

/**
 * Fold state for a thread's assistant replies, owned by the view rather than by
 * the turns themselves.
 *
 * - `armed` — the agent has started replying since the last send, so the newest
 *   assistant run is "the current round" and shows expanded. Within an epoch it
 *   only ever latches TRUE: a round must not fold itself up the moment it
 *   finishes.
 * - `roundOpen` — that round's toggle, so folding it by hand sticks through the
 *   re-adaptations a reply goes through on its way into history.
 * - `epoch` — bumped on every send. `CompletedTurnContent` stamps its manual
 *   fold overrides with it, so one bump folds every reply above the new message
 *   without having to walk the thread.
 *
 * Positional (the newest run) on purpose: a reply's identity changes twice on
 * the way into history — the stream settling into a promoted local turn, then
 * the authoritative detail refetch renaming it — so an id-keyed flag would drop
 * the expansion mid-read, which is the "it folds itself up as soon as it
 * finishes" behaviour this replaces.
 */
export interface ReplyFoldState {
  signal: number
  epoch: number
  armed: boolean
  /**
   * Last observed running flag. A new round has to be detected as an EDGE, not
   * a level: `armed` latches for the life of a round, so on its own it cannot
   * see round two begin.
   */
  running: boolean
  /**
   * Id of the reply this round was armed on, so a rising `running` edge can be
   * told apart from the SAME reply resuming. Only ever compared on that edge.
   */
  runId: string | null
  roundOpen: boolean
}

/** One render's observation of the thread, fed to `advanceReplyFold`. */
export interface ReplyFoldInput {
  sendSignal: number
  /** The newest assistant reply is still being written. */
  running: boolean
  /**
   * Identity of the reply being written: the live message's id, or null when
   * nothing is streaming locally (a passive viewer reading a round the backend
   * flags in-flight, where every rising edge really is a new round).
   *
   * Deliberately NOT the render item's id. A render item is a presentation
   * block: `mergeConsecutiveAssistantTurns` folds consecutive assistant runs
   * into one and pins its id to the FIRST member, so a settled reply and a
   * brand-new streaming one that merge behind it (background / loop turns,
   * which arrive with no user turn between) would share an id and the new one
   * would be mistaken for the old one resuming — arriving folded, with its live
   * content hidden. The live message is the logical run, one per reply.
   */
  runId: string | null
}

/**
 * Advance the fold state for one render, returning `prev` unchanged when
 * nothing moved so the caller can apply it as a render-phase update.
 *
 * Exported for tests.
 */
export function advanceReplyFold(
  prev: ReplyFoldState,
  next: ReplyFoldInput
): ReplyFoldState {
  const { sendSignal, running, runId } = next
  if (prev.signal !== sendSignal) {
    return {
      signal: sendSignal,
      epoch: prev.epoch + 1,
      // Normally false — the previous reply has settled, so the thread folds
      // shut behind the new message. True only for steering, where the send
      // lands mid-reply and the reply being written is at once the new round.
      armed: running,
      running,
      runId,
      roundOpen: true,
    }
  }
  if (running && !prev.running) {
    // Same reply resuming rather than a new one. The runtime completes a live
    // reply prematurely and then re-bridges the SAME `liveMessage` while it is
    // still streaming (see "drops the promoted snapshot when the same
    // liveMessage is still streaming" in `conversation-runtime-context.test`),
    // which reaches here as running true → false → true for ONE reply. Treating
    // that as a new round would fold history the reader had opened and re-open
    // a reply they had folded by hand. A genuinely new reply carries a
    // different live-message id — see `ReplyFoldInput.runId` for why this must
    // be the live message rather than the render item.
    if (runId !== null && runId === prev.runId) {
      return { ...prev, running: true }
    }
    // A reply just STARTED: it is the new round — armed, expanded, and folding
    // whatever sat open above it, exactly as a send does.
    //
    // Keyed off this edge rather than off `sendSignal` alone because not every
    // host has a send: `live-transcript-view` mounts this component for a
    // work-task transcript that the engine drives through many rounds
    // (work / retry / return / merge — that is what its `userTurnHeader`
    // labels) without a single local send. There, a `sendSignal` that never
    // moves would leave every finished round expanded, and a round the reader
    // folded by hand would hand its `roundOpen: false` straight to the next
    // one, so a live reply would arrive already collapsed.
    return {
      ...prev,
      epoch: prev.epoch + 1,
      armed: true,
      running: true,
      runId,
      roundOpen: true,
    }
  }
  if (running && prev.running && runId !== prev.runId) {
    // The identity moved while ONE reply kept running, so this is a
    // re-identification, never a new round — a new round dips `running` first,
    // because the previous reply has to settle before the next can start.
    // Two ways it happens, and both must leave the round alone:
    //   - it arrived late: a viewer attaching mid-turn sees the reply through
    //     the backend's in-flight marker first and bridges the live stream a
    //     beat later, so the round starts anonymous;
    //   - it was rebased: `STATUS_CHANGED(prompting)` mints a client-side
    //     `randomUUID` live message, and a reconnect that hydrates from a
    //     snapshot swaps it wholesale for the backend's (see the SNAPSHOT case
    //     in `acp-connections-context`), mid-reply.
    // Latching is not optional: without it a later re-bridge has nothing to
    // recognise the reply by and would read as new, folding history the reader
    // opened and re-opening a reply they folded by hand.
    //
    // Known gap, deliberately left: `(running, runId)` cannot see a round
    // boundary the client never observed. Fold a reply by hand, disconnect,
    // let it finish and a SECOND client start the next one, then reconnect
    // straight onto that snapshot, and the change reads as a rebase — so the
    // new reply inherits the fold and arrives collapsed under a "working"
    // header (one click away, and self-correcting at the next boundary).
    // Closing it needs an explicit turn-boundary signal plumbed out of the
    // connection layer; not worth that for a disclosure widget's default.
    return { ...prev, runId }
  }
  if (!running && prev.running) {
    // The round settled. Only `running` moves — `armed` and `roundOpen` must
    // survive, or the reply would fold itself up the moment it finishes.
    return { ...prev, running: false }
  }
  return prev
}

// Module-scope so the reference is stable across renders — lets the memoized
// VirtualizedMessageThread bail out when `items` is unchanged.
const getThreadItemKey = (item: ThreadRenderItem) => item.key

// Stable empty reference so the navigator memo / equality checks don't churn
// when a conversation has no user messages.
const EMPTY_NAV_ENTRIES: MessageNavEntry[] = []

// Stable empty reference for "the live reply has no plan".
const EMPTY_PLAN_ENTRIES: PlanEntryInfo[] = []

// Stable empty references for the running list's inputs.
const EMPTY_ASYNC_TASKS: readonly AsyncTaskRecord[] = []
const EMPTY_BACKGROUND_TASKS: readonly BackgroundOutstandingTask[] = []
const EMPTY_IDS: readonly string[] = []
const EMPTY_BINDINGS: readonly DelegationBinding[] = []
const EMPTY_AGENT_CALLS: readonly AdaptedToolCallPart[] = []

// A single turn's `sourceTurns` is just `[turn]`. Cache the wrapper per turn
// object so an unchanged historical turn keeps a stable `sourceTurns` reference
// across streaming-token re-renders — that's the last prop preventing
// `HistoricalMessageGroup`'s memo from bailing out (its `group` and the
// phase-derived flags are already reference-/value-stable). The streaming turn
// is rebuilt every token, so it gets a fresh wrapper and still re-renders.
const sourceTurnsSingletonCache = new WeakMap<MessageTurn, MessageTurn[]>()
export function singletonSourceTurns(turn: MessageTurn): MessageTurn[] {
  let cached = sourceTurnsSingletonCache.get(turn)
  if (!cached) {
    cached = [turn]
    sourceTurnsSingletonCache.set(turn, cached)
  }
  return cached
}

// Per group, for the status index below: the rows a historical group's status
// cards draw are read once.
const delegationStatusTasksByGroup = new WeakMap<
  ResolvedMessageGroup,
  readonly DelegationStatusTaskRef[]
>()

/**
 * The `get_delegation_status` task rows the thread's turns draw, turn by turn
 * and in thread order — what the transcript's status index is folded from
 * (`@/lib/delegation-status-index`), so that only a task's newest row carries
 * the decision its sub-agent is parked on.
 */
export function threadDelegationStatusTasks(
  items: readonly ThreadRenderItem[]
): (readonly DelegationStatusTaskRef[])[] {
  const out: (readonly DelegationStatusTaskRef[])[] = []
  for (const item of items) {
    if (item.kind !== "turn") continue
    let tasks = delegationStatusTasksByGroup.get(item.group)
    if (!tasks) {
      tasks = collectDelegationStatusTasks(item.group.parts)
      delegationStatusTasksByGroup.set(item.group, tasks)
    }
    if (tasks.length > 0) out.push(tasks)
  }
  return out
}

const subAgentsByGroup = new WeakMap<
  ResolvedMessageGroup,
  Map<string, readonly SessionSubAgentItem[]>
>()

function groupSubAgents(
  group: ResolvedMessageGroup,
  agentType: AgentType,
  runningBackgroundAgents?: ReadonlySet<string>
): readonly SessionSubAgentItem[] {
  const hasLiveBg =
    runningBackgroundAgents != null && runningBackgroundAgents.size > 0
  if (!hasLiveBg) {
    const cached = subAgentsByGroup.get(group)?.get(agentType)
    if (cached) return cached
  }
  const extracted = extractPartsSubAgents(
    group.parts,
    agentType,
    runningBackgroundAgents
  )
  const items = extracted.length > 0 ? extracted : EMPTY_SUB_AGENT_ITEMS
  if (!hasLiveBg) {
    let byAgent = subAgentsByGroup.get(group)
    if (!byAgent) {
      byAgent = new Map()
      subAgentsByGroup.set(group, byAgent)
    }
    byAgent.set(agentType, items)
  }
  return items
}

class MessageSubAgentList {
  readonly items: SessionSubAgentItem[] = []
  private readonly indexByKey = new Map<string, number>()
  private readonly indexBySession = new Map<string, number>()

  add(item: SessionSubAgentItem): void {
    if (item.kind === "agentSession") {
      const sessionKey = `${item.agentType}:${item.sessionId}`
      const existing = this.indexBySession.get(sessionKey)
      if (existing != null) {
        const prev = this.items[existing]
        if (prev && prev.kind === "agentSession") {
          const preferDesc =
            prev.description?.startsWith("#") &&
            item.description &&
            !item.description.startsWith("#")
          const status =
            item.status !== "unknown" && item.status !== "launched"
              ? item.status
              : prev.status
          this.items[existing] = {
            ...prev,
            subagentType: prev.subagentType ?? item.subagentType,
            description: preferDesc
              ? item.description
              : (prev.description ?? item.description),
            prompt: prev.prompt ?? item.prompt,
            status,
            live: prev.live || item.live,
          }
        }
        return
      }
      this.indexBySession.set(sessionKey, this.items.length)
      this.indexByKey.set(subAgentItemKey(item), this.items.length)
      this.items.push(item)
      return
    }

    const key = subAgentItemKey(item)
    const existing = this.indexByKey.get(key)
    if (existing != null) {
      this.items[existing] = item
      return
    }
    this.indexByKey.set(key, this.items.length)
    this.items.push(item)
  }
}

export function extractMessageSubAgents(
  items: readonly ThreadRenderItem[],
  agentType: AgentType,
  runningBackgroundAgents?: ReadonlySet<string>
): LoadedMessageSubAgents & { all: readonly SessionSubAgentItem[] } {
  const lists = new Map<string, MessageSubAgentList>()
  let leading: MessageSubAgentList | null = null
  const flat: SessionSubAgentItem[] = []
  let currentTurnId: string | null = null
  let current: MessageSubAgentList | null = null

  for (const item of items) {
    if (item.kind !== "turn") continue
    if (item.group.role === "user") {
      currentTurnId = item.group.id
      current = lists.get(currentTurnId) ?? null
      continue
    }
    if (item.group.role !== "assistant") continue
    const groupItems = groupSubAgents(
      item.group,
      agentType,
      runningBackgroundAgents
    )
    if (groupItems.length === 0) continue
    if (!current) {
      current = new MessageSubAgentList()
      if (currentTurnId == null) leading = current
      else lists.set(currentTurnId, current)
    }
    for (const subAgent of groupItems) {
      current.add(subAgent)
      flat.push(subAgent)
    }
  }

  const byUserTurnId = new Map<string, readonly SessionSubAgentItem[]>()
  for (const [turnId, list] of lists) {
    if (list.items.length > 0) byUserTurnId.set(turnId, list.items)
  }
  const all =
    flat.length > 0 ? mergeConversationSubAgents(flat) : EMPTY_SUB_AGENT_ITEMS
  return {
    byUserTurnId,
    leading:
      leading && leading.items.length > 0
        ? leading.items
        : EMPTY_SUB_AGENT_ITEMS,
    all,
  }
}

/**
 * The user message the transcript is showing, for the navigator's highlight:
 * the one whose prompt — or whose reply — is at the top of the viewport, or
 * the latest once the view rests at the end. Replies loaded ahead of the first
 * loaded message belong to `earlierRoundTurnId`, the message above the loaded
 * window whose round the window starts inside (null while that is unknown).
 */
export function currentNavTurnIdAt(
  items: readonly ThreadRenderItem[],
  top: ViewportTop,
  earlierRoundTurnId: string | null
): string | null {
  const from = top.atEnd
    ? items.length - 1
    : Math.min(top.index, items.length - 1)
  for (let i = from; i >= 0; i--) {
    const item = items[i]
    if (item.kind === "turn" && item.group.role === "user") {
      return item.group.id
    }
  }
  return earlierRoundTurnId
}

function extractTextFromParts(parts: AdaptedContentPart[]): string {
  return parts
    .flatMap((p): string[] => {
      if (p.type === "text") return [p.text]
      if (p.type === "goal-run") return [extractTextFromParts(p.items)]
      return []
    })
    .filter((text) => text.length > 0)
    .join("\n")
}

type AssistantTurnItem = Extract<ThreadRenderItem, { kind: "turn" }>

/**
 * Cache entry for one merged assistant run, keyed on the run's FIRST member
 * group. Valid only while every member's group reference and item key still
 * match: group identity flows through the per-turn adapter + group caches, so
 * member-group equality implies unchanged content AND sourceTurns — the merged
 * item FREEZES its members' `sourceTurns`, so any turn field the adapter's
 * cache ignores would be stale here forever (`source_turn_id`, which the fork
 * affordance reads, is in that tuple for exactly this reason). The keys embed
 * role/id so ordering drift invalidates too; a member settling into history
 * re-adapts (a new group) and completes, so phase drift does as well. A run
 * containing the streaming turn misses every batch by construction (the
 * streaming turn re-adapts per batch) — that residual rebuild is the point;
 * purely historical runs hit and keep their group/parts/sourceTurns
 * references stable so HistoricalMessageGroup's memo bails out.
 */
export interface MergedAssistantRunCacheEntry {
  memberGroups: ResolvedMessageGroup[]
  memberKeys: string[]
  memberCompletion: boolean[]
  item: AssistantTurnItem
  /** Its parts' merge, which the run's next merge starts from when only its
   *  last members changed — a reply streaming in (see `mergeRunParts`). */
  merge: MergedRunParts
}
export type MergedAssistantRunCache = WeakMap<
  ResolvedMessageGroup,
  MergedAssistantRunCacheEntry
>

function isEmptyTurnItem(item: ThreadRenderItem): boolean {
  if (item.kind !== "turn") return false
  const g = item.group
  if (g.parts.length > 0) return false
  if (g.resources.length > 0) return false
  if (g.images.length > 0) return false
  return true
}

/** A `system` group that is nothing but a failed turn's line
 *  (`TurnErrorPart`): the parsers write one per failed round, and so does the
 *  live stream. */
export function isTurnErrorGroup(group: ResolvedMessageGroup): boolean {
  return (
    group.parts.length > 0 &&
    group.parts.every((part) => part.type === "turn-error")
  )
}

type CompactionOnlyPart = {
  meta: Record<string, unknown> | null
  summary: string | null
  state: ToolCallState
  callId: string
} | null

const compactionOnlyByGroup = new WeakMap<
  ResolvedMessageGroup,
  CompactionOnlyPart
>()

/**
 * When a resolved group's ONLY meaningful content is a single context-compaction
 * tool-call part, return that part's `_meta`, retained summary and call id (so
 * the caller can hoist it to a standalone `"compaction"` divider item);
 * otherwise `null`. Empty text parts are ignored so a bare compaction turn
 * still qualifies. Scoped to assistant groups with no user resources/images. A
 * compaction part always carries a truthy `_meta` (`contextCompaction` as the
 * boolean marker or the 1.3.0+ versioned object), so a non-null return is
 * unambiguous.
 */
export function compactionOnlyPart(
  group: ResolvedMessageGroup
): CompactionOnlyPart {
  // Asked of every group on every batch, and a group keeps its object for as
  // long as it reads the same.
  let found = compactionOnlyByGroup.get(group)
  if (found === undefined) {
    found = findCompactionOnlyPart(group)
    compactionOnlyByGroup.set(group, found)
  }
  return found
}

function findCompactionOnlyPart(
  group: ResolvedMessageGroup
): CompactionOnlyPart {
  if (group.role !== "assistant") return null
  if (group.resources.length > 0 || group.images.length > 0) return null
  let only: AdaptedContentPart | null = null
  for (const part of group.parts) {
    if (part.type === "text" && part.text.trim().length === 0) continue
    if (only) return null
    only = part
  }
  if (
    !only ||
    only.type !== "tool-call" ||
    !isContextCompactionMeta(only.meta)
  ) {
    return null
  }
  return {
    meta: only.meta ?? null,
    summary: contextCompactionSummary(only.meta, only.output),
    state: only.state,
    callId: only.toolCallId,
  }
}

/**
 * The compaction the group at `index` is to be hoisted out as — a standalone
 * divider between turns — or `null` to keep it a turn: not a compaction-only
 * group, or one that falls inside a reply. That is when the next group with
 * anything in it — past the empty placeholders the parsers leave between
 * turns, which `mergeConsecutiveAssistantTurns` sees through too, and past
 * other compactions — is the agent's, not a message.
 *
 * An agent that compacts its context by itself mid-turn (codex, claude) goes
 * on with the same reply afterwards, and live the compaction is one of that
 * reply's steps, inside its timeline. Its history copy is a turn of its own
 * between the reply's two halves; hoisted out as a divider it cut the reply in
 * two, each half with its own header and footer. Kept a turn, it is merged
 * into the reply as live. A compaction the reply does not go on after — a
 * `/compact` between replies, or one at the very end — stays the divider
 * between them. Exported for tests.
 */
export function hoistedCompaction(
  groups: readonly ResolvedMessageGroup[],
  index: number
): ReturnType<typeof compactionOnlyPart> {
  const compaction = compactionOnlyPart(groups[index]!)
  if (compaction === null) return null
  for (let i = index + 1; i < groups.length; i++) {
    const group = groups[i]!
    const empty =
      group.parts.length === 0 &&
      group.resources.length === 0 &&
      group.images.length === 0
    if (empty) continue
    if (group.role !== "assistant") break
    if (compactionOnlyPart(group) === null) return null
  }
  return compaction
}

/**
 * Identity of a compaction EVENT, or `null` when the payload cannot name one.
 *
 * All three counters are required, and that is the point rather than
 * strictness for its own sake: codex-acp sends a bare `{version: 1}` for every
 * compaction it performs, so a looser key would fold a session's separate
 * compactions into one. Together, the token counts either side of the boundary
 * plus a duration measured in milliseconds identify a single event — two real
 * compactions agreeing on all three does not happen.
 */
function compactionEventKey(
  meta: Record<string, unknown> | null
): string | null {
  const payload = contextCompactionPayload(meta)
  if (!payload) return null
  const nums = ["preTokens", "postTokens", "durationMs"].map((k) => {
    const v = payload[k]
    return typeof v === "number" && Number.isFinite(v) ? v : null
  })
  return nums.some((n) => n === null) ? null : `compaction:${nums.join(":")}`
}

/**
 * Drop repeat renderings of one compaction, keeping the first.
 *
 * A compaction reaches the timeline through two independent channels: the live
 * ACP `tool_call` (a `live-…` turn) and the agent's own transcript, which the
 * history parsers turn into a divider under a parser turn id. Mid-turn both can
 * be in hand at once — and unlike an ordinary partial reply, the usual
 * suppressor cannot help here, because the `/compact` prompt is not persisted
 * until AFTER the boundary (claude), or ever (codex), so the backend has no
 * in-flight user turn to anchor on (`apply_in_flight_message_id`).
 *
 * Two identities, either one enough:
 * - the call id, where both channels name the event alike — codex-acp's live
 *   `compactionId` is the app-server item id `parsers::codex` names its divider
 *   by, and codex sends no counters for the content key to use;
 * - the content, where they do not — claude's live id is its `compacting`
 *   status message and its transcript's is the boundary record; see
 *   [`compactionEventKey`] for why the content key is safe.
 *
 * Returns the input array when nothing is dropped, so the common path
 * allocates nothing.
 */
export function dedupeCompactionItems(
  items: ThreadRenderItem[]
): ThreadRenderItem[] {
  const seen = new Set<string>()
  let dropped = false
  const kept = items.filter((item) => {
    if (item.kind !== "compaction") return true
    const keys = [
      compactionEventKey(item.meta),
      item.callId ? `call:${item.callId}` : null,
    ].filter((key): key is string => key !== null)
    const repeat = keys.some((key) => seen.has(key))
    // A repeat's other identity names the same event too, so it is recorded
    // even though the item itself goes.
    for (const key of keys) seen.add(key)
    if (repeat) dropped = true
    return !repeat
  })
  return dropped ? kept : items
}

/**
 * Collapse runs of consecutive assistant turn render items into a single
 * synthetic turn, so a reply the agent split across turns (one per tool round
 * trip) draws as one timeline. Empty (no-content) turn items are treated as
 * transparent and do not break the run — that handles cases where parsers
 * leave empty placeholder turns between tool exchanges.
 *
 * Exported for tests.
 */
export function mergeConsecutiveAssistantTurns(
  items: ThreadRenderItem[],
  mergeCache?: MergedAssistantRunCache
): ThreadRenderItem[] {
  const result: ThreadRenderItem[] = []
  const skipped: ThreadRenderItem[] = []
  let buffer: AssistantTurnItem[] = []

  // Push the cached merged item instead of rebuilding when the run's
  // membership (group references + item keys) is unchanged since last render.
  const reuseCachedMergedRun = (): boolean => {
    if (!mergeCache) return false
    const cached = mergeCache.get(buffer[0].group)
    if (!cached || cached.memberGroups.length !== buffer.length) return false
    for (let i = 0; i < buffer.length; i++) {
      if (
        buffer[i].group !== cached.memberGroups[i] ||
        buffer[i].key !== cached.memberKeys[i] ||
        buffer[i].isResponseComplete !== cached.memberCompletion[i]
      ) {
        return false
      }
    }
    result.push(cached.item)
    return true
  }

  const flush = () => {
    if (buffer.length === 0) {
      // Drain any skipped (empty) items collected since last flush
      for (const s of skipped) result.push(s)
      skipped.length = 0
      return
    }

    if (buffer.length === 1) {
      result.push(buffer[0])
    } else if (reuseCachedMergedRun()) {
      // Reused — nothing to rebuild.
    } else {
      // A goal run straddling these merged sub-turns is still live only if the
      // final sub-turn is streaming; once it settles (stop / turn end / reload)
      // the unfinished-run shimmer must stop. Mirror groupGoalRuns' per-turn
      // isStreaming gate at the merge layer.
      const mergedStreaming = buffer.some((it) => it.phase === "streaming")
      // Collapse runs of single-poll delegation-status and background-task
      // groups (each polling round is its own turn) into one, and a goal's
      // lifecycle into its run — starting from the run's last merge where
      // only its last members changed, as they do while it streams.
      const merge = mergeRunParts(
        buffer.map((it) => it.group.parts),
        mergedStreaming,
        mergeCache?.get(buffer[0].group)?.merge ?? null
      )
      const mergedParts = merge.parts
      const last = buffer[buffer.length - 1]
      const first = buffer[0]

      // Aggregate stats across the merged sub-turns so the post-stream
      // stats row reflects the whole assistant response, not just the
      // last sub-turn. Without this, multi-turn agents (Task tool, codex
      // agent loops, etc.) would visibly under-report tokens.
      let mergedUsage: import("@/lib/types").TurnUsage | null = null
      let mergedDuration: number | null = null
      // Post-turn metadata may land on ANY sub-turn (Cursor's reparse patches
      // the FIRST local sub-turn when the parser emits fewer turns than the
      // live stream split into), so the merged completion time is the latest
      // non-null across the run — not whatever the last sub-turn happens to
      // carry.
      let mergedCompletedAt: string | null = null
      const seenModels = new Set<string>()
      const mergedModels: string[] = []
      for (const it of buffer) {
        if (it.group.completed_at) {
          mergedCompletedAt = it.group.completed_at
        }
        const u = it.group.usage
        if (u) {
          if (!mergedUsage) {
            mergedUsage = {
              input_tokens: u.input_tokens,
              output_tokens: u.output_tokens,
              cache_creation_input_tokens: u.cache_creation_input_tokens,
              cache_read_input_tokens: u.cache_read_input_tokens,
            }
          } else {
            mergedUsage.input_tokens += u.input_tokens
            mergedUsage.output_tokens += u.output_tokens
            mergedUsage.cache_creation_input_tokens +=
              u.cache_creation_input_tokens
            mergedUsage.cache_read_input_tokens += u.cache_read_input_tokens
          }
        }
        if (typeof it.group.duration_ms === "number") {
          mergedDuration = (mergedDuration ?? 0) + it.group.duration_ms
        }
        if (it.group.model && !seenModels.has(it.group.model)) {
          seenModels.add(it.group.model)
          mergedModels.push(it.group.model)
        }
      }

      const merged: AssistantTurnItem = {
        ...last,
        // The run is drawn where its first turn was, and it stays that row: a
        // reply goes from one turn to two the moment the agent answers its
        // first tool, mid-stream, and a key of its own for the merged run
        // re-mounted the whole reply right then.
        key: first.key,
        isResponseComplete: buffer.every((it) => it.isResponseComplete),
        // Concatenate every sub-turn's raw turns so the artifacts card sees all
        // file edits across the merged reply, not just the last sub-turn.
        sourceTurns: buffer.flatMap((b) => b.sourceTurns),
        group: {
          ...last.group,
          id: first.group.id,
          parts: mergedParts,
          usage: mergedUsage,
          duration_ms: mergedDuration,
          model: mergedModels[0] ?? last.group.model,
          models: mergedModels.length > 1 ? mergedModels : undefined,
          completed_at: mergedCompletedAt,
        },
      }
      result.push(merged)
      mergeCache?.set(first.group, {
        memberGroups: buffer.map((it) => it.group),
        memberKeys: buffer.map((it) => it.key),
        memberCompletion: buffer.map((it) => it.isResponseComplete),
        item: merged,
        merge,
      })
    }

    // Drop any empty items that were collapsed inside the run
    skipped.length = 0
    buffer = []
  }

  for (const item of items) {
    if (item.kind === "turn" && item.group.role === "assistant") {
      // Flush any leading skipped (empty non-assistant) items before starting
      // a fresh assistant run. This keeps non-assistant placeholders in their
      // original relative order when no merging happens.
      if (buffer.length === 0) {
        for (const s of skipped) result.push(s)
        skipped.length = 0
      }
      buffer.push(item)
      continue
    }

    if (buffer.length > 0 && isEmptyTurnItem(item)) {
      // Transparent: don't break the run, but track in case we end up not
      // merging (single-buffer case still drops them as they're invisible).
      skipped.push(item)
      continue
    }

    flush()
    result.push(item)
  }
  flush()

  return result
}

const UserMessageCopyButton = memo(function UserMessageCopyButton({
  parts,
}: {
  parts: AdaptedContentPart[]
}) {
  const t = useTranslations("Folder.chat.messageList")
  const [isCopied, setIsCopied] = useState(false)
  const timeoutRef = useRef<number>(0)

  const handleCopy = useCallback(async () => {
    if (isCopied) return
    // User text was Markdown-escaped by the composer on send (e.g. a Windows
    // path `C:\…` became `C:\\…`); the transcript renders it back through a
    // Markdown renderer, so the copy must reverse that escaping to match what
    // the user sees. Assistant copies (TurnStats below) keep the raw Markdown.
    const raw = extractTextFromParts(parts)
    const envelope = parseSessionMessageEnvelope(raw)
    const handoffEnvelope = envelope ? null : parsePortableHandoffEnvelope(raw)
    const watchEnvelope =
      envelope || handoffEnvelope ? null : parseForgeWatchWakeEnvelope(raw)
    const text = envelope
      ? envelope.body
      : handoffEnvelope
        ? extractPortableHandoffDisplayText(raw)
        : watchEnvelope
          ? extractForgeWatchWakeDisplayText(raw)
          : unescapeComposerText(raw)
    if (!text) return
    const ok = await copyTextToClipboard(text)
    if (!ok) return
    setIsCopied(true)
    timeoutRef.current = window.setTimeout(() => setIsCopied(false), 2000)
  }, [parts, isCopied])

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current)
    },
    []
  )

  return (
    <MessageAction
      tooltip={isCopied ? t("copied") : t("copyMessage")}
      className="opacity-0 group-hover/user-msg:opacity-100 transition-opacity self-end"
      onClick={handleCopy}
      size="icon-xs"
    >
      {isCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </MessageAction>
  )
})

const UserMessageTaskButton = memo(function UserMessageTaskButton({
  parts,
}: {
  parts: AdaptedContentPart[]
}) {
  const t = useTranslations("Tasks")
  const getText = useCallback(() => {
    const raw = extractTextFromParts(parts)
    const envelope = parseSessionMessageEnvelope(raw)
    if (envelope) return envelope.body
    if (parsePortableHandoffEnvelope(raw)) {
      return extractPortableHandoffDisplayText(raw)
    }
    if (parseForgeWatchWakeEnvelope(raw)) {
      return extractForgeWatchWakeDisplayText(raw)
    }
    return unescapeComposerText(raw)
  }, [parts])
  const createTask = useCreateTaskFromMessage(getText)
  return (
    <MessageAction
      tooltip={t("createFromMessage")}
      className="opacity-0 group-hover/user-msg:opacity-100 transition-opacity self-end"
      onClick={createTask}
      size="icon-xs"
    >
      <ListTodo size={12} />
    </MessageAction>
  )
})

/**
 * Flag the thread's last rendered element, which is where the backend's tail
 * fork would land — a user message or a compaction divider after the newest
 * reply means that reply is NOT it. Blocks that render nothing are stepped
 * over: they occupy an index without occupying the thread.
 *
 * Mutates in place, like the loop that resets these flags just before it (a
 * cached merged item is reset there every render, so a stale `true` cannot
 * survive). Exported for tests.
 */
export function markThreadTail(items: ThreadRenderItem[]): void {
  for (let idx = items.length - 1; idx >= 0; idx--) {
    const item = items[idx]
    // The extensions' block renders after the thread, not in it.
    if (item.kind === "extension-timeline") continue
    if (item.kind === "turn" && isEmptyTurnItem(item)) continue
    // Nor is a failed round's closing line where a fork lands: a tail fork
    // keeps everything up to the reply before it — the failure is nothing the
    // agent carries on from — so that reply is still the thread's tail.
    if (item.kind === "turn" && isTurnErrorGroup(item.group)) continue
    if (item.kind === "turn") item.isThreadTail = true
    break
  }
}

/**
 * Whether a user message can be edited and resent in place. The agent names a
 * rewind point by the message's own record, which the parser puts on the turn
 * as `agent_message_id`; a message this session sent gets it from the
 * post-turn reparse (`computeTurnMetadataPatches`), so its edit appears once
 * the transcript has caught up with it. The first message has nothing before
 * it to rewind to — both adapters refuse it. Exported for tests.
 */
export function isEditableUserTurn(
  turn: MessageTurn | null | undefined,
  firstUserTurnId: string | null,
  allowForkFallback = false
): boolean {
  if (!turn || turn.role !== "user") return false
  if (turn.id === firstUserTurnId) return false
  return allowForkFallback || !!turn.agent_message_id
}

export interface BranchEditableTimelineEntry {
  turn: MessageTurn
  phase?: "persisted" | "local" | "optimistic" | "streaming"
}

const BRANCH_EDITABLE_AGENTS = new Set<AgentType>([
  "claude_code",
  "codex",
  "deepseek",
  "antigravity",
])

/**
 * Whether a user message can initiate a lossless `< 1 / 2 >` edit branch:
 * - Turn 0 (`isFirstUserTurn`) is always editable once sent (opens `session/new`).
 * - Later user turns require a settled, non-live preceding assistant turn that
 *   the agent's point-fork resolver can name (an explicit `agent_message_id` on
 *   Antigravity, or either `agent_message_id` or non-empty text on Claude Code /
 *   Codex / DeepSeek).
 */
export function isBranchEditableUserTurn(
  timelineTurns: readonly BranchEditableTimelineEntry[],
  targetIndex: number,
  agentType: AgentType,
  isFirstUserTurn: boolean
): boolean {
  if (targetIndex < 0 || targetIndex >= timelineTurns.length) return false
  const target = timelineTurns[targetIndex]
  if (!target || target.turn.role !== "user") return false
  if (target.phase === "optimistic") return false
  if (!BRANCH_EDITABLE_AGENTS.has(agentType)) return false
  if (isFirstUserTurn) return true

  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    const entry = timelineTurns[i]
    if (entry.turn.role !== "assistant") continue
    if (
      entry.phase === "streaming" ||
      entry.phase === "optimistic" ||
      (entry.turn.source_turn_id == null && isLiveTurnId(entry.turn.id))
    ) {
      return false
    }
    const hasAgentId = Boolean(entry.turn.agent_message_id?.trim())
    if (agentType === "antigravity") {
      return hasAgentId
    }
    if (hasAgentId) return true
    return entry.turn.blocks.some(
      (block) => block.type === "text" && block.text.trim().length > 0
    )
  }
  return false
}

/**
 * Match a backend-computed branch switcher onto a rendered user turn.
 * Matches by stable `agentMessageId` first, then `turnId` (when agent ids do
 * not conflict), and falls back to positional `forkUserIndex` when the window
 * starts at offset 0.
 */
export function findBranchSwitcherForTurn(
  switchers: readonly BranchSwitcherInfo[] | undefined,
  turn: MessageTurn | null | undefined,
  userIndex: number,
  turnsOffset = 0
): BranchSwitcherInfo | undefined {
  if (!switchers || switchers.length === 0 || !turn || turn.role !== "user") {
    return undefined
  }
  if (turn.agent_message_id) {
    const byAgentId = switchers.find(
      (s) =>
        s.agentMessageId != null && s.agentMessageId === turn.agent_message_id
    )
    if (byAgentId) return byAgentId
  }
  const byTurnId = switchers.find(
    (s) =>
      s.turnId != null &&
      (s.turnId === turn.id ||
        (turn.source_turn_id != null && s.turnId === turn.source_turn_id)) &&
      (!s.agentMessageId ||
        !turn.agent_message_id ||
        s.agentMessageId === turn.agent_message_id)
  )
  if (byTurnId) return byTurnId
  if (turnsOffset === 0 && userIndex >= 0) {
    return switchers.find((s) => s.forkUserIndex === userIndex)
  }
  return undefined
}

const UserMessageEditButton = memo(function UserMessageEditButton({
  disabled,
  onClick,
}: {
  disabled: boolean
  onClick: () => void
}) {
  const t = useTranslations("Folder.chat.messageList")
  return (
    <MessageAction
      tooltip={disabled ? t("editMessageBusy") : t("editMessage")}
      className="opacity-0 group-hover/user-msg:opacity-100 transition-opacity self-end"
      onClick={disabled ? undefined : onClick}
      aria-disabled={disabled || undefined}
      size="icon-xs"
    >
      <PencilIcon size={12} />
    </MessageAction>
  )
})

/**
 * The inline editor a sent message turns into. The composer's send and newline
 * shortcuts apply, Escape cancels, and an IME composition is never cut short.
 * The send stays pending until the rewind answered, and the editor stays open
 * when it did not go through, so nothing the user typed is lost.
 */
export function UserMessageEditor({
  initialText,
  disabled,
  editMode,
  checkpointQuery = null,
  onCancel,
  onSubmit,
}: {
  initialText: string
  disabled: boolean
  editMode?: "branch" | "rewind" | null
  checkpointQuery?: PreviewWorktreeCheckpointRestoreInput | null
  onCancel: () => void
  onSubmit: (
    text: string,
    options?: WorktreeRestoreOptions
  ) => Promise<boolean | void>
}) {
  useTabHibernationHold(true)
  const t = useTranslations("Folder.chat.messageList")
  const radioGroupId = useId()
  const [text, setText] = useState(initialText)
  const [pending, setPending] = useState(false)
  const [restoreFiles, setRestoreFiles] = useState(false)
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const queryKey = checkpointQuery
    ? `${checkpointQuery.conversationId}:${checkpointQuery.turnId ?? ""}:${checkpointQuery.agentMessageId ?? ""}:${checkpointQuery.userIndex ?? ""}`
    : null
  const [checkpointState, setCheckpointState] = useState<{
    key: string
    preview: WorktreeCheckpointRestorePreview
  } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  useEffect(() => {
    if (!checkpointQuery || !queryKey || !editMode) return
    let cancelled = false
    previewWorktreeCheckpointRestore(checkpointQuery)
      .then((preview) => {
        if (cancelled) return
        setCheckpointState({ key: queryKey, preview })
      })
      .catch(() => {
        // Standalone views or uninitialized transport omit the checkpoint radio group.
      })
    return () => {
      cancelled = true
    }
  }, [checkpointQuery, queryKey, editMode, previewAttempt])
  const activePreview =
    queryKey && checkpointState?.key === queryKey
      ? checkpointState.preview
      : null
  const showCheckpointChoice = Boolean(
    activePreview?.eligible &&
    activePreview.available &&
    activePreview.previewToken
  )
  // As in the composer: written now, sent once the link is back.
  const linkDown = useWebLinkDown()
  const canSend = !disabled && !linkDown && !pending && text.trim().length > 0
  const submit = async () => {
    if (!canSend) return
    setPending(true)
    try {
      if (showCheckpointChoice && restoreFiles && activePreview?.previewToken) {
        const ok = await onSubmit(text, {
          restoreFiles: true,
          previewToken: activePreview.previewToken,
        })
        // Keep the edited text. A rejected restore needs a fresh preview and
        // explicit confirmation before it can touch the worktree again.
        if (ok === false) {
          setRestoreFiles(false)
          setCheckpointState(null)
          setPreviewAttempt((attempt) => attempt + 1)
        }
      } else {
        await onSubmit(text)
      }
    } finally {
      setPending(false)
    }
  }
  const keys = useMessageTextareaKeys({
    onSubmit: () => void submit(),
    onEscape: onCancel,
  })
  return (
    <div className="ml-auto flex w-full max-w-[min(100%,42rem)] flex-col gap-2">
      <Textarea
        ref={textareaRef}
        value={text}
        aria-label={t("editMessage")}
        className="max-h-80 overflow-y-auto"
        onChange={(e) => setText(e.target.value)}
        {...keys}
      />
      {showCheckpointChoice && activePreview ? (
        <div
          role="radiogroup"
          aria-label={t("checkpointRestoreModeLabel")}
          className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs"
        >
          <label className="flex cursor-pointer items-center gap-2 py-1 text-foreground">
            <input
              type="radio"
              name={radioGroupId}
              checked={!restoreFiles}
              disabled={pending}
              onChange={() => setRestoreFiles(false)}
              className="accent-primary"
            />
            <span>
              {t(
                editMode === "branch"
                  ? "checkpointModeKeepFiles"
                  : "checkpointModeKeepFilesRewind"
              )}
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 py-1 text-foreground">
            <input
              type="radio"
              name={radioGroupId}
              checked={restoreFiles}
              disabled={pending}
              onChange={() => setRestoreFiles(true)}
              className="accent-primary"
            />
            <span className="font-medium">
              {t(
                editMode === "branch"
                  ? "checkpointModeRestoreFiles"
                  : "checkpointModeRestoreFilesRewind"
              )}
            </span>
            <span
              title={
                activePreview.sampleChangedPaths.length > 0
                  ? activePreview.sampleChangedPaths.join("\n")
                  : undefined
              }
              className="ml-auto rounded-full border border-border bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              {activePreview.changedFilesCount > 0
                ? t("checkpointChangedFiles", {
                    count: activePreview.changedFilesCount,
                  })
                : t("checkpointFilesUnchanged")}
            </span>
          </label>
          {restoreFiles && activePreview.hasExternalChangesSinceLastTurn ? (
            <p className="mt-1.5 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
              {t("checkpointSafetyBackupHint")}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">
          {t(
            editMode === "branch" ? "editMessageBranchHint" : "editMessageHint"
          )}
        </span>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>
          {t("editMessageCancel")}
        </Button>
        <Button size="sm" onClick={() => void submit()} disabled={!canSend}>
          {pending ? (
            <span aria-hidden="true" className="inline-flex animate-spin">
              <Loader2 className="size-3.5" />
            </span>
          ) : null}
          {t("editMessageSend")}
        </Button>
      </div>
    </div>
  )
}

/**
 * Whether forking at this reply would land somewhere other than where the user
 * pointed — so the affordance greys out until it wouldn't.
 *
 * A turn this session streamed carries a `live-…` id until the post-turn
 * reparse backfills the parser's name (`source_turn_id`). The backend cannot
 * resolve such an id and deliberately degrades to a TAIL fork rather than
 * refusing the click. That is exactly right at the END of the thread — the tail
 * IS the fork point — and a silent lie anywhere before it.
 *
 * Anywhere before it is reachable: a reply the user steered mid-turn promotes
 * as assistant / user message / assistant, so its first half is a settled
 * group carrying a fork button while the backfill is a second and a half away.
 * The exception is therefore the thread TAIL, not the newest assistant reply:
 * steer at the very end of a turn and the promotion is assistant + user message
 * with nothing after it, which leaves the newest reply one message short of the
 * tail until the transcript holds that message, which is what names the reply
 * (see `computeTurnMetadataPatches`). Exported for tests.
 */
export function isForkPointUnnamed(
  forkPoint: MessageTurn | null,
  isThreadTail: boolean
): boolean {
  if (forkPoint === null || isThreadTail) return false
  return forkPoint.source_turn_id == null && isLiveTurnId(forkPoint.id)
}

const HistoricalMessageGroup = memo(function HistoricalMessageGroup({
  group,
  dimmed = false,
  showStats = true,
  previousUserIndex = null,
  isResponseComplete = true,
  sourceTurns,
  currentRound = false,
  roundOpen = true,
  onRoundOpenChange,
  foldEpoch = 0,
  onForkFromTurn,
  forkDisabled = false,
  isThreadTail = false,
  previousUserGroup = null,
  checkKey,
  onEditUserTurn,
  editable = false,
  editDisabled = false,
  editMode = null,
  persistedConversationId = null,
  editUserIndex = null,
  branchSwitcher,
  onSwitchBranch,
  branchSwitchDisabled = false,
  switchingBranchId = null,
}: {
  group: ResolvedMessageGroup
  dimmed?: boolean
  showStats?: boolean
  previousUserIndex?: number | null
  isResponseComplete?: boolean
  sourceTurns?: MessageTurn[]
  currentRound?: boolean
  roundOpen?: boolean
  onRoundOpenChange?: (open: boolean) => void
  foldEpoch?: number
  onForkFromTurn?: (turnId: string) => void
  forkDisabled?: boolean
  /** Whether nothing follows this group in the thread — the one position where
   *  a turn the backend cannot name still forks where the user pointed. */
  isThreadTail?: boolean
  /** The owner's message this reply answers (10.3). */
  previousUserGroup?: ResolvedMessageGroup | null
  /** The reply's key in the thread: a selection in it is checked as a
   *  sentence of it (10.3). */
  checkKey?: string
  /** See `MessageListViewProps.onEditUserTurn`. */
  onEditUserTurn?: (
    turnId: string,
    text: string,
    options?: WorktreeRestoreOptions
  ) => Promise<boolean>
  /** Whether this user message can be edited (`isEditableUserTurn`). */
  editable?: boolean
  /** A turn is in flight: the edit button greys out. */
  editDisabled?: boolean
  editMode?: "branch" | "rewind" | null
  persistedConversationId?: number | null
  editUserIndex?: number | null
  branchSwitcher?: BranchSwitcherInfo
  onSwitchBranch?: (branchId: string) => void | Promise<void>
  branchSwitchDisabled?: boolean
  switchingBranchId?: string | null
}) {
  // A message the user has just sent rises into the thread. Decided once, as
  // it mounts on its way (`dimmed`): the virtual list bringing a stored one
  // back never replays it.
  const [risesIn] = useState(dimmed && group.role === "user")
  const [editing, setEditing] = useState(false)
  const checks = useMessageChecks()
  // A user group is one turn; it is what "edit" names.
  const editTurn =
    group.role === "user" && sourceTurns?.length ? sourceTurns[0] : null
  const checkpointQuery = useMemo<PreviewWorktreeCheckpointRestoreInput | null>(
    () =>
      editing &&
      editTurn &&
      persistedConversationId != null &&
      persistedConversationId > 0
        ? {
            conversationId: persistedConversationId,
            turnId: editTurn.source_turn_id ?? editTurn.id,
            agentMessageId: editTurn.agent_message_id ?? null,
            userIndex: editUserIndex,
            text: extractTextFromParts(group.parts),
          }
        : null,
    [editing, editTurn, persistedConversationId, editUserIndex, group.parts]
  )
  if (group.role === "system") {
    // A failed turn's line is the agent's account of the failure, not a
    // message the system sent: it closes the round in place, unboxed.
    if (isTurnErrorGroup(group)) {
      return <ContentPartsRenderer parts={group.parts} role="system" />
    }
    return <CollapsibleSystemMessage parts={group.parts} />
  }

  // The fork point is the group's LAST turn: forking is "up to and including
  // this reply", and a merged group ends where the reply does.
  const forkPoint = sourceTurns?.length
    ? sourceTurns[sourceTurns.length - 1]
    : null
  const forkPointUnnamed = isForkPointUnnamed(forkPoint, isThreadTail)
  const replyText =
    group.role === "assistant" && isResponseComplete
      ? extractTextFromParts(group.parts)
      : ""
  const askedOf = () =>
    previousUserGroup ? askedTextOf(previousUserGroup) : null
  const canEdit = !!onEditUserTurn && editable && !dimmed && editTurn !== null

  return (
    // Dimmed while the message is on its way (not yet stored); it brightens
    // into place rather than at once.
    <div
      className={cn("transition-opacity duration-300", dimmed && "opacity-70")}
    >
      <Message
        from={group.role}
        className={risesIn ? "chat-enter-rise" : undefined}
        data-check-key={
          checks && group.role === "assistant" && isResponseComplete
            ? checkKey
            : undefined
        }
      >
        {group.role === "user" && group.images.length > 0 ? (
          <UserImageAttachments images={group.images} className="self-end" />
        ) : null}
        {group.role === "user" && editing && editTurn && onEditUserTurn ? (
          <UserMessageEditor
            initialText={(() => {
              const raw = extractTextFromParts(group.parts)
              return parsePortableHandoffEnvelope(raw)
                ? extractPortableHandoffDisplayText(raw)
                : unescapeComposerText(raw)
            })()}
            disabled={editDisabled}
            editMode={editMode}
            checkpointQuery={checkpointQuery}
            onCancel={() => setEditing(false)}
            onSubmit={async (text, options) => {
              const raw = extractTextFromParts(group.parts)
              const submitted = parsePortableHandoffEnvelope(raw)
                ? replacePortableHandoffContinuation(raw, text)
                : text
              const ok = options?.restoreFiles
                ? await onEditUserTurn(editTurn.id, submitted, options)
                : await onEditUserTurn(editTurn.id, submitted)
              if (ok) setEditing(false)
              return ok
            }}
          />
        ) : group.role === "user" ? (
          <div className="group/user-msg flex w-fit ml-auto max-w-full items-start gap-1">
            <UserMessageTaskButton parts={group.parts} />
            {canEdit ? (
              <UserMessageEditButton
                disabled={editDisabled}
                onClick={() => setEditing(true)}
              />
            ) : null}
            <UserMessageCopyButton parts={group.parts} />
            <MessageContent data-quote-turn-id={group.id}>
              <CollapsibleUserMessage parts={group.parts} />
            </MessageContent>
          </div>
        ) : (
          <MessageContent data-quote-turn-id={group.id}>
            <CompletedTurnContent
              parts={group.parts}
              durationMs={group.duration_ms}
              completed={isResponseComplete}
              currentRound={currentRound}
              roundOpen={roundOpen}
              onRoundOpenChange={onRoundOpenChange}
              foldEpoch={foldEpoch}
            />
          </MessageContent>
        )}
        {group.role === "user" && group.resources.length > 0 ? (
          <UserResourceLinks resources={group.resources} className="self-end" />
        ) : null}
        {group.role === "user" &&
        !editing &&
        branchSwitcher &&
        onSwitchBranch ? (
          <BranchSwitcher
            switcher={branchSwitcher}
            disabled={branchSwitchDisabled}
            switchingBranchId={switchingBranchId}
            onSelectBranch={onSwitchBranch}
            className="self-end"
          />
        ) : null}
      </Message>
      {checks && replyText ? (
        <CheckMarks text={replyText} askedOf={askedOf} />
      ) : null}
      {showStats && group.role === "assistant" && sourceTurns && (
        <ReplyArtifacts
          sourceTurns={sourceTurns}
          isResponseComplete={isResponseComplete}
        />
      )}
      {showStats && group.role === "assistant" && (
        <TurnStats
          usage={group.usage}
          duration_ms={group.duration_ms}
          model={group.model}
          models={group.models}
          previousUserIndex={previousUserIndex}
          isResponseComplete={isResponseComplete}
          // The row shows nothing until the reply is done; joining all of a
          // long reply's prose on every batch while it streams bought nothing.
          copyText={replyText}
          completedAt={group.completed_at}
          forkDisabled={forkDisabled || forkPointUnnamed}
          forkDisabledReason={forkPointUnnamed ? "unnamed" : "busy"}
          onForkFromHere={
            // Gated on a settled turn — forking mid-stream would name a message
            // the agent is still writing.
            //
            // `source_turn_id` first: a turn produced in THIS session is named
            // `live-…`, which the backend cannot resolve against its own parse
            // — sending it forked at the tail and produced a copy of the parent.
            // The post-turn reparse backfills the parser's name; `id` is the
            // right answer only for turns that came from the parser already,
            // and for the newest reply, where the tail IS the fork point.
            onForkFromTurn && isResponseComplete && forkPoint
              ? () => {
                  onForkFromTurn(forkPoint.source_turn_id ?? forkPoint.id)
                }
              : undefined
          }
          onCheck={
            checks && replyText
              ? () =>
                  checks.check({
                    message: replyText,
                    asked: askedOf(),
                    quote: null,
                  })
              : undefined
          }
        />
      )}
    </div>
  )
})

/** The owner's message, as it reads (its composer escaping undone). */
function askedTextOf(group: ResolvedMessageGroup): string | null {
  const text = unescapeComposerText(extractTextFromParts(group.parts)).trim()
  return text || null
}

/** No parts yet: the reply the pending one stands for has said nothing. */
const NO_PARTS: AdaptedContentPart[] = []

/**
 * What stands in the thread between a send and the first thing the agent says:
 * the reply itself, before it has anything in it — its "Working" header and
 * the turning ring under it, where the reply will draw them. So when the reply
 * arrives it takes over in place, its first words appearing between the two
 * (the ring moving down to make room, see `ReplyMotion`), rather than a row of
 * dots giving way to a header a line lower. It fades in a beat after the send,
 * as the sent message settles.
 */
const PendingReply = memo(function PendingReply() {
  return (
    <div className="chat-enter-late">
      <Message from="assistant">
        <MessageContent>
          <CompletedTurnContent parts={NO_PARTS} completed={false} pending />
        </MessageContent>
      </Message>
    </div>
  )
})

/**
 * The live activity row above the composer: the running turn's figures and the
 * "N running" chip — what is live, so a turn that ends with work still running
 * leaves the chip alone on the row. Mounted only while the row is, so a new
 * turn starts from its own.
 */
function LiveActivityBar({
  message,
  runs,
  onStopAsyncTask,
  agentName,
  paused,
}: {
  /** The running turn, `null` when none runs. */
  message: ComponentProps<typeof LiveTurnStats>["message"]
  runs: LiveRunsList
  onStopAsyncTask?: (taskId: string) => Promise<boolean>
  agentName?: string
  paused?: boolean
}) {
  if (!message && runs.count === 0) return <div className="h-8" />
  return (
    <LiveTurnStats
      message={message}
      paused={paused}
      trailing={
        runs.count > 0 ? (
          <LiveRunsChip
            runs={runs}
            interactive
            onStopAsyncTask={onStopAsyncTask}
            agentName={agentName}
          />
        ) : null
      }
    />
  )
}

const AutoScrollOnSend = memo(function AutoScrollOnSend({
  signal,
}: {
  signal: number
}) {
  const { scrollToBottom } = useStickToBottomContext()
  const chatAnimations = useChatAnimationsEnabled()
  const lastSignalRef = useRef(signal)

  useEffect(() => {
    if (signal === lastSignalRef.current) return
    lastSignalRef.current = signal

    const options = chatAnimations
      ? undefined
      : { animation: "instant" as const }
    scrollToBottom(options)
    const rafId = requestAnimationFrame(() => {
      scrollToBottom(options)
    })
    return () => {
      cancelAnimationFrame(rafId)
    }
  }, [scrollToBottom, signal, chatAnimations])

  return null
})

export const MessageListView = memo(function MessageListView({
  conversationId,
  imageRoot,
  agentType,
  availableCommands,
  connStatus,
  isActive = true,
  isVisible = true,
  sendSignal = 0,
  detailLoading = false,
  detailError = null,
  acpLoadError = null,
  hideEmptyState = false,
  onReload,
  onNewSession,
  insightsInSidebar = false,
  userTurnHeader = null,
  userTurnFooter = null,
  onQuoteSelection,
  quoteAnnotations,
  activeQuoteId = null,
  hoveredQuoteId = null,
  onActiveQuoteChange,
  onHoverQuoteChange,
  onSaveQuoteComment,
  onRemoveQuote,
  onActiveQuoteAnchorVisibleChange,
  renderAskComposer,
  checksOpenInDrawer = false,
  onSaveNoteSelection,
  onForkFromTurn,
  onEditUserTurn,
  editMode = "rewind",
  branchSwitchers,
  onSwitchBranch,
  branchSwitchDisabled = false,
  switchingBranchId = null,
  liveRuns = null,
  scrollRestoreKey,
}: MessageListViewProps) {
  const t = useTranslations("Folder.chat.messageList")
  const sharedT = useTranslations("Folder.chat.shared")
  const pageHandoffName = usePageHandoffName()
  // A tab that opened as a draft keeps its virtual (negative) id after the
  // row exists; the backend files a session's rejections under the row's.
  const dbConversationId = useConversationRuntimeStore(
    (s) => s.byConversationId.get(conversationId)?.dbConversationId ?? null
  )
  const turnAgent = useMemo(
    () => ({
      agentType,
      conversationId:
        dbConversationId ?? (conversationId > 0 ? conversationId : null),
    }),
    [agentType, conversationId, dbConversationId]
  )
  // Resolved once for the whole thread rather than per reply: the labels are a
  // property of the agent, not of any one turn.
  const modelLabel = useModelLabels(agentType)
  // Pause runtime store subscriptions while this transcript is off screen
  // (inactive tab, covered workspace route, or minimized window) so background
  // streaming sessions do not re-render hidden DOM trees. Keep feeding the
  // store when this is the active tab and the visible Session Details side
  // panel is displaying its live plan/navigator (e.g. while files are
  // maximized beside the aux panel).
  const hostHidden = useOverlayHostHidden()
  const documentVisible = useDocumentVisible()
  const auxPanel = useOptionalAuxPanelContext()
  // `isOpen` is the user's choice, kept while a full-page route (tasks,
  // automations) collapses the panel; it is only on screen on the
  // conversations route.
  const workbenchRoute = useOptionalWorkbenchRoute()
  const sessionDetailsShowing =
    insightsInSidebar &&
    isActive &&
    auxPanel !== null &&
    auxPanel.isOpen &&
    auxPanel.activeTab === "session_details" &&
    (workbenchRoute === null || workbenchRoute.isConversations)
  const surfaceVisible = documentVisible && isVisible && !hostHidden
  const runtimeLive =
    surfaceVisible || (documentVisible && isVisible && sessionDetailsShowing)

  const { session, timelineTurns } = useVisibleRuntimeSession(
    conversationId,
    runtimeLive
  )
  const liveMessage = session?.liveMessage ?? null
  // A held transcript takes everything that streamed meanwhile in the render
  // that reveals it. Snap the thread down to that growth instead of springing
  // through it on screen (it used to land, and the spring run, out of sight).
  // Released two frames on, after the reveal's own layout and the row
  // measurements that follow it. Idle tabs with no incoming changes skip the
  // snap and the 2-rAF follow-up render completely.
  const [snapState, setSnapState] = useState<{
    wasLive: boolean
    baselineTurns: typeof timelineTurns
    baselineLive: typeof liveMessage
    snap: boolean
  }>(() => ({
    wasLive: runtimeLive,
    baselineTurns: timelineTurns,
    baselineLive: liveMessage,
    snap: false,
  }))
  if (snapState.wasLive && !runtimeLive) {
    setSnapState({
      wasLive: false,
      baselineTurns: timelineTurns,
      baselineLive: liveMessage,
      snap: false,
    })
  } else if (!snapState.wasLive && runtimeLive) {
    const changed =
      timelineTurns !== snapState.baselineTurns ||
      liveMessage !== snapState.baselineLive ||
      connStatus === "prompting"
    setSnapState({
      wasLive: true,
      baselineTurns: timelineTurns,
      baselineLive: liveMessage,
      snap: changed,
    })
  }
  const snapOnReveal = snapState.snap
  useEffect(() => {
    if (!runtimeLive || !snapOnReveal) return
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() =>
        setSnapState((prev) => (prev.snap ? { ...prev, snap: false } : prev))
      )
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [runtimeLive, snapOnReveal])

  // Reverse infinite scroll: older history exists above the loaded window
  // (windowed detail with a non-zero offset). Legacy full responses never
  // report an offset, so the loader row and near-top trigger stay off.
  const detail = session?.detail ?? null
  const imageFolderId = detail?.summary.folder_id
  const storedImageRoot = useAppWorkspaceStore(
    (s) =>
      s.allFolders.find((folder) => folder.id === imageFolderId)?.path ?? null
  )
  const resolvedImageRoot =
    imageRoot === undefined ? storedImageRoot : imageRoot
  // What a bare `/word`·`$word` in a user bubble has to be on to render as a
  // command badge: what the composer's menu offers this agent (or, until its
  // connection advertises, what it last advertised in this folder), so the
  // bubble never claims a command for a path or a word in prose.
  const knownInvocations = useTranscriptKnownInvocations(
    agentType,
    availableCommands,
    resolvedImageRoot
  )
  const hasOlderTurns = isWindowedDetail(detail) && detail.turns_offset > 0
  const loadingOlderTurns = session?.loadingOlderTurns ?? false
  const { loadOlderTurns, loadOlderTurnsThrough, refetchDetail } =
    useConversationRuntimeActions()
  const handleLoadOlder = useCallback(() => {
    loadOlderTurns(conversationId)
  }, [loadOlderTurns, conversationId])

  // The agent ran a turn on its own and the wire content was dropped unrendered
  // (see `pendingOutOfTurnContent`). Offer a re-read rather than doing one on a
  // timer: the transcript's last write races the wire by single-digit
  // milliseconds — the race that got the refetch-on-turn-complete patch
  // reverted, see `completeTurn` in conversation-runtime-store — and a click
  // lands far outside that window. `preserveLive` keeps any turn the user
  // started in the meantime streaming underneath, while `retireLocalTurns`
  // clears pre-click completed `localTurns` now covered by the re-parsed
  // transcript so client-ID and parser-ID copies do not duplicate or scramble
  // order. The flag clears on the response, so the pill doubles as its own
  // progress indicator via `detailLoading`.
  const pendingOutOfTurnContent = session?.pendingOutOfTurnContent ?? false
  const handleLoadOutOfTurnContent = useCallback(() => {
    refetchDetail(conversationId, {
      preserveLive: true,
      retireLocalTurns: true,
    })
  }, [refetchDetail, conversationId])

  const chatAnimations = useChatAnimationsEnabled()
  const shouldUseSmoothResize = !(
    isActive &&
    !detailLoading &&
    timelineTurns.length
  )

  const adapterText = useMemo(
    () => ({
      attachedResources: sharedT("attachedResources"),
      toolCallFailed: sharedT("toolCallFailed"),
      pageHandoffName,
    }),
    [sharedT, pageHandoffName]
  )

  const sessionSyncState = session?.syncState ?? "idle"

  // Per-instance turn adapter: caches per-turn `AdaptedMessage` so unchanged
  // historical turns survive every streaming-token re-render with stable refs.
  const [turnAdapter] = useState<MessageTurnAdapter>(() =>
    createMessageTurnAdapter()
  )

  // Sibling cache mapping each cached `AdaptedMessage` to its derived
  // `ResolvedMessageGroup`, so `HistoricalMessageGroup`'s `memo` can short-
  // circuit on prop reference equality.
  const [groupCache] = useState<WeakMap<AdaptedMessage, ResolvedMessageGroup>>(
    () => new WeakMap()
  )

  // Reuses merged multi-sub-turn assistant items across streaming-batch
  // re-renders — see MergedAssistantRunCacheEntry for the validity contract.
  const [mergedRunCache] = useState<MergedAssistantRunCache>(
    () => new WeakMap()
  )

  const threadState = useMemo(() => {
    const allTurns = timelineTurns.map((item) => item.turn)
    const streamingIndices = new Set<number>()
    const inProgressToolCallIdsByIndex = new Map<number, Set<string>>()
    timelineTurns.forEach((item, i) => {
      if (item.phase === "streaming") streamingIndices.add(i)
      // Not gated on the streaming phase: a PERSISTED turn of a conversation
      // that is still running (viewer without the live stream) also carries
      // in-flight calls, marked by the store from the backend's
      // `in_flight_user_turn_id`. Both phases feed the same adapter knob.
      if (item.inProgressToolCallIds && item.inProgressToolCallIds.size > 0) {
        inProgressToolCallIdsByIndex.set(i, item.inProgressToolCallIds)
      }
    })
    const allAdapted = turnAdapter.adapt(
      allTurns,
      adapterText,
      streamingIndices.size > 0 ? streamingIndices : undefined,
      inProgressToolCallIdsByIndex.size > 0
        ? inProgressToolCallIdsByIndex
        : undefined
    )

    // Collect non-streaming adapted messages for plan extraction
    const nonStreaming = allAdapted.filter(
      (_, index) => timelineTurns[index].phase !== "streaming"
    )

    // Map each adapted message directly to a render item (1:1).
    // Backend group_into_turns() already ensures each turn is a complete unit.
    const groups = allAdapted.map((msg) => {
      let group = groupCache.get(msg)
      if (!group) {
        group = {
          id: msg.id,
          role: msg.role === "tool" ? "assistant" : msg.role,
          parts: msg.content,
          resources: msg.userResources ?? [],
          images: msg.userImages ?? [],
          usage: msg.usage,
          duration_ms: msg.duration_ms,
          model: msg.model,
          completed_at: msg.completed_at,
        }
        groupCache.set(msg, group)
      }
      return group
    })
    const rawItems: ThreadRenderItem[] = groups.map((group, i) => {
      const phase = timelineTurns[i].phase
      // Role and id: the timeline holds one turn per role and id (a streaming
      // turn just promoted into localTurns while the liveMessage is still
      // attached is deduped there, `dedupeTimeline`), and deliberately keeps
      // different-role turns that share one. NO phase: a reply settling into
      // history keeps its id, and a key that changed with the phase would
      // remount the whole reply at the moment it finishes. NO positional
      // index either: paging in older history prepends items, and an
      // index-bearing key would shift every existing row's identity —
      // remounting the whole list and dropping the virtualizer's measurement
      // cache mid-scroll.
      const key = `${group.role}-${group.id}`
      // Hoist a compaction-only turn that ends a run to its own standalone
      // divider item so it renders BETWEEN turns instead of being merged into
      // (and wedged inside) the preceding assistant reply by
      // `mergeConsecutiveAssistantTurns`. One the reply goes on after stays a
      // turn, to be merged into that reply as one of its steps.
      const compaction = hoistedCompaction(groups, i)
      if (compaction !== null) {
        return {
          key,
          kind: "compaction" as const,
          meta: compaction.meta,
          summary: compaction.summary,
          state: compaction.state,
          callId: compaction.callId,
        }
      }
      return {
        key,
        kind: "turn" as const,
        group,
        phase,
        // Persisted does not always mean completed: a passive viewer reads
        // transcript blocks the agent is still writing. The store flags exactly
        // those DB records (`isInFlightRound`); reading the raw
        // `in_flight_user_turn_id` here instead would also catch locally
        // promoted — i.e. finished — replies, which the marker outlives.
        isResponseComplete:
          phase === "persisted" && !timelineTurns[i].isInFlightRound,
        showStats: false,
        isRoleTransition: false,
        previousUserIndex: null,
        previousUserGroup: null,
        isLastAssistantRun: false,
        isThreadTail: false,
        sourceTurns: singletonSourceTurns(allTurns[i]),
      }
    })

    // Collapse consecutive assistant turn render items into a single rendered
    // turn, so a reply split across turns draws as one timeline.
    // Compaction dividers are deduped FIRST: the live and persisted copies of
    // one compaction arrive under different ids, and only one of them should
    // reach the merge.
    const items = mergeConsecutiveAssistantTurns(
      dedupeCompactionItems(rawItems),
      mergedRunCache
    )

    // Compute showStats, isRoleTransition, and previousUserIndex for each turn.
    // previousUserIndex points at the closest preceding user turn (used by the
    // post-stream stats row's "jump to previous user message" button).
    let lastUserIdx: number | null = null
    let lastUserGroup: ResolvedMessageGroup | null = null
    let lastAssistantItem: AssistantTurnItem | null = null
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]
      if (item.kind !== "turn") continue

      // Reset before recomputing: a cached merged item carries last render's
      // values and the conditions below only ever assign `true`.
      item.showStats = false
      item.isRoleTransition = false
      item.previousUserIndex = null
      item.previousUserGroup = null
      item.isLastAssistantRun = false
      item.isThreadTail = false

      // isRoleTransition: role differs from previous turn item
      if (idx > 0) {
        const prev = items[idx - 1]
        if (prev.kind === "turn" && prev.group.role !== item.group.role) {
          item.isRoleTransition = true
        }
      }

      if (item.group.role === "user") {
        lastUserIdx = idx
        lastUserGroup = item.group
      }

      // showStats: only on the last assistant turn before a non-assistant or end
      if (item.group.role === "assistant") {
        lastAssistantItem = item
        item.previousUserGroup = lastUserGroup
        const next = items[idx + 1]
        if (!next || next.kind !== "turn" || next.group.role !== "assistant") {
          item.showStats = true
          item.previousUserIndex = lastUserIdx
        }
      }
    }
    let lastAssistantRunning = false
    if (lastAssistantItem) {
      lastAssistantItem.isLastAssistantRun = true
      lastAssistantRunning = !lastAssistantItem.isResponseComplete
    }
    markThreadTail(items)

    const lastPhase = timelineTurns[timelineTurns.length - 1]?.phase ?? null
    if (
      lastPhase === "optimistic" &&
      (connStatus === "prompting" || sessionSyncState === "awaiting_persist")
    ) {
      items.push({ key: "pending-typing", kind: "typing" })
    }

    return {
      threadItems: items,
      nonStreamingAdapted: nonStreaming,
      // "The agent is replying right now." True for the local stream and for a
      // passive viewer reading a round the backend still flags in-flight, and
      // false the instant the reply settles — see `ReplyFoldState`.
      lastAssistantRunning,
    }
  }, [
    adapterText,
    connStatus,
    sessionSyncState,
    timelineTurns,
    turnAdapter,
    groupCache,
    mergedRunCache,
  ])
  const { threadItems, nonStreamingAdapted, lastAssistantRunning } = threadState
  // Shared by the sidebar navigator, search results and quote links.
  const scrollApiRef = useRef<MessageScrollContextValue | null>(null)
  const searchTarget = useSearchJump({
    conversationId,
    dbId: dbConversationId ?? conversationId,
    ready: Boolean(
      isActive && runtimeLive && detail && !detailLoading && !snapOnReveal
    ),
    offset: detail?.turns_offset ?? 0,
    items: threadItems,
    scrollApiRef,
    loadOlderTurnsThrough,
  })
  // What the virtualized thread draws: the thread, then — while extensions
  // are on, for a saved conversation with something in it — the extensions'
  // timeline items (an empty thread shows them under its empty state,
  // `renderedEmptyState`). Everything else (tail, navigation, checks, jumps)
  // reads `threadItems`, whose indexes this leaves as they are.
  const extensionsShown = useExtensionUiEnabled()
  const extensionTimelineId =
    dbConversationId ?? (conversationId > 0 ? conversationId : null)
  const renderedThreadItems = useMemo<ThreadRenderItem[]>(
    () =>
      extensionsShown && extensionTimelineId !== null && threadItems.length > 0
        ? [
            ...threadItems,
            {
              key: "extension-timeline",
              kind: "extension-timeline",
              conversationId: extensionTimelineId,
            },
          ]
        : threadItems,
    [extensionsShown, extensionTimelineId, threadItems]
  )
  // The extensions' timeline block stays mounted however far the view
  // scrolls from it: mounted again, it would read its items afresh, draw
  // nothing until they came, and boot every frame item over (their state
  // lost).
  const extensionTimelineRendered =
    renderedThreadItems.length > threadItems.length

  // See `ReplyFoldState`. Derived during render rather than in an effect so a
  // send and the fold it causes land in the same commit — an effect would paint
  // one frame of the previous reply still expanded under the new message.
  const [storedFold, setFold] = useState<ReplyFoldState>(() => ({
    signal: sendSignal,
    epoch: 0,
    armed: false,
    running: false,
    runId: null,
    roundOpen: true,
  }))
  const fold = advanceReplyFold(storedFold, {
    sendSignal,
    running: lastAssistantRunning,
    runId: liveMessage?.id ?? null,
  })
  if (fold !== storedFold) setFold(fold)
  const handleRoundOpenChange = useCallback((open: boolean) => {
    setFold((prev) =>
      prev.roundOpen === open ? prev : { ...prev, roundOpen: open }
    )
  }, [])

  const historicalPlanEntries = useMemo(
    () => extractLatestPlanEntriesFromMessages(nonStreamingAdapted),
    [nonStreamingAdapted]
  )
  const historicalPlanKey = useMemo(
    () => buildPlanKey(historicalPlanEntries),
    [historicalPlanEntries]
  )

  // A turn in flight doesn't take the fork affordance away, it greys it out:
  // the host keeps `onForkFromTurn` set for the whole "prompting" window (see
  // its gate in `conversation-detail-panel`), and every reply's footer says
  // "not right now" instead of dropping its button and shifting the icon row.
  const forkBusy = connStatus === "prompting"
  // The conversation's first user message is the one no rewind can reach.
  // Only knowable while the window starts at the top: a paged window's first
  // user turn is not the conversation's.
  const turnsOffset = isWindowedDetail(detail) ? detail.turns_offset : 0
  const firstUserTurnId = useMemo(() => {
    if (!onEditUserTurn) return null
    if (turnsOffset > 0) return null
    return (
      timelineTurns.find((entry) => entry.turn.role === "user")?.turn.id ?? null
    )
  }, [onEditUserTurn, turnsOffset, timelineTurns])

  const userTurnMetaById = useMemo(() => {
    const map = new Map<
      string,
      {
        timelineIndex: number
        userIndex: number | null
        isFirstUserTurn: boolean
        branchSwitcher?: BranchSwitcherInfo
      }
    >()
    let userIndex = 0
    for (let i = 0; i < timelineTurns.length; i += 1) {
      const entry = timelineTurns[i]
      if (entry.turn.role !== "user") continue
      const isFirstUserTurn = turnsOffset === 0 && userIndex === 0
      const branchSwitcher = findBranchSwitcherForTurn(
        branchSwitchers,
        entry.turn,
        userIndex,
        turnsOffset
      )
      map.set(entry.turn.id, {
        timelineIndex: i,
        userIndex: turnsOffset === 0 ? userIndex : null,
        isFirstUserTurn,
        branchSwitcher,
      })
      userIndex += 1
    }
    return map
  }, [timelineTurns, turnsOffset, branchSwitchers])

  const renderThreadItem = useCallback(
    (item: ThreadRenderItem) => {
      switch (item.kind) {
        case "turn": {
          const pt = item.isRoleTransition ? 16 : 0
          const phaseLabel =
            item.group.role === "user" && userTurnHeader
              ? userTurnHeader(item.group)
              : null
          const editTurn =
            item.group.role === "user" && item.sourceTurns?.length
              ? item.sourceTurns[0]
              : undefined
          const userMeta = editTurn
            ? userTurnMetaById.get(editTurn.id)
            : undefined
          const editable =
            editTurn != null && userMeta != null
              ? editMode === "branch"
                ? isBranchEditableUserTurn(
                    timelineTurns,
                    userMeta.timelineIndex,
                    agentType,
                    userMeta.isFirstUserTurn
                  )
                : editMode === "rewind"
                  ? isEditableUserTurn(editTurn, firstUserTurnId)
                  : false
              : false
          return (
            <div
              style={pt > 0 ? { paddingTop: pt } : undefined}
              className={
                searchTarget === item.key
                  ? "rounded-lg bg-amber-500/10 ring-1 ring-inset ring-amber-500/40"
                  : undefined
              }
            >
              {phaseLabel ? (
                <div className="flex items-center gap-2 px-1 pb-3 pt-1">
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span className="shrink-0 rounded-4xl border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground">
                    {phaseLabel}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : null}
              <HistoricalMessageGroup
                group={item.group}
                dimmed={item.phase === "optimistic"}
                showStats={item.showStats}
                previousUserIndex={item.previousUserIndex}
                isResponseComplete={item.isResponseComplete}
                sourceTurns={item.sourceTurns}
                currentRound={item.isLastAssistantRun && fold.armed}
                roundOpen={fold.roundOpen}
                onRoundOpenChange={handleRoundOpenChange}
                foldEpoch={fold.epoch}
                onForkFromTurn={onForkFromTurn}
                forkDisabled={forkBusy}
                isThreadTail={item.isThreadTail}
                previousUserGroup={item.previousUserGroup}
                checkKey={item.key}
                onEditUserTurn={onEditUserTurn}
                editable={editable}
                editDisabled={forkBusy}
                editMode={editMode}
                persistedConversationId={turnAgent.conversationId}
                editUserIndex={userMeta?.userIndex ?? null}
                branchSwitcher={userMeta?.branchSwitcher}
                onSwitchBranch={onSwitchBranch}
                branchSwitchDisabled={branchSwitchDisabled}
                switchingBranchId={switchingBranchId}
              />
              {item.group.role === "user" && userTurnFooter
                ? userTurnFooter(item.group)
                : null}
            </div>
          )
        }
        case "typing":
          // Where the reply will be: under the sent message, as far down as
          // a reply after a message is (`isRoleTransition`).
          return (
            <div style={{ paddingTop: 16 }}>
              <PendingReply />
            </div>
          )
        case "compaction":
          // Chrome-less centered divider between turns (no avatar / stats footer).
          return (
            <div className="px-1 py-2">
              <ContextCompactionCard
                state={item.state}
                meta={item.meta}
                summary={item.summary}
              />
            </div>
          )
        case "extension-timeline":
          return <ExtensionTimelineItems conversationId={item.conversationId} />
        default:
          return null
      }
    },
    [
      searchTarget,
      userTurnHeader,
      userTurnFooter,
      fold.armed,
      fold.roundOpen,
      fold.epoch,
      handleRoundOpenChange,
      onForkFromTurn,
      forkBusy,
      onEditUserTurn,
      editMode,
      timelineTurns,
      agentType,
      firstUserTurnId,
      userTurnMetaById,
      turnAgent.conversationId,
      onSwitchBranch,
      branchSwitchDisabled,
      switchingBranchId,
    ]
  )

  const emptyState = useMemo(
    () =>
      hideEmptyState ? null : (
        <div className="px-4 py-12 text-center">
          <p className="text-muted-foreground text-sm">
            {t("emptyConversation")}
          </p>
        </div>
      ),
    [hideEmptyState, t]
  )
  const renderedEmptyState = useMemo(
    () =>
      extensionsShown && extensionTimelineId !== null ? (
        <>
          {emptyState}
          <ExtensionTimelineItems conversationId={extensionTimelineId} />
        </>
      ) : (
        emptyState
      ),
    [emptyState, extensionsShown, extensionTimelineId]
  )

  // Namespaced with `plan-` so this key can never equal `subAgentOverlayKey`
  // below: the two overlays are siblings in one container, and both fall back
  // to a per-conversation string when there's no live message / assistant reply
  // yet (the state a freshly-opened sub-agent dialog starts in). Without
  // disjoint namespaces those fallbacks collide → React "two children with the
  // same key".
  const agentPlanOverlayKey =
    liveMessage?.id != null
      ? `plan-${liveMessage.id}`
      : `plan-history-${conversationId}`

  // Native ACP sub-agents started in the LAST agent reply. Scan the merged
  // timeline backward for the most recent assistant turn (the live streaming
  // turn is merged in too) and pull its native sub-agent items.
  const backgroundTasks = liveRuns?.backgroundTasks ?? EMPTY_BACKGROUND_TASKS
  const runningBackgroundAgents = useMemo<ReadonlySet<string>>(
    () =>
      new Set(
        backgroundTasks.flatMap((task) =>
          task.kind === "agent" && task.tool_use_id ? [task.tool_use_id] : []
        )
      ),
    [backgroundTasks]
  )
  const lastAssistantGroup = useMemo(() => {
    let group: ResolvedMessageGroup | null = null
    for (let i = threadItems.length - 1; i >= 0; i -= 1) {
      const item = threadItems[i]
      if (item.kind === "turn" && item.group.role === "assistant") {
        group = item.group
        break
      }
    }
    return group
  }, [threadItems])
  const lastAssistantSubAgents = useMemo(
    () =>
      lastAssistantGroup
        ? groupSubAgents(lastAssistantGroup, agentType, runningBackgroundAgents)
        : EMPTY_SUB_AGENT_ITEMS,
    [lastAssistantGroup, agentType, runningBackgroundAgents]
  )
  const subAgentOverlayKey = lastAssistantGroup
    ? `subagents-${lastAssistantGroup.id}`
    : `subagents-history-${conversationId}`

  // Which status row of the thread speaks for each delegated task: only that
  // one reaches the live sub-agent and carries the decision it is parked on,
  // however many cards the agent's re-polls left. The indexer keeps its last
  // result while no task's newest row changes, so a streaming batch that
  // leaves them alone re-renders no row through the context.
  const [indexDelegationStatus] = useState(() =>
    createDelegationStatusIndexer()
  )
  const delegationStatusIndex = useMemo(
    () => indexDelegationStatus(threadDelegationStatusTasks(threadItems)),
    [indexDelegationStatus, threadItems]
  )

  // --- Message navigator ------------------------------------------------------
  // The per-message rows are computed only while the side panel shows them:
  // grouping them parses every turn's diffs.
  const navDemanded = useTranscriptNavDemanded(
    conversationId,
    insightsInSidebar
  )

  // Positioning box for the text-selection bubble. It is the transcript's outer
  // (non-scrolling) frame, so the bubble is clipped to the message area and
  // never overlaps the composer or the tab strip.
  const selectionBoxRef = useRef<HTMLDivElement | null>(null)
  // The thread as last rendered, for a selection checked as a sentence of
  // its reply (10.3): read at the click, not on every render.
  const threadItemsRef = useRef(threadItems)
  useEffect(() => {
    threadItemsRef.current = threadItems
  }, [threadItems])
  const resolveCheck = useCallback(
    (key: string): Omit<CheckAsk, "quote"> | null => {
      const item = threadItemsRef.current.find((i) => i.key === key)
      if (
        !item ||
        item.kind !== "turn" ||
        item.group.role !== "assistant" ||
        !item.isResponseComplete
      ) {
        return null
      }
      const message = extractTextFromParts(item.group.parts)
      if (!message.trim()) return null
      return {
        message,
        asked: item.previousUserGroup
          ? askedTextOf(item.previousUserGroup)
          : null,
      }
    },
    []
  )

  const handleTranscriptCopy = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || !event.clipboardData) return
      const target = event.target
      if (
        target instanceof Element &&
        target.closest("input, textarea, [contenteditable='true']")
      ) {
        return
      }
      const container = selectionBoxRef.current
      if (!container) return
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return
      }
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) return
      const katexText = extractKatexSelectionText(range)
      if (katexText == null) return
      event.clipboardData.setData("text/plain", katexText)
      event.preventDefault()
    },
    []
  )

  // The loaded user messages: how many, and where each renders. Cheap — no
  // diff parsing — so the message count and the jumps can use it while
  // streaming.
  const loadedUserMessages = useMemo(() => {
    const threadIndexByTurnId = new Map<string, number>()
    let count = 0
    if (!insightsInSidebar) return { count, threadIndexByTurnId }
    for (let i = 0; i < threadItems.length; i++) {
      const item = threadItems[i]
      if (item.kind === "turn" && item.group.role === "user") {
        count += 1
        threadIndexByTurnId.set(item.group.id, i)
      }
    }
    return { count, threadIndexByTurnId }
  }, [insightsInSidebar, threadItems])

  // A long conversation is loaded a window at a time (reverse infinite
  // scroll), but the navigator covers all of it: the window reports how many
  // user messages lie above it, and their outline is fetched while the rows
  // are shown. A server that doesn't report the count predates the outline
  // too; the navigator then covers the loaded window only.
  const windowedDetail = isWindowedDetail(detail) ? detail : null
  const earlierUserCount = insightsInSidebar
    ? (windowedDetail?.user_turns_before_offset ?? 0)
    : 0
  const userMessageCount = earlierUserCount + loadedUserMessages.count

  const earlierOutline = useConversationOutline({
    fetchId: session?.dbConversationId ?? conversationId,
    offset: windowedDetail?.turns_offset ?? 0,
    prefixHash: windowedDetail?.prefix_hash ?? null,
    enabled: (navDemanded || sessionDetailsShowing) && earlierUserCount > 0,
  })
  const earlierOutlineState = earlierOutline.state

  // The sub-agents each loaded message's round ran (delegations, standalone
  // sessions, inline runs, workflows). Computed whenever this transcript
  // publishes sidebar insights so the Session Details "Sub-agents" section is
  // populated even while the message navigator itself is collapsed.
  const loadedSubAgents = useMemo(
    () =>
      insightsInSidebar
        ? extractMessageSubAgents(
            threadItems,
            agentType,
            runningBackgroundAgents
          )
        : undefined,
    [insightsInSidebar, threadItems, agentType, runningBackgroundAgents]
  )

  const conversationSubAgents = useMemo<readonly SessionSubAgentItem[]>(() => {
    if (!insightsInSidebar) return EMPTY_SUB_AGENT_ITEMS
    const loadedAll = loadedSubAgents?.all ?? EMPTY_SUB_AGENT_ITEMS
    const earlierAll =
      earlierOutlineState.status === "ready"
        ? indexOutlineSubAgents(earlierOutlineState.turns, agentType)
        : EMPTY_SUB_AGENT_ITEMS
    if (earlierAll.length === 0) return loadedAll
    if (loadedAll.length === 0) return mergeConversationSubAgents(earlierAll)
    return mergeConversationSubAgents([...earlierAll, ...loadedAll])
  }, [insightsInSidebar, loadedSubAgents, earlierOutlineState, agentType])

  // One entry per user message — including ones with no edits (placeholders).
  // Computed lazily: only while the side panel shows the rows, since grouping
  // parses every turn's diffs. Otherwise it stays EMPTY, keeping the streaming
  // hot path free of diff parsing. Thread indices are recomputed with the
  // items on every prepend, so the jump targets never go stale.
  const navEntries = useMemo<MessageNavEntry[]>(() => {
    if (!navDemanded) return EMPTY_NAV_ENTRIES
    const entries = buildMessageNavEntries({
      earlierTurns:
        earlierOutlineState.status === "ready"
          ? earlierOutlineState.turns
          : null,
      earlierUserCount,
      loadedTurns: timelineTurns.map((item) => item.turn),
      threadIndexByTurnId: loadedUserMessages.threadIndexByTurnId,
      loadedSubAgents,
      agentType,
    })
    return entries.length > 0 ? entries : EMPTY_NAV_ENTRIES
  }, [
    navDemanded,
    earlierOutlineState,
    earlierUserCount,
    timelineTurns,
    loadedUserMessages,
    loadedSubAgents,
    agentType,
  ])

  // The message the transcript is showing, which the navigator highlights:
  // the one at the top of the viewport (or the one whose reply is there), or
  // the latest once the view is at the end. Tracked only while the rows are
  // shown — the list reports its top row only to a listener.
  const [viewportTop, setViewportTop] = useState<ViewportTop | null>(null)
  // Forgotten once nobody shows the rows, so showing them again never starts
  // from where the view was back then.
  if (!navDemanded && viewportTop !== null) setViewportTop(null)
  // The last message the outline lists: the one whose replies the loaded
  // window starts with, when it starts inside a round.
  const earlierRoundTurnId = useMemo(() => {
    if (earlierOutlineState.status !== "ready") return null
    const { turns } = earlierOutlineState
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "user") return turns[i].id
    }
    return null
  }, [earlierOutlineState])
  const currentNavTurnId = useMemo(
    () =>
      navDemanded && viewportTop != null
        ? currentNavTurnIdAt(threadItems, viewportTop, earlierRoundTurnId)
        : null,
    [navDemanded, viewportTop, threadItems, earlierRoundTurnId]
  )

  const navJump = useMessageNavJump({
    conversationId,
    threadIndexByTurnId: loadedUserMessages.threadIndexByTurnId,
    scrollApiRef,
    smooth: chatAnimations,
    loadOlderTurnsThrough,
    held: !runtimeLive,
  })

  // --- Session Details side panel ---------------------------------------------
  // The plan it shows: the live reply's latest plan block while it has one,
  // else the latest plan in the history (the inline overlay resolves the same
  // pair itself).
  const livePlanEntries = useMemo(
    () =>
      insightsInSidebar
        ? getLatestPlanEntries(liveMessage ?? null)
        : EMPTY_PLAN_ENTRIES,
    [insightsInSidebar, liveMessage]
  )
  const sidebarPlanEntries =
    livePlanEntries.length > 0 ? livePlanEntries : historicalPlanEntries
  const insightsActions = useMemo<TranscriptInsightsActions>(
    () => ({
      selectNavEntry: navJump.select,
      revealTurn: navJump.revealTurn,
      retryEarlierNav: earlierOutline.retry,
    }),
    [navJump.select, navJump.revealTurn, earlierOutline.retry]
  )
  const navEarlier =
    earlierOutlineState.status === "loading" ||
    earlierOutlineState.status === "error"
      ? earlierOutlineState.status
      : null
  const navRevealingTurnId = navJump.revealingTurnId
  const replyStreaming = connStatus === "prompting"
  // The round the agent is on, which the navigator lists first while it runs:
  // from the send (the prompt is in, no word back yet) to the reply settling,
  // for a passive viewer too. Its message is the last user turn — a walk back
  // from the end, cheap enough for every batch; the store keeps the value
  // while it is unchanged.
  const roundRunning = replyStreaming || lastAssistantRunning
  const runningUserTurn = useMemo(() => {
    if (!insightsInSidebar || !roundRunning) return null
    for (let i = timelineTurns.length - 1; i >= 0; i--) {
      const turn = timelineTurns[i].turn
      if (turn.role === "user") return turn
    }
    return null
  }, [insightsInSidebar, roundRunning, timelineTurns])
  const runningRound = useMemo<TranscriptRunningRound | null>(
    () => (runningUserTurn ? { turnId: runningUserTurn.id } : null),
    [runningUserTurn]
  )
  const loadedTranscriptSwarm = useMemo(() => {
    if (!insightsInSidebar || agentType !== "antigravity") return null
    let acc = null as ReturnType<typeof extractTranscriptSwarmEntries>
    for (const item of threadItems) {
      if (item.kind !== "turn" || item.group.role !== "assistant") continue
      const next = extractTranscriptSwarmEntries(item.group.parts)
      if (next) acc = mergeTranscriptSwarmSummaries(acc, next)
    }
    return acc
  }, [insightsInSidebar, agentType, threadItems])
  const earlierTranscriptSwarm = useMemo(() => {
    if (
      !insightsInSidebar ||
      agentType !== "antigravity" ||
      earlierOutlineState.status !== "ready"
    ) {
      return null
    }
    return extractOutlineSwarmEntries(earlierOutlineState.turns)
  }, [insightsInSidebar, agentType, earlierOutlineState])
  const conversationTranscriptSwarm = useMemo(
    () =>
      agentType === "antigravity"
        ? mergeTranscriptSwarmSummaries(
            earlierTranscriptSwarm,
            loadedTranscriptSwarm
          )
        : undefined,
    [agentType, earlierTranscriptSwarm, loadedTranscriptSwarm]
  )
  const transcriptInsights = useMemo<TranscriptInsights | null>(
    () =>
      insightsInSidebar
        ? {
            nav: {
              count: userMessageCount,
              entries: navEntries,
              earlier: navEarlier,
              revealingTurnId: navRevealingTurnId,
              currentTurnId: currentNavTurnId,
              running: runningRound,
            },
            plan: { entries: sidebarPlanEntries, streaming: replyStreaming },
            subAgents: conversationSubAgents,
            ...(agentType === "antigravity"
              ? { swarm: conversationTranscriptSwarm ?? null }
              : {}),
            actions: insightsActions,
          }
        : null,
    [
      insightsInSidebar,
      userMessageCount,
      navEntries,
      navEarlier,
      navRevealingTurnId,
      currentNavTurnId,
      runningRound,
      sidebarPlanEntries,
      replyStreaming,
      conversationSubAgents,
      agentType,
      conversationTranscriptSwarm,
      insightsActions,
    ]
  )
  // Published after every change; the store keeps whatever didn't change, so
  // a batch that moves none of it wakes no reader.
  const insightsOwner = useId()
  useEffect(() => {
    if (transcriptInsights == null) return
    publishTranscriptInsights(conversationId, insightsOwner, transcriptInsights)
  }, [conversationId, insightsOwner, transcriptInsights])
  useEffect(() => {
    if (!insightsInSidebar) return
    return () => retractTranscriptInsights(conversationId, insightsOwner)
  }, [insightsInSidebar, conversationId, insightsOwner])

  // --- The live activity row ------------------------------------------------
  const turnLive = liveMessage !== null && connStatus === "prompting"
  // The streaming reply's sub-agents still at work. Only while the turn runs:
  // a foreground sub-agent blocks its turn, and a reply that ended keeps its
  // frozen calls (a background one is the producer's to report, below).
  const foregroundAgents = useMemo(() => {
    if (!turnLive) return EMPTY_AGENT_CALLS
    const out: AdaptedToolCallPart[] = []
    for (const item of threadItems) {
      if (
        item.kind === "turn" &&
        item.phase === "streaming" &&
        item.group.role === "assistant"
      ) {
        out.push(...runningSubAgentCalls(item.group.parts))
      }
    }
    return out.length > 0 ? out : EMPTY_AGENT_CALLS
  }, [turnLive, threadItems])
  const delegation = useOptionalDelegation()
  const runsConnectionId = liveRuns?.connectionId ?? null
  const delegationBindings = useMemo(
    () =>
      delegation && runsConnectionId
        ? delegation.bindingsForParent(runsConnectionId)
        : EMPTY_BINDINGS,
    [delegation, runsConnectionId]
  )
  // A background sub-agent's row takes its title from its launch card. The
  // thread is only searched while there is one, so the list is not rebuilt on
  // every streaming batch for nothing.
  const cardThread = backgroundTasks.some((task) => task.kind === "agent")
    ? threadItems
    : null
  const liveRunList = useMemo<LiveRunsList>(
    () =>
      collectLiveRuns({
        asyncTasks: liveRuns?.asyncTasks ?? EMPTY_ASYNC_TASKS,
        foregroundAgents,
        backgroundTasks,
        nativeShellTasks: agentType === "antigravity",
        findLaunchCard: (toolCallId) => {
          if (!cardThread) return null
          for (let i = cardThread.length - 1; i >= 0; i -= 1) {
            const item = cardThread[i]
            if (item.kind !== "turn" || item.group.role !== "assistant")
              continue
            const part = subAgentCallsById(item.group.parts).get(toolCallId)
            if (part) return part
          }
          return null
        },
        delegatedChildren: liveRuns?.delegatedChildren ?? EMPTY_IDS,
        delegationBindings,
      }),
    [
      agentType,
      liveRuns?.asyncTasks,
      liveRuns?.delegatedChildren,
      foregroundAgents,
      backgroundTasks,
      cardThread,
      delegationBindings,
    ]
  )
  const activityShown = turnLive || liveRunList.count > 0
  // Slides in over the composer as a turn starts or work starts running past
  // one, so the transcript above eases up instead of jumping. Goes at once
  // when neither is left, in the same commit the composer turns idle: a slide
  // shut is drawn and timed on the main thread, so whatever stalls that thread
  // as a turn ends left the row and its figures up over a composer that had
  // already finished. Drawn under the loading and load-error states too:
  // what runs is the connection's, not the transcript's, and its stop must not
  // wait on the history loading.
  const activityRow = (
    <SlideSlot className="shrink-0" show={activityShown} closeAtOnce>
      <LiveActivityBar
        message={turnLive ? liveMessage : null}
        runs={liveRunList}
        onStopAsyncTask={liveRuns?.onStopAsyncTask}
        agentName={liveRuns?.agentName}
        paused={!surfaceVisible}
      />
    </SlideSlot>
  )

  const hasRenderableContent = threadItems.length > 0 || Boolean(liveMessage)
  const waitingForContent = detailLoading && !hasRenderableContent
  // Let virtua measure the scrollport while the first page is in flight.
  // Background tabs and unsaved drafts have no viewport to prepare.
  const preparing =
    waitingForContent &&
    surfaceVisible &&
    (conversationId > 0 || dbConversationId != null)
  const loadingIndicator = waitingForContent ? (
    <div
      role="status"
      className="flex items-center gap-2 text-sm text-muted-foreground"
    >
      <span aria-hidden="true" className="inline-flex animate-spin">
        <Loader2 className="h-4 w-4" />
      </span>
      <span>{t("loading")}</span>
    </div>
  ) : null

  if (waitingForContent && !preparing) {
    return (
      <SessionViewerHost conversationId={conversationId}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex min-h-0 flex-1 items-center justify-center">
            {loadingIndicator}
          </div>
          {activityRow}
        </div>
      </SessionViewerHost>
    )
  }

  // An ACP load failure replaces content only when there is nothing to show
  // (e.g. the DB detail also failed). When the local DB has the conversation,
  // keep the transcript visible — the failure is not silent: the detail panel
  // renders the load error as a banner in the composer area (with Reload /
  // New session actions), so the user still learns that a follow-up message
  // can't extend this thread.
  const blockingLoadError = hasRenderableContent ? null : (acpLoadError ?? null)
  const fallbackLoadError =
    detailError && !hasRenderableContent ? detailError : null
  const renderedLoadError = blockingLoadError ?? fallbackLoadError
  if (renderedLoadError && !preparing) {
    const showActions = Boolean(onReload || onNewSession)
    const reloading = detailLoading
    return (
      <SessionViewerHost conversationId={conversationId}>
        <div className="flex h-full min-h-0 flex-col">
          <div
            role="alert"
            className="flex min-h-0 flex-1 items-center justify-center p-6"
          >
            <div className="flex max-w-md flex-col items-center gap-4 text-center">
              <AlertCircle
                aria-hidden="true"
                className="h-8 w-8 text-destructive"
              />
              <div className="space-y-1">
                <h3 className="text-sm font-medium">{t("errorTitle")}</h3>
                <p className="text-sm text-muted-foreground break-words">
                  {renderedLoadError}
                </p>
              </div>
              {showActions && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {onReload && (
                    <Button
                      size="sm"
                      onClick={onReload}
                      disabled={reloading}
                      aria-busy={reloading}
                    >
                      {reloading ? (
                        <span
                          aria-hidden="true"
                          className="me-1.5 inline-flex animate-spin"
                        >
                          <Loader2 className="h-4 w-4" />
                        </span>
                      ) : (
                        <RefreshCw
                          aria-hidden="true"
                          className="me-1.5 h-4 w-4"
                        />
                      )}
                      {t("errorActionReload")}
                    </Button>
                  )}
                  {onNewSession && (
                    <Button size="sm" variant="outline" onClick={onNewSession}>
                      <Plus aria-hidden="true" className="me-1.5 h-4 w-4" />
                      {t("errorActionNewSession")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
          {activityRow}
        </div>
      </SessionViewerHost>
    )
  }

  const thread = (
    // The "查看会话" drawers are hosted HERE, not in the cards that offer them:
    // those live in virtua's rows and take their drawer down with them when
    // they scroll out of the buffer. This is the nearest ancestor that owns
    // the virtualizer instead of sitting inside it — and it covers the
    // inline SubAgentOverlay's rows too. (The Session Details side panel's
    // sub-agent rows sit in another tree and bring their own host.)
    <SessionViewerHost conversationId={conversationId}>
      <div
        ref={selectionBoxRef}
        onCopy={handleTranscriptCopy}
        className="chat-motion-scope relative flex h-full min-h-0 flex-col"
      >
        {/* A query container: the rows' `chat-row-w` sizes the column
            against this, the transcript's full width. */}
        <MessageThread
          key={conversationId}
          className="@container flex-1 min-h-0"
          isVisible={isVisible}
          resize={
            !chatAnimations || snapOnReveal
              ? "instant"
              : shouldUseSmoothResize
                ? "smooth"
                : undefined
          }
        >
          {!preparing && <AutoScrollOnSend signal={sendSignal} />}
          <VirtualizedMessageThread
            preparing={preparing}
            items={renderedThreadItems}
            getItemKey={getThreadItemKey}
            renderItem={renderThreadItem}
            emptyState={renderedEmptyState}
            scrollApiRef={scrollApiRef}
            hasOlder={!preparing && hasOlderTurns}
            isLoadingOlder={loadingOlderTurns}
            onLoadOlder={handleLoadOlder}
            loadOlderLabel={t("loadEarlier")}
            loadingOlderLabel={t("loadingEarlier")}
            prependEpoch={session?.olderTurnsPrependEpoch ?? 0}
            prependScopeKey={conversationId}
            onViewportTopChange={
              !preparing && navDemanded ? setViewportTop : undefined
            }
            keepLastMounted={extensionTimelineRendered}
            isVisible={isVisible}
            scrollRestoreKey={scrollRestoreKey}
          />
          {/* Stacked, not overlapping: both pin to the thread's bottom centre,
          so the scroll button steps up while the pill is showing. */}
          {preparing ? (
            // Keep the loading indicator outside the measured content. The
            // first real rows must still trigger the initial instant scroll.
            <div className="absolute inset-0 flex items-center justify-center">
              {loadingIndicator}
            </div>
          ) : (
            <MessageThreadScrollButton
              className={pendingOutOfTurnContent ? "bottom-16" : undefined}
            />
          )}
          {!preparing && pendingOutOfTurnContent && (
            <Button
              className="absolute bottom-4 left-[50%] translate-x-[-50%] gap-1.5 rounded-4xl bg-background/90 shadow-sm hover:bg-muted/90"
              disabled={detailLoading}
              onClick={handleLoadOutOfTurnContent}
              size="sm"
              type="button"
              variant="outline"
            >
              {detailLoading ? (
                <span aria-hidden="true" className="inline-flex animate-spin">
                  <Loader2 className="size-3.5" />
                </span>
              ) : (
                <RefreshCw className="size-3.5" />
              )}
              {t("loadBackgroundActivity")}
            </Button>
          )}
        </MessageThread>
        {activityRow}
        {/* Overlay stack pinned to the inline-start edge (top-left in LTR,
        top-right in RTL) — only where the plan and sub-agents have no side
        panel to go to (see `insightsInSidebar`). A flex column keeps the order
        stable regardless of each panel's expand/collapse height: the plan
        panel first, then the sub-agent panel. Empty panels render null and
        collapse out. Positioning lives here (not in the child overlays); the
        chips are "bullets" — flat on the start side (flush to the pinned
        edge), rounded on the end side — that expand toward the inline-end on
        hover. Logical `start-0` + `items-start` keep the anchor and the bullet
        on the same side, so the whole stack mirrors cleanly in RTL. */}
        {!preparing && !insightsInSidebar && (
          <div className="pointer-events-none absolute start-0 top-4 z-20 flex max-w-[min(22rem,calc(100%-2rem))] flex-col items-start gap-2">
            <AgentPlanOverlay
              key={agentPlanOverlayKey}
              message={liveMessage ?? null}
              entries={historicalPlanEntries}
              planKey={historicalPlanKey}
              defaultExpanded={false}
              isStreaming={connStatus === "prompting"}
            />
            <SubAgentOverlay
              key={subAgentOverlayKey}
              subAgents={lastAssistantSubAgents}
              overlayKey={subAgentOverlayKey}
            />
          </div>
        )}
        {!preparing &&
        quoteAnnotations &&
        quoteAnnotations.length > 0 &&
        onActiveQuoteChange &&
        onSaveQuoteComment &&
        onRemoveQuote ? (
          <TranscriptQuoteAnnotationsWithScroll
            containerRef={selectionBoxRef}
            scrollApiRef={scrollApiRef}
            threadItemsRef={threadItemsRef}
            isVisible={isVisible}
            quotes={quoteAnnotations}
            activeQuoteId={activeQuoteId}
            hoveredQuoteId={hoveredQuoteId}
            onActiveQuoteChange={onActiveQuoteChange}
            onHoverQuoteChange={onHoverQuoteChange}
            onSaveComment={onSaveQuoteComment}
            onRemoveQuote={onRemoveQuote}
            onActiveAnchorVisibleChange={onActiveQuoteAnchorVisibleChange}
          />
        ) : null}
        {!preparing && (
          <CheckableSelectionBubble
            containerRef={selectionBoxRef}
            isVisible={isVisible}
            onQuote={onQuoteSelection}
            renderAskComposer={renderAskComposer}
            onSaveAsNote={onSaveNoteSelection}
            resolveCheck={resolveCheck}
          />
        )}
      </div>
    </SessionViewerHost>
  )

  return (
    <MarkdownImageProvider rootPath={resolvedImageRoot}>
      <ModelLabelProvider value={modelLabel}>
        <DelegationStatusIndexProvider value={delegationStatusIndex}>
          <MessageChecksProvider
            conversationId={conversationId}
            openInDrawer={checksOpenInDrawer}
            enabled={!preparing}
          >
            <RunningBackgroundAgentsProvider value={runningBackgroundAgents}>
              <TurnAgentProvider value={turnAgent}>
                <KnownInvocationsProvider value={knownInvocations}>
                  <ExtensionSurfaceVisibleProvider visible={surfaceVisible}>
                    {thread}
                  </ExtensionSurfaceVisibleProvider>
                </KnownInvocationsProvider>
              </TurnAgentProvider>
            </RunningBackgroundAgentsProvider>
          </MessageChecksProvider>
        </DelegationStatusIndexProvider>
      </ModelLabelProvider>
    </MarkdownImageProvider>
  )
})

MessageListView.displayName = "MessageListView"

/** The selection bubble, with "Check" for a sentence of a reply where the
 *  conversation's checks are offered (10.3). */
function CheckableSelectionBubble({
  resolveCheck,
  ...props
}: ComponentProps<typeof SelectionActionBubble> & {
  resolveCheck: (key: string) => Omit<CheckAsk, "quote"> | null
}) {
  const checks = useMessageChecks()
  const check = checks?.check
  const onCheck = useMemo(
    () =>
      check
        ? (text: string, from: Element) => {
            const key = from.getAttribute("data-check-key")
            const ask = key ? resolveCheck(key) : null
            if (ask) check({ ...ask, quote: text })
          }
        : undefined,
    [check, resolveCheck]
  )
  return <SelectionActionBubble {...props} onCheck={onCheck} />
}

function TranscriptQuoteAnnotationsWithScroll({
  scrollApiRef,
  threadItemsRef,
  ...props
}: ComponentProps<typeof TranscriptQuoteAnnotations> & {
  scrollApiRef: RefObject<MessageScrollContextValue | null>
  threadItemsRef: RefObject<ThreadRenderItem[]>
}) {
  const { activeQuoteId, quotes, containerRef } = props

  useEffect(() => {
    if (!activeQuoteId) return
    const item = quotes.find((q) => q.id === activeQuoteId)
    const anchor = item?.anchor
    if (!anchor) return
    const container = containerRef.current
    if (container) {
      const range = resolveQuoteSelectionAnchor(anchor, container)
      if (range && typeof range.getBoundingClientRect === "function") {
        const rect = range.getBoundingClientRect()
        const box = container.getBoundingClientRect()
        if (
          (rect.width > 0 || rect.height > 0) &&
          rect.bottom >= box.top + 8 &&
          rect.top <= box.bottom - 8
        ) {
          return
        }
      }
    }
    const idx = threadItemsRef.current.findIndex(
      (entry) => entry.kind === "turn" && entry.group.id === anchor.turnId
    )
    if (idx >= 0) {
      scrollApiRef.current?.scrollToIndex(idx, { align: "center" })
    }
  }, [activeQuoteId, containerRef, quotes, scrollApiRef, threadItemsRef])

  return <TranscriptQuoteAnnotations {...props} />
}
