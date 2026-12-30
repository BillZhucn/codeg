"use client"

import { memo, useRef, type ComponentType } from "react"
import {
  ChevronDown,
  CircleHelp,
  CirclePause,
  ClipboardList,
  Clock,
  Folder,
  GitFork,
  Hourglass,
  Loader2,
  MessageCircle,
  MessageCircleQuestionMark,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { useIdentityAssistant } from "@/components/message/delegation-identity"
import { BotAvatar } from "@/components/personal-agent/bot-avatar"
import { useLongPressToOpenMenu } from "@/hooks/use-long-press-to-open-menu"
import type { AttentionKind } from "@/lib/conversation-attention"
import { waitsForBackgroundWork } from "@/lib/background-work"
import {
  conversationOutcome,
  type ConversationOutcome,
} from "@/lib/conversation-outcome"
import { formatConversationTitle } from "@/lib/conversation-title"
import { isUnread } from "@/lib/conversation-read"
import {
  folderTitleTintVars,
  normalizeFolderThemeColor,
} from "@/lib/theme-presets"
import type {
  AgentType,
  ConversationKind,
  DbConversationSummary,
  FolderDetail,
  InboxItem,
} from "@/lib/types"
import { resetClock } from "@/lib/usage-limits/format"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useInboxStore } from "@/stores/inbox-store"

import { useSharedNow } from "../use-shared-now"
import { formatRowDuration, formatRowTime } from "./row-time"

/** What waits on the owner, as a row says it. */
export type RowBlockKind =
  | "permission"
  | "question"
  | "plan"
  /** What to go on with: its source can't be used. */
  | "source"
  | "other"

type UnfinishedKind = Extract<
  ConversationOutcome,
  "failed" | "interrupted" | "stopped"
>

/** Where a row's conversation is, as its avatar's badge and its time say. */
export type RowState =
  | { kind: "needs"; block: RowBlockKind; since: number | null }
  | { kind: "running"; since: number | null }
  /** Its turn has ended, and sub-agents it started still work. */
  | { kind: "background" }
  /** Stopped, and goes on by itself then. */
  | { kind: "waiting"; until: number }
  /** Its turn ended without finishing (see `conversationOutcome`). */
  | { kind: UnfinishedKind }
  | { kind: "idle" }

/** Maximum nesting depth rendered for sub-sessions on mobile. */
export const MAX_MOBILE_SUBSESSION_DEPTH = 4

/** Visual indent cap so deeply nested rows stay readable on narrow screens. */
const MAX_VISUAL_DEPTH = 3

/** One row of a phone conversation list: the conversation as the list knows
 *  it, and its inbox entry when it has one (what it waits on, runs, ended). */
export interface ConversationRowData {
  id: number
  folderId: number
  agentType: AgentType
  title: string | null
  isChat: boolean
  branch: string | null
  state: RowState
  unread: boolean
  /** When it last moved: the wait began, the turn ended, the last update. */
  at: number | null
  /** When its latest turn ended: what "mark read" reports as seen. */
  turnEndedAt: number | null
  pinned: boolean
  /** Marked completed by the person. */
  completed: boolean
  parentId: number | null
  kind: ConversationKind
  childCount: number
  activeChildCount: number
  waitingChildId: number | null
  waitingBlock: { kind: RowBlockKind; since: number | null } | null
  assistantId: number | null
  assistantName: string | null
  botUid: string | null
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : null
}

function blockKindOf(kind: string): RowBlockKind {
  switch (kind) {
    case "permission":
    case "question":
    case "plan":
    case "source":
      return kind
    default:
      return "other"
  }
}

/** How the turn of a row the inbox lists as cancelled ended. The conversation
 *  may not be loaded, or be behind the inbox: then an error says it failed. */
function unfinishedKindOf(
  conv: DbConversationSummary | undefined,
  item: InboxItem
): UnfinishedKind {
  const outcome = conv && conversationOutcome(conv)
  if (
    outcome === "failed" ||
    outcome === "interrupted" ||
    outcome === "stopped"
  )
    return outcome
  return item.last_error != null ? "failed" : "stopped"
}

