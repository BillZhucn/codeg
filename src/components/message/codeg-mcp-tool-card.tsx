"use client"

/**
 * Inline card for the codeg-mcp *workbench* companion tools — `get_session_info`,
 * `task_progress`, `task_complete`, `create_automation`, `create_work_task` and
 * `resume_delegation` and `steer_delegation`.
 *
 * One collapsed line framed around what the agent was actually doing ("读取会话
 * #2122", "进度：tests passing", "任务完成 · 成功"), with a status badge and an
 * inline expansion for the result text — for a work-task report, the whole
 * report plus what the board did with it. Deliberately the same shape and visual
 * language as `DelegationStatusRow` so every codeg-mcp
 * companion reads as one family in the transcript instead of these five landing
 * on the generic tool shell as a raw `{"message": "…"}` argument dump.
 *
 * Parsing lives in `@/lib/codeg-mcp-tool` — it handles the per-host argument
 * wrapping and result envelopes, so this component is presentation-only.
 */

import { useContext, useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowUpRight,
  BellOff,
  BookOpen,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheckBig,
  ClipboardList,
  GitPullRequest,
  List,
  PlayCircle,
  RotateCcw,
  Send,
  Signpost,
  SlidersHorizontal,
} from "lucide-react"

import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import {
  parseCodegMcpToolCall,
  type CodegMcpWorkbenchTool,
  type TaskReportAck,
} from "@/lib/codeg-mcp-tool"
import type { ToolCallState } from "@/lib/adapters/ai-elements-adapter"
import { MessageResponse } from "@/components/ai-elements/message"
import { SessionLinkButton } from "@/components/ai-elements/session-link-button"
import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"
import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import {
  RowChevron,
  RowFigure,
} from "@/components/message/activity/activity-row"
import { StatusFigure } from "@/components/message/activity/step-visuals"
import { StatusBadge } from "@/components/message/delegation-status-badge"
import { SessionInfoPreviewPanel } from "@/components/message/session-info-preview-panel"
import { ShimmerText } from "@/components/ui/shimmer-text"

const POSITIVE_INTEGER_ID = /^[1-9]\d*$/
const MAX_CONVERSATION_ID = 0x7fff_ffff

function parsePositiveSessionId(raw: string | null): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!POSITIVE_INTEGER_ID.test(trimmed)) return null
  const id = Number(trimmed)
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CONVERSATION_ID) {
    return null
  }
  return id
}

interface Props {
  /** Canonical tool name — selects the label, icon and argument to state. */
  tool: CodegMcpWorkbenchTool
  /** Raw JSON arguments the agent sent to the tool. */
  input?: string | null
  output?: string | null
  errorText?: string | null
  state?: ToolCallState
  /** `timeline`: drawn on the activity timeline's rail — the rail's ring
   *  carries the icon and the status, so the row drops both and its frame. */
  layout?: "card" | "timeline"
}

export const CODEG_MCP_TOOL_ICONS: Record<
  CodegMcpWorkbenchTool,
  typeof BookOpen
> = {
  get_session_info: BookOpen,
  get_agent_options: SlidersHorizontal,
  list_sessions: List,
  send_session_message: Send,
  watch_pull_request: GitPullRequest,
  unwatch_pull_request: BellOff,
  watch_workflow_run: PlayCircle,
  unwatch_workflow_run: BellOff,
  task_progress: Signpost,
  task_complete: CircleCheckBig,
  create_automation: CalendarClock,
  create_work_task: ClipboardList,
  resume_delegation: RotateCcw,
  steer_delegation: Send,
}

/** The panel's Markdown blocks: the report and the result share one look,
 *  each scrolling past its cap on the overlay scrollbars (its code blocks
 *  grow inside it instead of scrolling on their own). */
function MarkdownBlock({ children }: { children: string }) {
  return (
    <ScrollArea className="max-h-80">
      <div className="prose prose-sm max-w-none break-words text-xs dark:prose-invert [&_ol]:list-inside [&_ul]:list-inside">
        <MessageResponse>{children}</MessageResponse>
      </div>
    </ScrollArea>
  )
}

/** Plain pre-wrapped output for raw `get_session_info` fallback text so
 *  single newlines and lines like `=` are never interpreted as Markdown. */
