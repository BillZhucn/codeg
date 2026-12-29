import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import { memo, useState, type ReactNode } from "react"
import type {
  AgentType,
  ConnectionStatus,
  PendingPlanApprovalState,
  PendingQuestionState,
  PlanApprovalAnswer,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptHandle,
  PromptInputBlock,
  QuestionAnswer,
  SessionConfigOptionInfo,
  SessionFailureRecord,
  SessionModeInfo,
  AvailableCommandInfo,
  RemoteControlInfo,
} from "@/lib/types"
import { ComposerStatusStrips } from "@/components/chat/composer-status-strips"
import { RemoteControlStrip } from "@/components/chat/remote-control-strip"
import type {
  PendingPermission,
  PendingQuestion,
  ClaudeApiRetryState,
} from "@/contexts/acp-connections-context"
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
import { PermissionDialog } from "@/components/chat/permission-dialog"
import { ComputerAccessCard } from "@/components/chat/computer-access-card"
import type { ComputerAccessRequest } from "@/lib/computer/types"
import { BlockingPromptScrollArea } from "@/components/chat/blocking-prompt-scroll-area"
import { QuestionDialog } from "@/components/chat/question-dialog"
import { AskQuestionCard } from "@/components/chat/ask-question-card"
import { PlanApprovalCard } from "@/components/chat/plan-approval-card"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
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
  pendingPermission: PendingPermission | null
  pendingComputerAccess?: ComputerAccessRequest
  pendingQuestion: PendingQuestion | null
  /** Awaiting-answer multiple-choice `ask_user_question`. */
  pendingAskQuestion: PendingQuestionState | null
  /** Awaiting-decision Grok `exit_plan_mode` approval. */
  pendingPlanApproval: PendingPlanApprovalState | null
  onFocus: (source?: "user" | "programmatic") => void
  onUserInteraction?: () => void
  onSend: (draft: PromptDraft, modeId?: string | null) => void
  onCancel: () => void
  /** Pass-through: see `MessageInput.isAdmitting`. */
  admitting?: boolean
  /** A returned promise gives the card its in-flight state and inline
   *  failure (see `PermissionDialog` / `QuestionDialog`). */
  onRespondPermission: (
    requestId: string,
    optionId: string
  ) => void | Promise<void>
  onRejectPermissionWithNote?: (
    requestId: string,
    optionId: string,
    message: string
  ) => Promise<void>
  onAnswerQuestion: (answer: string) => void | Promise<void>
  onAnswerAskQuestion: (
    questionId: string,
    answer: QuestionAnswer
  ) => void | Promise<void>
  onAnswerPlanApproval: (
    approvalId: string,
    answer: PlanApprovalAnswer
  ) => void | Promise<void>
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
  /** Pass-through: see `MessageInput.agentPicker`. */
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
  pendingPermission,
  pendingComputerAccess,
  pendingQuestion,
  pendingAskQuestion,
  pendingPlanApproval,
  onFocus,
  onUserInteraction,
  onSend,
  onCancel,
  admitting = false,
  onRespondPermission,
  onRejectPermissionWithNote,
  onAnswerQuestion,
  onAnswerAskQuestion,
  onAnswerPlanApproval,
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

  const hasBlockingPrompt = Boolean(
    pendingComputerAccess ||
    pendingPermission ||
    pendingQuestion ||
    (pendingAskQuestion && pendingAskQuestion.questions.length > 0) ||
    pendingPlanApproval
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
          {hasBlockingPrompt && (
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
              {pendingPermission && (
                <div className="mx-auto w-full chat-content-w px-4 pb-3">
                  {/* Below the transcript, so outside its image scope: a request or a
                    plan names local images the way a reply does, against the same
                    folder. */}
                  <MarkdownImageProvider rootPath={defaultPath ?? null}>
                    <PermissionDialog
                      permission={pendingPermission}
                      onRespond={onRespondPermission}
                      onRejectWithNote={onRejectPermissionWithNote}
                      agentType={agentType}
                      connectionId={connectionId}
                      workspacePath={defaultPath ?? null}
                    />
                  </MarkdownImageProvider>
                </div>
              )}
              {pendingQuestion && (
                <div className="mx-auto w-full chat-content-w px-4 pb-3">
                  <QuestionDialog
                    question={pendingQuestion}
                    onAnswer={onAnswerQuestion}
                  />
                </div>
              )}
              {pendingAskQuestion &&
                pendingAskQuestion.questions.length > 0 && (
                  <div
                    className={cn(
                      "mx-auto w-full chat-content-w",
                      CHAT_DOCK_PX
                    )}
                  >
                    <AskQuestionCard
                      question={pendingAskQuestion}
                      onAnswer={onAnswerAskQuestion}
                    />
                  </div>
                )}
              {pendingPlanApproval && (
                <div
                  className={cn("mx-auto w-full chat-content-w", CHAT_DOCK_PX)}
                >
                  {/* key on approval_id so the card always remounts (fresh in-flight /
                    feedback state) if the slot is ever reused for a new approval. */}
                  <MarkdownImageProvider rootPath={defaultPath ?? null}>
                    <PlanApprovalCard
                      key={pendingPlanApproval.approval_id}
                      approval={pendingPlanApproval}
                      onAnswer={onAnswerPlanApproval}
                    />
                  </MarkdownImageProvider>
                </div>
              )}
            </BlockingPromptScrollArea>
          )}

          <div className="shrink-0">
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