/**
 * A row's data from what is known of the conversation: the inbox's entry
 * (live — waits, running turns, unseen ends) wins over the list's summary,
 * which says the rest (its branch, its tags' owner, when it was last used).
 * `readThrough`: the end of the latest of its turns marked read here, which
 * neither may know of yet.
 */
export function conversationRowOf(
  conv: DbConversationSummary | undefined,
  item: InboxItem | undefined,
  readThrough?: number
): ConversationRowData | null {
  const id = item?.conversation_id ?? conv?.id
  if (id == null) return null
  let state: RowState = { kind: "idle" }
  if (item?.bucket === "needs_you") {
    state = {
      kind: "needs",
      block: blockKindOf(item.blocking?.kind ?? ""),
      since: parseTime(item.blocking?.since),
    }
  } else if (conv && waitsForBackgroundWork(conv)) {
    state = { kind: "background" }
  } else if (item?.bucket === "running") {
    state = { kind: "running", since: parseTime(item.running_since) }
  } else if (item?.bucket === "cancelled") {
    state = { kind: unfinishedKindOf(conv, item) }
  }
  const at =
    state.kind === "needs" && state.since != null
      ? state.since
      : (item?.turn_ended_at ??
        conv?.turn_ended_at ??
        parseTime(item?.updated_at ?? conv?.updated_at))
  const waitingChildId = item?.blocking?.child_conversation_id ?? null
  const waitingBlock =
    waitingChildId != null && item?.blocking != null
      ? {
          kind: blockKindOf(item.blocking.kind),
          since: parseTime(item.blocking.since),
        }
      : null
  const turnEndedAt = item?.turn_ended_at ?? conv?.turn_ended_at ?? null
  const readHere =
    turnEndedAt != null && readThrough != null && turnEndedAt <= readThrough
  return {
    id,
    folderId: item?.folder_id ?? conv?.folder_id ?? 0,
    agentType: item?.agent_type ?? (conv?.agent_type as AgentType),
    title: conv?.title ?? item?.title ?? null,
    isChat: (item?.kind ?? conv?.kind) === "chat",
    branch: conv?.git_branch ?? null,
    state,
    unread: !readHere && (item ? item.unread : conv ? isUnread(conv) : false),
    at,
    turnEndedAt,
    pinned: conv?.pinned_at != null,
    completed: conv?.status === "completed",
    parentId: conv?.parent_id ?? null,
    kind: item?.kind ?? conv?.kind ?? "regular",
    childCount: Math.max(conv?.child_count ?? 0, item?.child_count ?? 0),
    activeChildCount: Math.max(
      item?.child_count ?? 0,
      conv?.running_child_count ?? 0
    ),
    waitingChildId,
    waitingBlock,
    assistantId: conv?.assistant_id ?? null,
    assistantName: conv?.assistant_name ?? null,
    botUid: conv?.bot_uid ?? null,
  }
}

/** Build a row for a nested sub-session (`delegate`, `ask`, `check`, etc.). */
export function childConversationRowOf(
  conv: DbConversationSummary,
  options?: {
    waitingChildId?: number | null
    waitingBlock?: { kind: RowBlockKind; since: number | null } | null
    awaitingKind?: AttentionKind | null
  }
): ConversationRowData {
  let state: RowState = { kind: "idle" }
  if (options?.waitingChildId === conv.id && options.waitingBlock != null) {
    state = {
      kind: "needs",
      block: options.waitingBlock.kind,
      since: options.waitingBlock.since,
    }
  } else if (options?.awaitingKind != null) {
    state = {
      kind: "needs",
      block: blockKindOf(options.awaitingKind),
      since: parseTime(conv.updated_at),
    }
  } else if (waitsForBackgroundWork(conv)) {
    state = { kind: "background" }
  } else if (conv.status === "in_progress") {
    state = { kind: "running", since: null }
  } else if (conv.status === "cancelled") {
    const outcome = conversationOutcome(conv)
    state = {
      kind:
        outcome === "failed" || outcome === "interrupted" ? outcome : "stopped",
    }
  }
  const at =
    state.kind === "needs" && state.since != null
      ? state.since
      : (conv.turn_ended_at ?? parseTime(conv.updated_at))
  return {
    id: conv.id,
    folderId: conv.folder_id,
    agentType: conv.agent_type as AgentType,
    title: conv.title ?? null,
    isChat: conv.kind === "chat",
    branch: null,
    state,
    unread: false,
    at,
    turnEndedAt: conv.turn_ended_at ?? null,
    pinned: false,
    completed: conv.status === "completed",
    parentId: conv.parent_id ?? null,
    kind: conv.kind,
    childCount: conv.child_count,
    activeChildCount: conv.running_child_count ?? 0,
    waitingChildId: null,
    waitingBlock: null,
    assistantId: conv.assistant_id ?? null,
    assistantName: conv.assistant_name ?? null,
    botUid: conv.bot_uid ?? null,
  }
}

