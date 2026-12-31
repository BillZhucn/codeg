import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import type { ReactNode } from "react"
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { draftFromDisplayCopy, heldPromptOf } from "@/lib/extensions/acp-compat"
import { isNoActiveTurnRejection } from "@/lib/turn-busy"
import type { RequestAnswer } from "@/lib/agent-contract"
import type {
  AgentType,
  ConnectionStatus,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptHandle,
  PromptInputBlock,
  SessionConfigOptionInfo,
  SessionFailureRecord,
  SessionModeInfo,
  AvailableCommandInfo,
  RemoteControlInfo,
} from "@/lib/types"
import { ComposerStatusStrips } from "@/components/chat/composer-status-strips"
import { RemoteControlStrip } from "@/components/chat/remote-control-strip"
import type { ClaudeApiRetryState } from "@/contexts/acp-connections-context"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import type { ComposerAgentPicker } from "@/components/chat/settings-agent-rail"
import { ChatInput } from "@/components/chat/chat-input"
import { ChatWidthHandles } from "@/components/chat/chat-width-handles"
import { CHAT_DOCK_PX, chatGutterStyle } from "@/lib/chat-content-width"
import { cn } from "@/lib/utils"
import type {
  ComposerInjectContent,
  FirstSendGate,
} from "@/components/chat/message-input"
import type { ComposerQuoteCommentsBinding } from "@/components/chat/composer/composer-quote-tiles"
import { ComputerAccessCard } from "@/components/chat/computer-access-card"
import type { ComputerAccessRequest } from "@/lib/computer/types"
import { BlockingPromptScrollArea } from "@/components/chat/blocking-prompt-scroll-area"
import {
  RequestCard,
  type RequestAnswerer,
} from "@/components/chat/connection-blocking-prompts"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
import type { AgentRequest } from "@/lib/agent-contract"
import { deliversToolFeedback } from "@/lib/permission-request"
import { blockingPrompts } from "@/lib/blocking-prompts"

import { SelectionActionDockProvider } from "@/components/message/selection-action-dock-context"

