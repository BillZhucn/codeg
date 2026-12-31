"use client"

/**
 * Owns the transcript's side-panel viewers — the "查看会话" drawers and the
 * file viewer — ABOVE the virtual list.
 *
 * The rows that offer those viewers — the delegation row for a
 * `delegate_to_agent` call, the sub-agent row for a grok `spawn_subagent` —
 * render inside `VirtualizedMessageThread`'s rows. Holding the viewer's open
 * state and rendering the drawer there would mean scrolling the row out of
 * virtua's buffer unmounts it and takes the open drawer down with it. Hoisting
 * the state and the drawer to `MessageListView` (which renders the
 * virtualizer, not a row inside it) is what decouples the two.
 *
 * Nesting is unaffected: the viewer's own transcript renders another
 * `MessageListView`, which provides its own host, so a grandchild viewer still
 * mounts inside the parent drawer's React tree and Base UI still stacks it.
 *
 * ONE request slot, not one per kind. Two viewers open at the same level would
 * be same-width siblings with no stacking relationship between them — one
 * flatly covering the other, which reads as a glitch. Opening a second viewer
 * therefore replaces the first. That is also why the FILE viewer lives here
 * rather than in a host of its own: a file opened from a transcript is one
 * more thing this transcript is showing off to the side, and it has to stack
 * over (or replace) whatever else the transcript already put there.
 */

import * as React from "react"

import { BrowserViewerDrawer } from "@/components/browser/browser-viewer-drawer"
import { FileViewerDrawer } from "@/components/files/file-viewer-drawer"
import { InlineSubagentSessionDialog } from "@/components/message/inline-subagent-session-dialog"
import {
  SessionViewerHostContext,
  type AgentSessionRequest,
  type InlineAgentRequest,
  type SessionViewerHostValue,
  type SessionViewerRequest,
  type SwarmBoardRequest,
  type TeamworkBoardRequest,
} from "@/components/message/session-viewer-host-context"
import { SubAgentSessionDialog } from "@/components/message/sub-agent-session-dialog"
import { SubagentSessionDialog } from "@/components/message/subagent-session-dialog"
import { SwarmBoardDrawer } from "@/components/message/swarm-board-drawer"
import { TeamworkBoardDrawer } from "@/components/message/teamwork-board-drawer"
import { useAntigravitySwarmBoard } from "@/hooks/use-antigravity-swarm-board"
import { useAntigravityTeamworkBoard } from "@/hooks/use-antigravity-teamwork-board"
import { useTabHibernationHold } from "@/contexts/tab-hibernation-hold-context"
import {
  useDelegationCardModel,
  type DelegationCardSource,
} from "@/hooks/use-delegation-card-model"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import { useTranscriptInsightsStore } from "@/stores/transcript-insights-store"

// The request shapes and `useSessionViewerHost` live in the leaf module beside
// this one; re-exported here so the cards that already import them from this
// path keep working.
export {
  useSessionViewerHost,
  type SessionViewerRequest,
} from "@/components/message/session-viewer-host-context"

// The ask panel supplies its own back and collapse controls.
function ignorePanelDismiss() {}