const BLOCK_ICONS: Record<
  RowBlockKind,
  ComponentType<{ className?: string }>
> = {
  permission: ShieldAlert,
  question: CircleHelp,
  plan: ClipboardList,
  source: CirclePause,
  other: ShieldAlert,
}

function StateBadge({ state }: { state: RowState }) {
  if (state.kind === "idle") return null
  let Icon: ComponentType<{ className?: string }>
  let tone: string
  if (state.kind === "needs") {
    Icon = BLOCK_ICONS[state.block]
    tone = "bg-amber-500"
  } else if (state.kind === "running") {
    Icon = Loader2
    tone = "bg-emerald-500"
  } else if (state.kind === "background") {
    Icon = Hourglass
    tone = "bg-muted-foreground"
  } else if (state.kind === "waiting") {
    Icon = Clock
    tone = "bg-muted-foreground"
  } else {
    Icon = X
    tone = state.kind === "stopped" ? "bg-muted-foreground" : "bg-destructive"
  }
  return (
    <span
      aria-hidden
      className={cn(
        "absolute -end-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full text-white ring-[1.5px] ring-background",
        tone
      )}
    >
      <Icon
        className={cn(
          "size-[0.5625rem] stroke-[2.8]",
          state.kind === "running" && "animate-spin"
        )}
      />
    </span>
  )
}

/** The row's folder, as its second line names it: a worktree under its
 *  repository's name (its branch says which), a folder under its alias. */
function folderLabelOf(
  folder: Pick<FolderDetail, "name" | "alias" | "parent_id"> | undefined,
  allFolders: readonly FolderDetail[]
): string | null {
  if (!folder) return null
  const root =
    folder.parent_id != null
      ? (allFolders.find((f) => f.id === folder.parent_id) ?? folder)
      : folder
  return root.alias?.trim() || root.name
}

/** The branch a row names: the conversation's, unless it is the one its
 *  repository is on — the usual case, which says nothing. */
function branchWorthNaming(
  branch: string | null,
  folder: FolderDetail | undefined,
  allFolders: readonly FolderDetail[]
): string | null {
  if (!branch) return null
  const root =
    folder?.parent_id != null
      ? allFolders.find((f) => f.id === folder.parent_id)
      : folder
  return root?.git_branch === branch ? null : branch
}

function RowTime({
  row,
  state,
}: {
  row: ConversationRowData
  state: RowState
}) {
  const locale = useLocale()
  // The one shared clock: no timer of its own per row.
  const now = useSharedNow()
  if (state.kind === "running" && state.since != null) {
    return (
      <span className="shrink-0 text-xs font-semibold tabular-nums text-emerald-600 dark:text-emerald-500">
        {formatRowDuration(now - state.since, locale)}
      </span>
    )
  }
  if (state.kind === "waiting") {
    return (
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {resetClock(state.until, now, locale)}
      </span>
    )
  }
  if (row.at == null) return null
  return (
    <span
      className={cn(
        "shrink-0 text-xs tabular-nums",
        state.kind === "needs"
          ? "font-semibold text-amber-600 dark:text-amber-500"
          : row.unread && state.kind !== "background"
            ? "font-semibold text-primary"
            : "text-muted-foreground"
      )}
    >
      {formatRowTime(row.at, now, locale)}
    </span>
  )
}