interface ConversationShellProps {
  status: ConnectionStatus | null
  promptCapabilities: PromptCapabilitiesInfo
  defaultPath?: string
  agentName?: string
  /** The in-flight retry line under the composer (see
   *  `ComposerStatusStrips`). The session's errors are notifications, raised by
   *  the connections provider — none is drawn here. */
  claudeApiRetry: ClaudeApiRetryState | null
  /** AIR typed session failures for this connection (active + resolved); the
   *  dock draws only the in-flight retry incidents. Omit/empty renders
   *  nothing. */
  sessionFailures?: SessionFailureRecord[]
  /** Closes an incident strip, taking every record it stands for. Passed for
   *  every surface with a live store — dismissing is client-local, so viewers
   *  get it too. */
  onSessionFailureDismiss?: (ids: string[]) => void
  /** Claude Code's Remote Control while it is on; its strip shows the
   *  session's link and QR code. Omit/`null` renders nothing. */
  remoteControl?: RemoteControlInfo | null
  /** Turns Remote Control off (sends `/remote-control off`). Omitted for
   *  surfaces without a connection of their own — the button is then hidden. */
  onRemoteControlOff?: () => void
  pendingComputerAccess?: ComputerAccessRequest
  /** The conversation's open requests, oldest first (`selectOpenRequests`):
   *  the approval, question, plan, form and link cards above the composer.
   *  A card goes when its request is resolved or withdrawn, never on its own
   *  click. */
  requests?: readonly AgentRequest[]
  /** The runtime conversation they are open in — where an approval's card
   *  reads the tool call it is about. */
  requestConversationId?: number | null
  /** Answer one (`respondToRequest` on the conversation's connection). A
   *  returned promise gives the card its in-flight state and inline failure. */
  onRespondRequest?: RequestAnswerer
  onFocus: (source?: "user" | "programmatic") => void
  onUserInteraction?: () => void
  /** Pass-through: see `MessageInput.onSend`. */
  onSend: (draft: PromptDraft, modeId?: string | null) => unknown
  onCancel: () => void
  /** Pass-through: see `MessageInput.isAdmitting`. */
  admitting?: boolean
  children: ReactNode
  modes?: SessionModeInfo[]
  configOptions?: SessionConfigOptionInfo[]
  modeLoading?: boolean
  configOptionsLoading?: boolean
  selectorsLoading?: boolean
  selectedModeId?: string | null
  onModeChange?: (modeId: string) => void
  onConfigOptionChange?: (configId: string, valueId: string) => void
  agentType?: AgentType | null
  /** Pass-through: see `ChatInput.nextAgent`. */
  nextAgent?: AgentType | null
  /** Pass-through: see `ChatInput.notices`. */
  notices?: ReactNode
  /** Pass-through: see `MessageInput.onSendHeld`. */
  onSendHeld?: (send: () => void) => void
  /** Pass-through: see `MessageInput.onAttachmentsHeld`. */
  onAttachmentsHeld?: (send: () => void) => void
  agentPicker?: ComposerAgentPicker | null
  availableCommands?: AvailableCommandInfo[] | null
  /** The prompt the agent predicts the user will send next; the empty
   *  composer offers it (see `MessageInput.promptSuggestion`). */
  promptSuggestion?: string | null
  attachmentTabId?: string | null
  /** Pass-through: see `MessageInput`. */
  folderPickerOverride?: ConversationFolderPickerOverride
  draftStorageKey?: string | null
  /** Pass-through: see `MessageInput.getSentHistory`. */
  getSentHistory?: () => string[]
  hideInput?: boolean
  /** Optional banner rendered in the composer dock, where the input sits.
   *  Used with `hideInput` to explain WHY the composer is unavailable (e.g.
   *  the agent failed to load this session) without hijacking the message
   *  area above. Renders nothing when omitted. */
  composerBanner?: ReactNode
  /** Optional read-only live-feedback notes list rendered just above the
   *  composer (see `FeedbackNotesDisplay`). Renders nothing when there are no
   *  notes for the current turn. */
  feedbackList?: ReactNode
  /** Open the live-feedback dialog from the composer "+" menu (hidden when
   *  omitted / feature off). */
  onAddFeedback?: () => void
  /** Grey out the live-feedback "+" entry when a note can't be sent right now. */
  feedbackAddDisabled?: boolean
  isActive?: boolean
  /** Show the composer's flowing active-session border (tiled multi-session
   *  active tab only). Threaded straight through to the composer. */
  showActiveFlow?: boolean
  queue?: QueuedMessage[]
  /** Pass-through: see `MessageInput.onEnqueue` (the third argument carries
   *  the handle of a prompt the backend holds). */
  onEnqueue?: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: { promptHandle?: PromptHandle | null }
  ) => void
  onQueueReorder?: (items: QueuedMessage[]) => void
  onQueueEdit?: (id: string) => void
  onQueueDelete?: (id: string) => void
  /** Insert one queued item into the RUNNING turn over the session's
   *  live-feedback channel; threaded straight through to the composer's
   *  queue list. See `ChatInputProps.onQueueSteer`. */
  onQueueSteer?: (id: string) => Promise<void> | void
  editingItemId?: string | null
  editingDraftText?: string | null
  editingDraftBlocks?: PromptInputBlock[] | null
  isEditingQueueItem?: boolean
  onSaveQueueEdit?: (draft: PromptDraft) => void
  onCancelQueueEdit?: () => void
  /** Send the draft into the RUNNING turn over the session's live-feedback
   *  channel. Present only for sessions with a working delivery channel;
   *  threaded straight through to the composer. `blocks` carries the full
   *  draft when it holds more than plain text (image attachments, file
   *  badges); `text` stays the recorded/display form. Must stay in sync with
   *  `MessageInputProps.onSteer` — the optional second parameter makes a
   *  stale one-arg declaration here assignable, so tsc would NOT catch a
   *  wrapper that silently drops the blocks. */
  onSteer?: (text: string, blocks?: PromptInputBlock[]) => Promise<void>
  /** Which channel `onSteer` rides (picks the composer's honest copy);
   *  threaded straight through. See `MessageInput`. */
  steerChannel?: "native" | "pull"
  /** Optional banner pinned to the top of the panel, above the message area
   *  (e.g. the "restart to apply" config-stale banner). Renders nothing when
   *  omitted. */
  topBanner?: ReactNode
  /** Optional deferred submit gate while connecting / initializing. */
  firstSendState?: FirstSendGate
  /** Content pushed into the docked composer from outside it — currently a
   *  quoted transcript selection. Cleared by the host via `onInjectConsumed`
   *  once the composer has taken it. */
  injectContent?: ComposerInjectContent | null
  onInjectConsumed?: () => void
  quoteComments?: ComposerQuoteCommentsBinding | null
  /** Pass-through: see `MessageInput.conversationId`. */
  conversationId?: number | null
  /** Live ACP connection id for session-scoped permission approvals. */
  connectionId?: string | null
  /** Give the chat column drag handles on its edges (`ChatWidthHandles`) and
   *  the window-edge gutter they need. Only for the conversation tab: a canvas
   *  card renders this shell inside the board's zoom transform, where the
   *  handles' layout maths would be off by the zoom factor, and a card has no
   *  window edge to keep clear. */
  resizableWidth?: boolean
  /** Pass-through: see `MessageInput.lazyMountComposer`. */
  lazyMountComposer?: boolean
  /** Immediate inline warning strip while web transport reconnects. */
  webReconnecting?: boolean
}