function PlainOutputBlock({ children }: { children: string }) {
  return (
    <ScrollArea className="max-h-80">
      <pre
        dir="auto"
        data-testid="plain-tool-output"
        className="whitespace-pre-wrap break-words rounded-md bg-muted/40 px-2.5 py-2 font-mono text-xs leading-5 text-foreground/90"
      >
        {children}
      </pre>
    </ScrollArea>
  )
}

/**
 * What the board did with a work-task report, in the reader's words, where the
 * transcript only has `{"recorded":true}`. A refusal keeps the companion's own
 * reason: it is the only account of why the report went nowhere.
 */
function TaskAckLine({ ack }: { ack: TaskReportAck }) {
  const t = useTranslations("Folder.chat.codegMcpTool")
  if (ack.recorded) {
    return (
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <Check className="h-3.5 w-3.5 shrink-0" />
        <span>{t("ackRecorded")}</span>
      </div>
    )
  }
  return (
    <div className="flex items-start gap-1.5 text-tone-warning">
      <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {ack.note
          ? t("ackNotRecordedWithReason", { reason: ack.note })
          : t("ackNotRecorded")}
      </span>
    </div>
  )
}

export function CodegMcpToolCard({
  tool,
  input,
  output,
  errorText,
  state,
  layout = "card",
}: Props) {
  const timeline = layout === "timeline"
  const t = useTranslations("Folder.chat.codegMcpTool")
  const openSession = useContext(SessionLinkOpenerContext)
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()

  const model = useMemo(
    () => parseCodegMcpToolCall({ tool, input, output, errorText, state }),
    [tool, input, output, errorText, state]
  )

  const sessionId = useMemo(
    () =>
      tool === "get_session_info" ? parsePositiveSessionId(model.detail) : null,
    [tool, model.detail]
  )
  const showsSessionPreview = sessionId !== null
  const targetSessionId = useMemo(
    () =>
      tool === "send_session_message"
        ? parsePositiveSessionId(model.targetSession)
        : null,
    [tool, model.targetSession]
  )
  const showSendTargetLink = openSession !== null && targetSessionId !== null
  const targetSessionRef = useMemo<ReferenceAttrs | null>(() => {
    if (targetSessionId == null) return null
    return {
      refType: "session",
      id: String(targetSessionId),
      label: `#${targetSessionId}`,
      uri: `codeg://session/${targetSessionId}`,
      meta: null,
    }
  }, [targetSessionId])

  const label = useMemo(() => {
    switch (tool) {
      case "get_session_info":
        return model.detail
          ? t("getSessionInfo", { session: `#${model.detail}` })
          : t("getSessionInfoNoId")
      case "get_agent_options":
        if (model.detail && model.model) {
          return t("getAgentOptionsWithModel", {
            agent: model.detail,
            model: model.model,
          })
        }
        return model.detail
          ? t("getAgentOptions", { agent: model.detail })
          : t("getAgentOptionsNoAgent")
      case "list_sessions":
        return model.detail
          ? t("listSessionsWithFilter", { filter: model.detail })
          : t("listSessions")
      case "send_session_message": {
        const target = model.targetSession ? `#${model.targetSession}` : null
        if (target && model.detail) {
          return t("sendSessionMessageWithText", {
            session: target,
            message: model.detail,
          })
        }
        return target
          ? t("sendSessionMessage", { session: target })
          : t("sendSessionMessageNoTarget")
      }
      case "watch_pull_request":
        return model.detail
          ? t("watchPullRequest", { target: model.detail })
          : t("watchPullRequestNoTarget")
      case "unwatch_pull_request":
        if (model.unwatchAll) return t("unwatchPullRequestAll")
        return model.detail
          ? t("unwatchPullRequest", { target: model.detail })
          : t("unwatchPullRequestNoTarget")
      case "watch_workflow_run":
        return model.detail
          ? t("watchWorkflowRun", { target: model.detail })
          : t("watchWorkflowRunNoTarget")
      case "unwatch_workflow_run":
        if (model.unwatchAll) return t("unwatchWorkflowRunAll")
        return model.detail
          ? t("unwatchWorkflowRun", { target: model.detail })
          : t("unwatchWorkflowRunNoTarget")
      case "task_progress":
        return model.detail
          ? t("taskProgress", { message: model.detail })
          : t("taskProgressNoMessage")
      case "task_complete": {
        // The verdict is the headline; the summary rides along when the agent
        // supplied one (it is optional in the schema).
        const verdict = model.verdict
          ? t(`verdict.${model.verdict}`)
          : t("verdict.unknown")
        return model.detail
          ? t("taskCompleteWithSummary", { verdict, summary: model.detail })
          : t("taskComplete", { verdict })
      }
      case "create_automation":
        return model.detail
          ? t("createAutomation", { name: model.detail })
          : t("createAutomationNoName")
      case "create_work_task":
        return model.detail
          ? t("createWorkTask", { title: model.detail })
          : t("createWorkTaskNoTitle")
      case "resume_delegation":
        return model.detail
          ? t("resumeDelegation", { task: model.detail })
          : t("resumeDelegationNoId")
      case "steer_delegation":
        return model.detail
          ? t("steerDelegation", { message: model.detail })
          : t("steerDelegationNoMessage")
    }
  }, [t, tool, model])

  const Icon = CODEG_MCP_TOOL_ICONS[tool]
  const isError = model.status === "err"
  const isRunning = model.status === "running"
  const resultText = model.resultText?.trim() ?? ""
  const prompt = model.prompt?.trim() ?? ""
  const watchNote = model.watchNote?.trim() ?? ""
  const attachments = model.attachments
  // The progress message / completion summary / message sent to a sub-agent,
  // which the row cuts off at one line — the panel is where it can be read
  // whole.
  const report =
    tool === "task_progress" ||
    tool === "task_complete" ||
    tool === "steer_delegation" ||
    tool === "send_session_message"
      ? (model.detail ?? "")
      : ""
  const ack = model.ack
  // A still-running call has nothing to reveal yet, except what it was sent
  // (or an inline session preview when `get_session_info` already knows its
  // numeric session id): an authoring call's prompt is worth auditing and a
  // work-task report is worth reading in full, and both arrive with the
  // arguments, long before any result. Past that, anything that came back is
  // worth a look.
  const expandable =
    showsSessionPreview ||
    targetSessionId !== null ||
    resultText !== "" ||
    prompt !== "" ||
    watchNote !== "" ||
    attachments.length > 0 ||
    report !== "" ||
    ack !== null

  // `title` restores the full text on hover: a long progress message or task
  // summary is CSS-truncated here, and the panel below has to be opened to
  // read it.
  const row = timeline ? (
    // Laid out like the timeline's other rows: the chevron follows the label,
    // a failure is the word at the end (the ring carries the icon), and the
    // label is in the light ink of the delegation checks it sits among.
    <>
      <span className="flex min-w-0 items-start gap-1">
        <ShimmerText
          active={isRunning}
          title={label}
          className={cn(
            "min-w-0 truncate font-medium",
            !isRunning && "text-muted-foreground"
          )}
        >
          {label}
        </ShimmerText>
        {expandable ? <RowChevron open={expanded} /> : null}
      </span>
      {isError ? (
        <RowFigure>
          <StatusFigure status="failed" />
        </RowFigure>
      ) : null}
    </>
  ) : (
    <>
      <Icon
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          isError ? "text-destructive" : "text-muted-foreground"
        )}
      />
      {/* The label as wide as its words, in the room it fills: a running
          label's light crosses its box. */}
      <span className="flex min-w-0 flex-1">
        <ShimmerText
          active={isRunning}
          title={label}
          className="min-w-0 truncate text-xs font-medium text-foreground"
        >
          {label}
        </ShimmerText>
      </span>
      <StatusBadge status={model.status} />
      {expandable ? (
        expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )
      ) : null}
    </>
  )

  const sendTargetButton = showSendTargetLink ? (
    <button
      type="button"
      data-session-link={targetSessionId}
      title={t("openSessionTarget", { session: `#${targetSessionId}` })}
      aria-label={t("openSessionTarget", {
        session: `#${targetSessionId}`,
      })}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        openSession(targetSessionId)
      }}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm border border-border/70 bg-muted/40 px-1.5 py-0.5 text-3xs font-medium leading-none text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        !timeline && "me-2"
      )}
    >
      <span className="tabular-nums">{`#${targetSessionId}`}</span>
      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden />
    </button>
  ) : null

  const headerPrimary = expandable ? (
    <button
      type="button"
      onClick={() => setExpanded((v) => !v)}
      aria-expanded={expanded}
      // Only reference the panel while it is mounted — it is kept out of the
      // collapsed tree so the Markdown / session preview renderer isn't
      // paid for unopened rows.
      aria-controls={expanded ? panelId : undefined}
      className={cn(
        "flex text-start",
        showSendTargetLink ? "min-w-0 flex-1" : "w-full",
        timeline
          ? "activity-row-toggle group/row min-w-0 cursor-pointer items-start rounded-sm py-0.5 text-sm leading-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : "cursor-pointer items-center gap-2 px-3 py-2 transition-colors hover:bg-muted/50"
      )}
    >
      {row}
    </button>
  ) : (
    <div
      className={cn(
        "flex",
        showSendTargetLink ? "min-w-0 flex-1" : "w-full",
        timeline
          ? "min-w-0 items-start py-0.5 text-sm leading-6"
          : "items-center gap-2 px-3 py-2"
      )}
    >
      {row}
    </div>
  )

  return (
    <div
      data-testid="codeg-mcp-tool-card"
      data-tool={tool}
      className={cn(
        "text-xs",
        !timeline && "overflow-hidden rounded-lg border ws-msg-card",
        !timeline &&
          (isError
            ? "border-destructive/30 bg-destructive/5"
            : "border-border bg-card")
      )}
    >
      {showSendTargetLink ? (
        <div
          className={cn(
            "flex w-full min-w-0",
            timeline ? "items-center gap-1.5" : "items-center"
          )}
        >
          {headerPrimary}
          {sendTargetButton}
        </div>
      ) : (
        headerPrimary
      )}
      {expandable && expanded && (
        <div
          id={panelId}
          className={cn(
            "flex flex-col",
            showsSessionPreview ? "overflow-hidden p-0" : "gap-2 px-3 py-2",
            timeline
              ? "mt-1 mb-1.5 rounded-lg bg-activity-surface ws-msg-card ws-msg-panel"
              : "border-t border-border"
          )}
        >
          {/* The instruction the automation / board task will run. Shown as
              plain pre-wrapped text, NOT Markdown: it is an argument the user
              is auditing, so it must read exactly as it was sent. */}
          {targetSessionId !== null && targetSessionRef && (
            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <span>{t("targetSessionLabel")}</span>
              {openSession ? (
                <SessionLinkButton
                  reference={targetSessionRef}
                  sessionId={targetSessionId}
                  openSession={openSession}
                />
              ) : (
                <ReferenceBadge data={targetSessionRef} openable />
              )}
            </div>
          )}
          {prompt !== "" && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("promptLabel")}
              </div>
              <ScrollArea className="max-h-40 rounded-md bg-muted/40">
                <div className="whitespace-pre-wrap break-words px-2 py-1.5 text-xs text-foreground/90">
                  {prompt}
                </div>
              </ScrollArea>
            </div>
          )}
          {watchNote !== "" && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("watchNoteLabel")}
              </div>
              <div className="whitespace-pre-wrap break-words rounded-md bg-muted/40 px-2 py-1.5 text-xs text-foreground/90">
                {watchNote}
              </div>
            </div>
          )}
          {/* The files handed to the board task, as the paths that were sent:
              the result only says how many made it in. */}
          {attachments.length > 0 && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("attachmentsLabel")}
              </div>
              <ul className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2 py-1.5 font-mono text-xs text-foreground/90">
                {attachments.map((path) => (
                  <li key={path} className="break-all">
                    {path}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {/* The report through the chat's Markdown renderer, as the task
              drawer shows the same summary: the agent writes it the way it
              writes anything else — `code`, bullets, bold. */}
          {model.optionSummary ? (
            <div className="font-mono text-3xs text-muted-foreground">
              {model.optionSummary}
            </div>
          ) : null}
          {report !== "" && <MarkdownBlock>{report}</MarkdownBlock>}
          {ack && <TaskAckLine ack={ack} />}
          {showsSessionPreview ? (
            <SessionInfoPreviewPanel
              conversationId={sessionId}
              rawOutput={resultText || null}
              isError={isError}
            />
          ) : (
            resultText !== "" &&
            (tool === "get_session_info" || tool === "get_agent_options" ? (
              <PlainOutputBlock>{resultText}</PlainOutputBlock>
            ) : (
              <MarkdownBlock>{resultText}</MarkdownBlock>
            ))
          )}
        </div>
      )}
    </div>
  )
}