function StatePill({ state }: { state: RowState }) {
  const t = useTranslations("Mobile.row")
  const tStatus = useTranslations("Folder.statusLabels")
  if (state.kind === "needs") {
    return (
      <span className="shrink-0 rounded-4xl bg-amber-500/15 px-1.5 text-[0.71875rem] leading-4 font-semibold text-amber-700 dark:text-amber-400">
        {t(`needs.${state.block}`)}
      </span>
    )
  }
  if (state.kind === "waiting" || state.kind === "background") {
    return (
      <span className="shrink-0 rounded-4xl bg-muted px-1.5 text-[0.71875rem] leading-4 font-semibold text-muted-foreground">
        {t(state.kind)}
      </span>
    )
  }
  if (state.kind === "running" || state.kind === "idle") return null
  return (
    <span
      className={cn(
        "shrink-0 rounded-4xl px-1.5 text-[0.71875rem] leading-4 font-semibold",
        state.kind === "stopped"
          ? "bg-muted text-muted-foreground"
          : "bg-destructive/12 text-destructive"
      )}
    >
      {tStatus(state.kind === "stopped" ? "cancelled" : state.kind)}
    </span>
  )
}

interface MobileConversationRowProps {
  row: ConversationRowData
  onOpen: (row: ConversationRowData) => void
  onMenu?: (row: ConversationRowData) => void
  /** Its conversation is open beside the list (a wide screen). */
  selected?: boolean
  /** Nesting depth (0 for top-level roots). */
  depth?: number
  /** Whether this row's sub-sessions are expanded. */
  expanded?: boolean
  /** Toggle this row's sub-session list. */
  onToggleExpand?: (id: number) => void
  /** It is stopped until then and goes on by itself. */
  waitsUntil?: string | null
}

function sameRowState(a: RowState, b: RowState): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === "needs") {
    const other = b as typeof a
    return a.block === other.block && a.since === other.since
  }
  if (a.kind === "running") return a.since === (b as typeof a).since
  if (a.kind === "waiting") return a.until === (b as typeof a).until
  return true
}

function sameWaitingBlock(
  a: ConversationRowData["waitingBlock"],
  b: ConversationRowData["waitingBlock"]
): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  return a.kind === b.kind && a.since === b.since
}

/** The same row, field by field (every field of `ConversationRowData`): the
 *  list builds its rows afresh each time the inbox or the conversations
 *  change, though most of them say the same. */
function sameRow(a: ConversationRowData, b: ConversationRowData): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.folderId === b.folderId &&
      a.agentType === b.agentType &&
      a.title === b.title &&
      a.isChat === b.isChat &&
      a.branch === b.branch &&
      sameRowState(a.state, b.state) &&
      a.unread === b.unread &&
      a.at === b.at &&
      a.turnEndedAt === b.turnEndedAt &&
      a.pinned === b.pinned &&
      a.completed === b.completed &&
      a.parentId === b.parentId &&
      a.kind === b.kind &&
      a.childCount === b.childCount &&
      a.activeChildCount === b.activeChildCount &&
      a.waitingChildId === b.waitingChildId &&
      sameWaitingBlock(a.waitingBlock, b.waitingBlock) &&
      a.assistantId === b.assistantId &&
      a.assistantName === b.assistantName &&
      a.botUid === b.botUid)
  )
}

function RowAssistantAvatar({
  assistantId,
  botUid,
  name,
  size,
}: {
  assistantId: number | null
  botUid: string | null
  name: string
  size: number
}) {
  const assistant = useIdentityAssistant({ assistantId, botUid })
  return (
    <BotAvatar
      avatar={assistant?.avatar ?? null}
      name={assistant?.name ?? name}
      size={size}
    />
  )
}

function AncestorGuideRails({ depth }: { depth: number }) {
  const capped = Math.min(depth, MAX_VISUAL_DEPTH)
  if (capped <= 0) return null
  return (
    <>
      {Array.from({ length: capped }, (_, level) => (
        <span
          key={level}
          aria-hidden
          data-mobile-subsession-rail=""
          className="pointer-events-none absolute inset-y-0 z-0 w-px bg-border/70"
          style={{
            insetInlineStart: `calc(2.125rem + ${level} * 1.625rem - 0.5px)`,
          }}
        />
      ))}
    </>
  )
}