/** A shell with no way to answer (no connection): the card shows the
 *  failure inline. */
const noAnswerer: RequestAnswerer = () =>
  Promise.reject(new Error("no connection to answer the request on"))

type NoteDestination = Pick<
  ConversationShellProps,
  | "connectionId"
  | "requestConversationId"
  | "agentType"
  | "status"
  | "onEnqueue"
  | "onSteer"
  | "steerChannel"
  | "selectedModeId"
> & { source?: string | null; switching: boolean }

/** The approval was answered, but its note could not safely follow it.
 * Leave the text available for manual recovery without resending the answer. */
function UnsentRejectionNote({
  note,
  onDismiss,
}: {
  note: string
  onDismiss: () => void
}) {
  const t = useTranslations("Folder.chat")
  return (
    <div
      role="alert"
      className="mx-auto w-full chat-content-w px-4 pb-2 text-sm"
    >
      <div className="font-medium">{t("messageInput.steerNoteFailed")}</div>
      <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap select-text">
        {note}
      </pre>
      <button type="button" onClick={onDismiss}>
        {t("permissionDialog.rejectWithNoteCancel")}
      </button>
    </div>
  )
}

/** Only an applied decision may produce a follow-up. Claude and other
 * drivers which deliver native feedback already carry it in the answer. */