export function SessionViewerHost({
  children,
  conversationId = null,
  onOpen,
}: {
  children: React.ReactNode
  /** Runtime conversation id of the owning transcript, enabling live
   *  tool-call updates for inline sub-agent drawers opened mid-run. */
  conversationId?: number | null
  /**
   * Told each time a viewer opens. For a page that keeps side panels of its
   * own beside this host's (the assistants page's session and work drawers):
   * they are siblings, not ancestors, so the new viewer neither stacks over
   * them nor lifts what they hold over a native browser page — the page
   * closes them, the same one-slot rule as above.
   */
  onOpen?: (request: SessionViewerRequest) => void
}) {
  const [request, setRequest] = React.useState<SessionViewerRequest | null>(
    null
  )
  const [open, setOpen] = React.useState(false)
  useTabHibernationHold(open)
  const onOpenRef = React.useRef(onOpen)
  React.useEffect(() => {
    onOpenRef.current = onOpen
  })

  const value = React.useMemo<SessionViewerHostValue>(
    () => ({
      // The panel routes by saved row. A tab created as a draft can still
      // publish live child updates under its original negative runtime id.
      renderInPanel: (child, parentId) => (
        <SessionViewerHost
          // Reset nested viewers and cached whole items when switching
          // between accounts that happen to use the same native session id.
          key={
            child.kind === "agentSession"
              ? `${parentId}:session:${child.instance ?? child.agentType}:${child.sessionId}`
              : `${parentId}:inline:${child.agentType}:${child.part.toolCallId}`
          }
          conversationId={conversationId ?? parentId}
        >
          {child.kind === "agentSession" ? (
            <AgentSessionViewer
              request={child}
              conversationId={conversationId ?? parentId}
              open
              docked
              onOpenChange={ignorePanelDismiss}
            />
          ) : (
            <InlineAgentViewer
              request={child}
              conversationId={conversationId ?? parentId}
              open
              docked
              onOpenChange={ignorePanelDismiss}
            />
          )}
        </SessionViewerHost>
      ),
      open: (next) => {
        onOpenRef.current?.(next)
        setRequest(next)
        setOpen(true)
      },
    }),
    [conversationId]
  )

  // Closing only lowers the flag; the request stays so the drawer has content
  // to draw through its exit transition. Harmless afterwards — both viewers
  // gate their body (and their fetches) on `open`.
  return (
    <SessionViewerHostContext.Provider value={value}>
      {children}
      {request?.kind === "delegation" && (
        <DelegationViewer
          // A different delegation is a different child conversation, and the
          // viewer's whole live bridge is keyed to that. Remount rather than
          // re-point.
          key={request.source.parentToolUseId}
          source={request.source}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "agentSession" && (
        <AgentSessionViewer
          key={request.sessionId}
          request={request}
          conversationId={conversationId}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "childConversation" && (
        <SubAgentSessionDialog
          key={`child-${request.conversation.id}`}
          open={open}
          onOpenChange={setOpen}
          childConversationId={request.conversation.id}
          childConnectionId={null}
          identity={{
            agentType: request.conversation.agent_type,
            assistantId: request.conversation.assistant_id ?? null,
            assistantName: request.conversation.assistant_name ?? null,
            botUid: request.conversation.bot_uid ?? null,
          }}
        />
      )}
      {request?.kind === "inlineAgent" && (
        <InlineAgentViewer
          key={request.part.toolCallId}
          request={request}
          conversationId={conversationId}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "swarmBoard" && (
        <SwarmBoardViewer
          key={request.sessionId}
          request={request}
          conversationId={conversationId}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "teamworkBoard" && (
        <TeamworkBoardViewer
          key={request.sessionId}
          request={request}
          conversationId={conversationId}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "file" && (
        <FileViewerDrawer
          request={request}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "browser" && (
        <BrowserViewerDrawer
          key={`${request.remote ? "remote:" : ""}${request.url}`}
          url={request.url}
          remote={request.remote === true}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </SessionViewerHostContext.Provider>
  )
}

/**
 * Re-derives the delegation's live model here rather than taking the card's
 * word for it.
 *
 * `DelegationCardSource` is nothing but the tool call's own serializable
 * fields, and `useDelegationCardModel` turns those plus the live connection /
 * binding stores into the agent type, status and child ids. Running it here
 * means the viewer keeps tracking the child — a late binding, a reconnect that
 * moves `childConnectionId` — long after the card that opened it was scrolled
 * away and unmounted. A snapshot of the resolved ids would have frozen at
 * whatever was known at click time.
 */
function DelegationViewer({
  source,
  open,
  onOpenChange,
}: {
  source: DelegationCardSource
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { identity, childConversationId, childConnectionId } =
    useDelegationCardModel(source)

  if (childConversationId == null) return null

  return (
    <SubAgentSessionDialog
      open={open}
      onOpenChange={onOpenChange}
      childConversationId={childConversationId}
      childConnectionId={childConnectionId}
      identity={identity}
    />
  )
}

/**
 * Resolves the latest `AdaptedToolCallPart` for an inline sub-agent from the
 * conversation's published insights when available, falling back to the
 * click-time snapshot (`request.part`). Opening the drawer while a Claude Code
 * `Agent` call is still streaming therefore continues updating its inner tool
 * timeline and settles automatically when the call completes.
 */
function InlineAgentViewer({
  request,
  docked = false,
  conversationId,
  open,
  onOpenChange,
}: {
  docked?: boolean
  request: InlineAgentRequest
  conversationId: number | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const targetConversationId = request.conversationId ?? conversationId
  const toolCallId = request.part.toolCallId
  const livePart = useTranscriptInsightsStore(
    (state): AdaptedToolCallPart | null => {
      if (targetConversationId == null) return null
      const insights =
        state.byConversationId.get(targetConversationId)?.insights ?? null
      if (!insights) return null
      if (insights.subAgents) {
        for (const item of insights.subAgents) {
          if (
            item.kind === "inlineAgent" &&
            item.parentToolUseId === toolCallId &&
            item.part != null
          ) {
            return item.part
          }
        }
      }
      for (const entry of insights.nav.entries) {
        for (const item of entry.subAgents) {
          if (
            item.kind === "inlineAgent" &&
            item.parentToolUseId === toolCallId &&
            item.part != null
          ) {
            return item.part
          }
        }
      }
      return null
    }
  )

  return (
    <InlineSubagentSessionDialog
      open={open}
      docked={docked}
      onOpenChange={onOpenChange}
      part={livePart ?? request.part}
      agentType={request.agentType}
    />
  )
}

function SwarmBoardViewer({
  request,
  conversationId,
  open,
  onOpenChange,
}: {
  request: SwarmBoardRequest
  conversationId: number | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const liveHint = useTranscriptInsightsStore((state) => {
    if (conversationId == null) return request.liveHint === true
    return Boolean(
      state.byConversationId.get(conversationId)?.insights.nav.running
    )
  })

  return (
    <SwarmBoardDrawer
      sessionId={request.sessionId}
      liveHint={liveHint}
      open={open}
      onOpenChange={onOpenChange}
    />
  )
}

function TeamworkBoardViewer({
  request,
  conversationId,
  open,
  onOpenChange,
}: {
  request: TeamworkBoardRequest
  conversationId: number | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const liveHint = useTranscriptInsightsStore((state) => {
    if (conversationId == null) return request.liveHint === true
    return Boolean(
      state.byConversationId.get(conversationId)?.insights.nav.running
    )
  })

  return (
    <TeamworkBoardDrawer
      sessionId={request.sessionId}
      liveHint={liveHint}
      open={open}
      onOpenChange={onOpenChange}
    />
  )
}

function AgentSessionViewer({
  request,
  docked = false,
  conversationId,
  open,
  onOpenChange,
}: {
  docked?: boolean
  request: AgentSessionRequest
  conversationId: number | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const resolveFromTarget = request.resolveLiveFromTarget === true

  const parentExternalId = useConversationRuntimeStore(
    (state): string | null => {
      if (!resolveFromTarget || conversationId == null) return null
      return (
        state.byConversationId.get(conversationId)?.detail?.summary
          .external_id ?? null
      )
    }
  )
  const targetRuntimeConversationId = useConversationRuntimeStore(
    (state): number | null => {
      if (!resolveFromTarget) return null
      const indexed =
        state.conversationIdByExternalId.get(request.sessionId) ?? null
      if (indexed != null) return indexed
      for (const [id, entry] of state.byConversationId.entries()) {
        if (entry.detail?.summary.external_id === request.sessionId) {
          return id
        }
      }
      return null
    }
  )
  const targetInsightsRunning = useTranscriptInsightsStore(
    (state): boolean | null => {
      if (!resolveFromTarget || targetRuntimeConversationId == null) {
        return null
      }
      const insights =
        state.byConversationId.get(targetRuntimeConversationId)?.insights ??
        null
      return insights ? Boolean(insights.nav.running) : null
    }
  )
  const runtimeTargetLive = useConversationRuntimeStore((state): boolean => {
    if (!resolveFromTarget || targetRuntimeConversationId == null) {
      return false
    }
    const entry = state.byConversationId.get(targetRuntimeConversationId)
    if (!entry) return false
    if (entry.optimisticTurns.length || entry.activeTurnToken != null)
      return true
    const transcript = entry.transcript
    const last = transcript?.turns[transcript.turns.length - 1]
    // A settled live transcript supersedes stale mid-turn detail metadata.
    if (last && transcript?.connectionId != null) return !last.stop_reason
    return entry.detail?.in_flight_user_turn_id != null
  })
  const transcriptSubagentLive = useTranscriptInsightsStore(
    (state): boolean | null => {
      if ((!resolveFromTarget && !docked) || conversationId == null) return null
      const insights =
        state.byConversationId.get(conversationId)?.insights ?? null
      if (!insights) return null
      if (insights.subAgents) {
        for (const item of insights.subAgents) {
          if (
            item.kind === "agentSession" &&
            item.sessionId === request.sessionId &&
            item.agentType === request.agentType &&
            (item.instance ?? item.agentType) ===
              (request.instance ?? request.agentType)
          ) {
            return item.live
          }
        }
      }
      for (const entry of insights.nav.entries) {
        for (const item of entry.subAgents) {
          if (
            item.kind === "agentSession" &&
            item.sessionId === request.sessionId &&
            item.agentType === request.agentType &&
            (item.instance ?? item.agentType) ===
              (request.instance ?? request.agentType)
          ) {
            return item.live
          }
        }
      }
      return null
    }
  )
  const hasParentSwarm = useTranscriptInsightsStore((state): boolean => {
    if (!resolveFromTarget || conversationId == null) return false
    return Boolean(state.byConversationId.get(conversationId)?.insights.swarm)
  })

  const effectiveSwarmSessionId =
    request.swarmSessionId ??
    (resolveFromTarget && hasParentSwarm ? parentExternalId : null)
  const trackSwarmMember = Boolean(
    open && effectiveSwarmSessionId && (request.live || resolveFromTarget)
  )
  const { board, loading } = useAntigravitySwarmBoard({
    sessionId: effectiveSwarmSessionId,
    active: trackSwarmMember,
    liveHint: false,
    memberConversationId: request.sessionId,
    postsLimit: 0,
  })
  const matchedSwarmMember = React.useMemo(
    () =>
      board?.members.find((m) => m.conversation_id === request.sessionId) ??
      null,
    [board, request.sessionId]
  )

  const effectiveTeamworkSessionId =
    request.teamworkSessionId ??
    (resolveFromTarget ? (parentExternalId ?? request.sessionId) : null)
  const awaitUnmatchedTeamworkMember = request.teamworkSessionId
    ? true
    : transcriptSubagentLive === true
  const trackTeamworkMember = Boolean(
    open && effectiveTeamworkSessionId && (request.live || resolveFromTarget)
  )
  const {
    board: teamworkBoard,
    loading: teamworkLoading,
    error: teamworkError,
  } = useAntigravityTeamworkBoard({
    sessionId: effectiveTeamworkSessionId,
    active: trackTeamworkMember,
    liveHint: false,
    memberConversationId: request.sessionId,
    awaitUnmatchedMember: awaitUnmatchedTeamworkMember,
    includeDocs: false,
  })
  const matchedTeamworkMember = React.useMemo(() => {
    if (!teamworkBoard) return null
    for (const run of teamworkBoard.runs) {
      const found = run.members.find(
        (m) => m.conversation_id === request.sessionId
      )
      if (found) return found
    }
    return null
  }, [teamworkBoard, request.sessionId])
  const awaitingAuthoritativeTeamworkMember = React.useMemo(() => {
    if (
      !trackTeamworkMember ||
      !awaitUnmatchedTeamworkMember ||
      teamworkError != null
    ) {
      return false
    }
    if (matchedTeamworkMember != null) return false
    if (!teamworkBoard) return true
    return teamworkBoard.runs.some(
      (run) => run.phase === "running" || run.phase === "interview"
    )
  }, [
    awaitUnmatchedTeamworkMember,
    matchedTeamworkMember,
    teamworkBoard,
    teamworkError,
    trackTeamworkMember,
  ])
  const live = React.useMemo(() => {
    if (request.swarmSessionId) {
      if (!board) return loading ? request.live : false
      if (!matchedSwarmMember) return false
      return (
        matchedSwarmMember.status === "working" ||
        matchedSwarmMember.status === "waiting"
      )
    }
    if (request.teamworkSessionId) {
      if (matchedTeamworkMember) {
        return (
          matchedTeamworkMember.status === "working" ||
          matchedTeamworkMember.status === "waiting"
        )
      }
      if (teamworkLoading || awaitingAuthoritativeTeamworkMember) {
        return request.live
      }
      return false
    }
    if (resolveFromTarget) {
      if (matchedTeamworkMember) {
        return (
          matchedTeamworkMember.status === "working" ||
          matchedTeamworkMember.status === "waiting"
        )
      }
      if (matchedSwarmMember) {
        return (
          matchedSwarmMember.status === "working" ||
          matchedSwarmMember.status === "waiting"
        )
      }
      if (transcriptSubagentLive != null) {
        return transcriptSubagentLive
      }
      if (targetInsightsRunning != null) {
        return targetInsightsRunning
      }
      return runtimeTargetLive
    }
    // A dock can outlive both the navigator and its original "running" hint.
    // Stop polling as soon as this source's child settles.
    return docked ? (transcriptSubagentLive ?? request.live) : request.live
  }, [
    docked,
    awaitingAuthoritativeTeamworkMember,
    board,
    loading,
    matchedSwarmMember,
    matchedTeamworkMember,
    request.live,
    request.swarmSessionId,
    request.teamworkSessionId,
    resolveFromTarget,
    runtimeTargetLive,
    targetInsightsRunning,
    teamworkLoading,
    transcriptSubagentLive,
  ])

  return (
    <SubagentSessionDialog
      open={open}
      docked={docked}
      onOpenChange={onOpenChange}
      sessionId={request.sessionId}
      conversationId={request.conversationId ?? null}
      instance={request.instance}
      agentType={request.agentType}
      subagentType={request.subagentType}
      description={request.description}
      live={live}
    />
  )
}