/**
 * A conversation in a phone list, in two lines: its title and when it last
 * moved; where it is (folder · branch — or, in a project's own list,
 * branch · agent) with what it waits on. Its state is in the avatar's badge,
 * the time's colour and the small pill; an unseen end is a bold title and a
 * dot. A tap opens it, a long press (or a right click) asks for its menu; when
 * it has sub-sessions, a sibling pill button on the second line's end expands
 * or collapses them without shifting the first line's time off the gutter.
 *
 * Rendered again only when what it shows changes (`sameRow`), its time
 * aside, which renews itself; the list's callbacks must be stable.
 */
export const MobileConversationRow = memo(
  MobileConversationRowImpl,
  (prev, next) =>
    sameRow(prev.row, next.row) &&
    prev.onOpen === next.onOpen &&
    prev.onMenu === next.onMenu &&
    prev.selected === next.selected &&
    prev.depth === next.depth &&
    prev.expanded === next.expanded &&
    prev.onToggleExpand === next.onToggleExpand &&
    prev.waitsUntil === next.waitsUntil
)

function MobileConversationRowImpl({
  row,
  onOpen,
  onMenu,
  selected = false,
  depth = 0,
  expanded = false,
  onToggleExpand,
  waitsUntil = null,
}: MobileConversationRowProps) {
  const t = useTranslations("Mobile")
  const tCard = useTranslations("Folder.conversationCard")
  const tDelegated = useTranslations("Folder.delegatedConversations")
  const tAsk = useTranslations("Folder.askConversations")
  const tCheck = useTranslations("Folder.checkConversations")
  // What ran when the connection was last up may have ended since: until the
  // computer says so again, the row neither spins nor counts — it shows when
  // it was last used.
  const live = useInboxStore((s) => s.live)
  const until = parseTime(waitsUntil)
  const state: RowState =
    row.state.kind !== "running" && row.state.kind !== "background"
      ? row.state
      : !live
        ? { kind: "idle" }
        : until !== null
          ? { kind: "waiting", until }
          : row.state
  const folder = useAppWorkspaceStore((s) =>
    s.allFolders.find((f) => f.id === row.folderId)
  )
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const longPress = useLongPressToOpenMenu({ enabled: onMenu != null })
  // The press that opened the menu must not open the conversation too.
  const menuOpened = useRef(false)

  const title =
    formatConversationTitle(row.title) || t("conversations.untitled")
  const branch = branchWorthNaming(row.branch, folder, allFolders)
  const showDot =
    row.unread &&
    state.kind !== "needs" &&
    state.kind !== "running" &&
    state.kind !== "background" &&
    state.kind !== "waiting"
  const cappedDepth = Math.min(depth, MAX_VISUAL_DEPTH)
  const isNested = depth > 0 || row.parentId != null
  const showExpand =
    row.childCount > 0 &&
    onToggleExpand != null &&
    depth < MAX_MOBILE_SUBSESSION_DEPTH
  const isAssistant = row.assistantId != null || row.botUid != null

  let where
  if (isNested && row.kind === "delegate") {
    where = (
      <span className="flex min-w-0 items-center gap-1 truncate text-muted-foreground">
        <GitFork className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{tDelegated("title")}</span>
      </span>
    )
  } else if (isNested && row.kind === "ask") {
    where = (
      <span className="flex min-w-0 items-center gap-1 truncate text-muted-foreground">
        <MessageCircleQuestionMark className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{tAsk("title")}</span>
      </span>
    )
  } else if (isNested && row.kind === "check") {
    where = (
      <span className="flex min-w-0 items-center gap-1 truncate text-muted-foreground">
        <ShieldCheck className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{tCheck("title")}</span>
      </span>
    )
  } else if (row.isChat) {
    where = (
      <span className="flex min-w-0 items-center gap-1 truncate text-muted-foreground">
        <MessageCircle className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{t("conversation.chat")}</span>
      </span>
    )
  } else {
    const color = normalizeFolderThemeColor(folder?.color)
    const tint = folderTitleTintVars(color)
    where = (
      <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
        <Folder
          aria-hidden
          style={tint}
          className={cn("size-3 shrink-0", tint && "folder-title-tint")}
        />
        <span className="truncate">
          {folderLabelOf(folder, allFolders) ?? "—"}
        </span>
        {branch ? (
          <span className="min-w-0 truncate text-muted-foreground/70">
            · {branch}
          </span>
        ) : null}
      </span>
    )
  }

  return (
    <li className="group">
      <div
        className={cn(
          "group/row relative flex w-full items-center transition-colors",
          selected
            ? "bg-muted"
            : "hover:bg-muted/50 has-[>button:first-of-type:active]:bg-muted/70"
        )}
      >
        <AncestorGuideRails depth={depth} />
        <button
          type="button"
          aria-current={selected ? "page" : undefined}
          {...longPress}
          onContextMenu={(event) => {
            if (!onMenu) return
            event.preventDefault()
            menuOpened.current = true
            onMenu(row)
          }}
          onClick={() => {
            if (menuOpened.current) {
              menuOpened.current = false
              return
            }
            onOpen(row)
          }}
          onPointerDown={(event) => {
            menuOpened.current = false
            longPress.onPointerDown(event)
          }}
          style={
            depth > 0
              ? { paddingInlineStart: `${1.125 + cappedDepth * 1.625}rem` }
              : undefined
          }
          // The tab's gutter (`mobile-metrics`, as its title and headings) on
          // both sides: the avatar under the title's first letter, the time
          // and the pill on the headings' end.
          className={cn(
            "group/main relative z-10 flex min-w-0 flex-1 items-center pe-4 py-2.5 text-start select-none [-webkit-touch-callout:none]",
            depth > 0 ? "gap-2.5" : "gap-3 ps-4"
          )}
        >
          {/* A muted tile on the page; on a tinted row (hovered, pressed,
              open beside the list) the tile would melt into the tint, so it
              turns to the page's colour with a hairline edge. */}
          <span
            className={cn(
              "relative flex shrink-0 items-center justify-center rounded-lg transition-colors",
              depth > 0 ? "size-8" : "size-9",
              selected
                ? "bg-background ring-1 ring-border/70"
                : "bg-muted group-hover/row:bg-background group-hover/row:ring-1 group-hover/row:ring-border/70 group-active/main:bg-background group-active/main:ring-1 group-active/main:ring-border/70"
            )}
          >
            {isAssistant ? (
              <RowAssistantAvatar
                assistantId={row.assistantId}
                botUid={row.botUid}
                name={row.assistantName ?? ""}
                size={depth > 0 ? 18 : 20}
              />
            ) : (
              <AgentIcon
                agentType={row.agentType}
                className={depth > 0 ? "size-4" : "size-5"}
              />
            )}
            <StateBadge state={state} />
          </span>
          {/* The two lines' letters level with the avatar: the title's tops
              on its top edge, the second line's baseline on its bottom. Each
              line keeps some 3.6px over its letters' tops and under its
              baseline, so the pair is that much taller than the avatar and
              reaches past it by as much (and takes no more room for it). */}
          <span
            className={cn(
              "-my-[0.225rem] flex min-w-0 flex-1 flex-col justify-between",
              depth > 0 ? "h-[2.45rem]" : "h-[2.7rem]"
            )}
          >
            <span className="flex items-center gap-2 leading-[1.125rem]">
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  depth > 0 ? "text-[0.90625rem]" : "text-[0.96875rem]",
                  row.unread ? "font-semibold" : "font-medium"
                )}
              >
                {title}
              </span>
              <RowTime row={row} state={state} />
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-[0.78125rem] leading-4">
              <span className="min-w-0 flex-1">{where}</span>
              <StatePill state={state} />
              {showDot ? (
                <span className="flex shrink-0 items-center">
                  <span
                    aria-hidden
                    className="size-2 rounded-full bg-primary"
                  />
                  <span className="sr-only">{t("conversations.unread")}</span>
                </span>
              ) : null}
              {showExpand ? (
                <span
                  aria-hidden
                  className="pointer-events-none invisible inline-flex h-4 min-w-8 shrink-0 items-center justify-center gap-0.5 rounded-full border px-1.5 text-[0.71875rem] leading-none font-medium tabular-nums"
                >
                  <span className="size-3 shrink-0" />
                  <span>{row.childCount}</span>
                </span>
              ) : null}
            </span>
          </span>
        </button>
        {showExpand ? (
          <button
            type="button"
            data-subsession-toggle={row.id}
            aria-expanded={expanded}
            aria-label={
              expanded
                ? tCard("collapseSubsessions")
                : tCard("subsessionCountBadge", { count: row.childCount })
            }
            onClick={(e) => {
              e.stopPropagation()
              onToggleExpand(row.id)
            }}
            className="group/toggle absolute end-0 bottom-0 z-20 flex h-[2.05rem] shrink-0 items-center ps-2.5 pe-4 pt-1 select-none outline-none [-webkit-touch-callout:none]"
          >
            <span
              className={cn(
                "inline-flex h-[1.125rem] min-w-8 items-center justify-center gap-0.5 rounded-full border px-1.5 text-[0.71875rem] leading-none font-medium tabular-nums transition-[background-color,border-color,color,transform] duration-150 ease-out group-focus-visible/toggle:ring-2 group-focus-visible/toggle:ring-ring/50 group-active/toggle:scale-[0.96]",
                row.waitingChildId != null
                  ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400"
                  : live && row.activeChildCount > 0
                    ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400"
                    : "border-border/70 bg-muted/60 text-muted-foreground"
              )}
            >
              <ChevronDown
                aria-hidden
                className={cn(
                  "size-3 shrink-0 transition-transform duration-200 ease-out",
                  !expanded && "-rotate-90 rtl:rotate-90"
                )}
              />
              <span>{row.childCount}</span>
            </span>
          </button>
        ) : null}
        <span
          aria-hidden
          style={
            depth > 0
              ? {
                  insetInlineStart: `${1.125 + cappedDepth * 1.625 + 2 + 0.625}rem`,
                }
              : undefined
          }
          // From the text's start: the gutter, the avatar, the gap.
          className={cn(
            "pointer-events-none absolute end-0 bottom-0 h-px bg-border/50 group-last:hidden",
            depth === 0 && "start-16"
          )}
        />
      </div>
    </li>
  )
}