export function useToolRequestAnswer(
  respond: RequestAnswerer,
  destination: NoteDestination,
  recover: (note: string) => void
): RequestAnswerer {
  const latest = useRef<NoteDestination | null>(null)
  useLayoutEffect(() => {
    latest.current = destination
    return () => {
      latest.current = null
    }
  }, [destination])
  return useCallback(
    (request: AgentRequest, answer: RequestAnswer) => {
      const start = latest.current
      const result = respond(request, answer)
      if (
        !start ||
        request.type !== "approval" ||
        request.subject !== "tool" ||
        !start.agentType ||
        deliversToolFeedback(start.agentType) ||
        (answer.type !== "decline" && answer.type !== "option") ||
        !answer.feedback?.trim() ||
        !result
      )
        return result
      const note = answer.feedback.trim()
      const sameDestination = (now: NoteDestination | null): boolean =>
        now !== null &&
        !start.switching &&
        !now.switching &&
        start.connectionId != null &&
        start.connectionId === now.connectionId &&
        start.requestConversationId === now.requestConversationId &&
        start.agentType === now.agentType &&
        start.source === now.source &&
        (now.status === "prompting" || now.status === "connected")
      return result.then(async (outcome) => {
        if (outcome !== "applied") return outcome
        let current = latest.current
        if (!current || !sameDestination(current)) {
          if (
            current &&
            current.requestConversationId === start.requestConversationId
          )
            recover(note)
          return outcome
        }
        let held = null
        if (
          current.status === "prompting" &&
          current.steerChannel === "native" &&
          current.onSteer &&
          note.length <= 4000
        ) {
          try {
            await current.onSteer(note)
            return outcome
          } catch (error) {
            // A timeout could have delivered it. Only an explicit "no turn"
            // may be queued again, preserving an extension's held prompt.
            if (!isNoActiveTurnRejection(error)) {
              if (
                latest.current &&
                latest.current.requestConversationId ===
                  start.requestConversationId
              )
                recover(note)
              return outcome
            }
            held = heldPromptOf(error)
            current = latest.current
          }
        }
        if (current && sameDestination(current) && current.onEnqueue) {
          const mode = current.selectedModeId ?? null
          if (held)
            current.onEnqueue(draftFromDisplayCopy(held.display), mode, {
              promptHandle: held.handle,
            })
          else
            current.onEnqueue(
              { blocks: [{ type: "text", text: note }], displayText: note },
              mode
            )
        } else if (
          current?.requestConversationId === start.requestConversationId
        )
          recover(note)
        return outcome
      })
    },
    [respond, recover]
  )
}

export const ConversationShell = memo(function ConversationShell({
  status,
  promptCapabilities,
  defaultPath,
  agentName,
  claudeApiRetry,
  sessionFailures,
  onSessionFailureDismiss,
  remoteControl,
  onRemoteControlOff,
  pendingComputerAccess,
  requests,
  requestConversationId = null,
  onRespondRequest,
  onFocus,
  onUserInteraction,
  onSend,
  onCancel,
  admitting = false,
  children,
  modes,
  configOptions,
  modeLoading = false,
  configOptionsLoading = false,
  selectorsLoading = false,
  selectedModeId,
  onModeChange,
  onConfigOptionChange,
  agentType,
  nextAgent,
  notices,
  onSendHeld,
  onAttachmentsHeld,
  agentPicker,
  availableCommands,
  promptSuggestion,
  attachmentTabId,
  folderPickerOverride,
  draftStorageKey,
  getSentHistory,
  hideInput = false,
  composerBanner,
  feedbackList,
  onAddFeedback,
  feedbackAddDisabled,
  isActive,
  showActiveFlow,
  queue,
  onEnqueue,
  onQueueReorder,
  onQueueEdit,
  onQueueDelete,
  onQueueSteer,
  editingItemId,
  editingDraftText,
  editingDraftBlocks,
  isEditingQueueItem,
  onSaveQueueEdit,
  onCancelQueueEdit,
  onSteer,
  steerChannel,
  topBanner,
  firstSendState,
  injectContent,
  onInjectConsumed,
  quoteComments,
  conversationId,
  connectionId,
  resizableWidth = false,
  lazyMountComposer = false,
  webReconnecting = false,
}: ConversationShellProps) {
  const [selectionDockEl, setSelectionDockEl] = useState<HTMLDivElement | null>(
    null
  )

  const prompts = useMemo(
    () =>
      blockingPrompts(requests, requestConversationId, pendingComputerAccess),
    [requests, requestConversationId, pendingComputerAccess]
  )
  const [unsentNote, setUnsentNote] = useState<string | null>(null)
  const switching = Boolean(
    nextAgent || agentPicker?.next?.pending || agentPicker?.source?.next
  )
  const respond = useToolRequestAnswer(
    onRespondRequest ?? noAnswerer,
    {
      connectionId,
      requestConversationId,
      agentType,
      status,
      onEnqueue,
      onSteer,
      steerChannel,
      selectedModeId,
      source: agentPicker?.source?.value,
      switching,
    },
    setUnsentNote
  )
  const card = (request: AgentRequest, queued = 0) => (
    <RequestCard
      key={request.request_id}
      request={request}
      connectionId={connectionId}
      workspacePath={defaultPath ?? null}
      conversationId={requestConversationId}
      onRespond={respond}
      allowFeedback={Boolean(onEnqueue && !switching && connectionId)}
      agentType={agentType}
      queued={queued}
    />
  )
  return (
    <SelectionActionDockProvider value={selectionDockEl}>
      {/* The gutter keeps the chat column (transcript and composer alike) off
          the window edge, so its width handles stay grabbable at any width. It
          comes with the `chat-shell` container: a narrow one drops the column's
          own padding for the gutter (`CHAT_DOCK_PX`, `THREAD_ROW`), which without
          a gutter (the phone UI, a canvas card) would leave no margin at all. */}
      <div
        className={cn(
          "relative flex h-full min-h-0 flex-col",
          // Keep the notice above the transcript scrollable in a short split.
          prompts?.permission &&
            "[.stacked-ask_&>[data-decor-part=notice]]:max-h-1/2 [.stacked-ask_&>[data-decor-part=notice]]:overflow-y-auto",
          resizableWidth && "@container/chat-shell"
        )}
        style={resizableWidth ? chatGutterStyle : undefined}
      >
        {topBanner}

        {/* Above the transcript, not down in the composer dock: Remote Control
          is the session's standing state, and pinning it here keeps it still
          while the messages scroll under it. The dock below is for things that
          come and go with the turn or the connection
          (`ComposerStatusStrips`). Work running past a turn — background
          tasks, sub-agents, delegations — is the transcript's live activity
          row's "N running" (`MessageListView`'s `liveRuns`). */}
        {remoteControl && (
          <RemoteControlStrip
            remoteControl={remoteControl}
            onTurnOff={onRemoteControlOff}
            canTurnOff={status === "connected"}
          />
        )}

        <div
          className={cn(
            "flex-1 min-h-0 overflow-hidden",
            resizableWidth && "relative"
          )}
        >
          {children}
          {resizableWidth && <ChatWidthHandles />}
        </div>

        {/* Composer dock. Blocking prompt cards (permission, question,
          ask-question, plan-approval) sit in normal flow just above the
          feedback list and input so they shrink the message list instead of
          covering it, while staying aligned to the chat column width. When the
          mobile keyboard shrinks the shell, the prompt region scrolls instead
          of clipping focused inputs or pushing the composer off screen. */}
        <div className="flex min-h-0 flex-col">
          {prompts && (
            <BlockingPromptScrollArea>
              {pendingComputerAccess && (
                <div
                  className={cn(
                    "mx-auto w-full chat-content-w pb-3",
                    CHAT_DOCK_PX
                  )}
                >
                  <ComputerAccessCard
                    key={pendingComputerAccess.id}
                    request={pendingComputerAccess}
                  />
                </div>
              )}
              {prompts.permission && (
                <div className="mx-auto w-full chat-content-w px-4 pb-3">
                  <MarkdownImageProvider rootPath={defaultPath ?? null}>
                    {card(prompts.permission, prompts.queued)}
                  </MarkdownImageProvider>
                </div>
              )}
              {prompts.question && (
                <div className="mx-auto w-full chat-content-w px-4 pb-3">
                  {card(prompts.question)}
                </div>
              )}
              {prompts?.plan && (
                <div
                  className={cn("mx-auto w-full chat-content-w", CHAT_DOCK_PX)}
                >
                  <MarkdownImageProvider rootPath={defaultPath ?? null}>
                    {card(prompts.plan)}
                  </MarkdownImageProvider>
                </div>
              )}
              {prompts?.form && (
                <div
                  className={cn("mx-auto w-full chat-content-w", CHAT_DOCK_PX)}
                >
                  <MarkdownImageProvider rootPath={defaultPath ?? null}>
                    {card(prompts.form)}
                  </MarkdownImageProvider>
                </div>
              )}
            </BlockingPromptScrollArea>
          )}

          <div className="shrink-0">
            {unsentNote && (
              <UnsentRejectionNote
                note={unsentNote}
                onDismiss={() => setUnsentNote(null)}
              />
            )}
            {composerBanner && (
              <div
                className={cn(
                  "mx-auto w-full chat-content-w pb-2",
                  CHAT_DOCK_PX
                )}
              >
                {composerBanner}
              </div>
            )}

            {!hideInput && feedbackList && (
              <div
                className={cn("mx-auto w-full chat-content-w", CHAT_DOCK_PX)}
              >
                {feedbackList}
              </div>
            )}

            {!hideInput && (
              <div className="mx-auto w-full chat-content-w">
                <div className="relative">
                  <ChatInput
                    status={status}
                    firstSendState={firstSendState}
                    promptCapabilities={promptCapabilities}
                    defaultPath={defaultPath}
                    agentName={agentName}
                    onFocus={onFocus}
                    onUserInteraction={onUserInteraction}
                    onSend={onSend}
                    onCancel={onCancel}
                    admitting={admitting}
                    modes={modes}
                    configOptions={configOptions}
                    modeLoading={modeLoading}
                    configOptionsLoading={configOptionsLoading}
                    selectorsLoading={selectorsLoading}
                    selectedModeId={selectedModeId}
                    onModeChange={onModeChange}
                    onConfigOptionChange={onConfigOptionChange}
                    agentType={agentType}
                    nextAgent={nextAgent}
                    notices={notices}
                    onSendHeld={onSendHeld}
                    onAttachmentsHeld={onAttachmentsHeld}
                    agentPicker={agentPicker}
                    availableCommands={availableCommands}
                    promptSuggestion={promptSuggestion}
                    attachmentTabId={attachmentTabId}
                    folderPickerOverride={folderPickerOverride}
                    draftStorageKey={draftStorageKey}
                    getSentHistory={getSentHistory}
                    isActive={isActive}
                    showActiveFlow={showActiveFlow}
                    queue={queue}
                    onEnqueue={onEnqueue}
                    onQueueReorder={onQueueReorder}
                    onQueueEdit={onQueueEdit}
                    onQueueDelete={onQueueDelete}
                    onQueueSteer={onQueueSteer}
                    editingItemId={editingItemId}
                    editingDraftText={editingDraftText}
                    editingDraftBlocks={editingDraftBlocks}
                    isEditingQueueItem={isEditingQueueItem}
                    onSaveQueueEdit={onSaveQueueEdit}
                    onCancelQueueEdit={onCancelQueueEdit}
                    onSteer={onSteer}
                    steerChannel={steerChannel}
                    onAddFeedback={onAddFeedback}
                    feedbackAddDisabled={feedbackAddDisabled}
                    injectContent={injectContent}
                    onInjectConsumed={onInjectConsumed}
                    quoteComments={quoteComments}
                    conversationId={conversationId}
                    lazyMountComposer={lazyMountComposer}
                  />
                  <div
                    ref={setSelectionDockEl}
                    data-selection-dock-slot=""
                    className="pointer-events-none absolute inset-0 z-30 flex items-center"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <ComposerStatusStrips
          status={status}
          claudeApiRetry={claudeApiRetry}
          sessionFailures={sessionFailures}
          onSessionFailureDismiss={onSessionFailureDismiss}
          webReconnecting={webReconnecting}
        />
      </div>
    </SelectionActionDockProvider>
  )
})

ConversationShell.displayName = "ConversationShell"