/** Transient loading or manual-retry placeholder aligned under a parent row. */
export function MobileSubsessionStatusRow({
  parentId,
  depth,
  failed,
  onRetry,
}: {
  parentId: number
  depth: number
  failed: boolean
  onRetry: (parentId: number) => void
}) {
  const tSidebar = useTranslations("Folder.sidebar")
  const tMobile = useTranslations("Mobile")
  const cappedDepth = Math.min(depth, MAX_VISUAL_DEPTH)
  return (
    <li className="group">
      <div
        className="relative flex min-h-10 items-center py-2 pe-4 text-xs text-muted-foreground"
        style={{
          paddingInlineStart: `${1.125 + cappedDepth * 1.625}rem`,
        }}
      >
        <AncestorGuideRails depth={depth} />
        {failed ? (
          <button
            type="button"
            data-subsession-retry={parentId}
            onClick={() => onRetry(parentId)}
            className="relative z-10 inline-flex items-center gap-1.5 rounded-md py-1 text-xs font-medium text-muted-foreground active:text-foreground"
          >
            <RotateCw className="size-3.5 shrink-0" aria-hidden />
            <span>{tMobile("conversations.retry")}</span>
          </button>
        ) : (
          <span className="relative z-10 inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
            <span>{tSidebar("loadingSubsessions")}</span>
          </span>
        )}
        <span
          aria-hidden
          style={{
            insetInlineStart: `${1.125 + cappedDepth * 1.625}rem`,
          }}
          className="pointer-events-none absolute end-0 bottom-0 h-px bg-border/50 group-last:hidden"
        />
      </div>
    </li>
  )
}
