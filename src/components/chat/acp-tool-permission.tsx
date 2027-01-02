"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ShieldAlert,
  ShieldPlus,
  Sparkles,
  Terminal,
  ListTodo,
  Compass,
  FileText,
  Globe,
  GlobeLock,
  Search,
  KeyRound,
  Loader2,
  MessageSquareText,
  XCircle,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { UnifiedDiffPreview } from "@/components/diff/unified-diff-preview"
import { MessageResponse } from "@/components/ai-elements/message"
import type { PermissionOptionInfo } from "@/lib/types"
import {
  acpAntigravityAddPermissionRule,
  acpAntigravityInspectPermissionRules,
} from "@/lib/api"
import {
  dismissAntigravityRulePromotion,
  getAntigravityRuleApprovalCount,
  markAntigravityRulePromoted,
  recordManualAntigravityApproval,
  shouldProactivelySuggestRule,
} from "@/lib/antigravity-rule-frequency"
import { toErrorMessage } from "@/lib/app-error"
import {
  BlockingCardCollapseButton,
  isPromiseLike,
  useBlockingCardCollapse,
  useBlockingCardResponse,
} from "@/components/chat/blocking-card-collapse"
import { revealElementInNearestScroller } from "@/components/chat/blocking-prompt-scroll-area"
import { blurFocusedDescendant } from "@/lib/blur-focused-element"
import { PermissionAnswerRefusedError } from "@/lib/extensions/acp-compat"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  buildPermissionRejectionMessage,
  parsePermissionOptionChanges,
  parsePermissionToolCall,
  suggestAntigravityPermissionRules,
  summarizePermissionRequestForQuote,
  type PermissionChangeScope,
  type PermissionInputField,
  type PermissionOptionChange,
} from "@/lib/permission-request-acp"
import { useAgentVocabulary } from "@/hooks/use-agent-vocabulary"
import type {
  AgentType,
  AntigravityPermissionBucket,
  AntigravityPermissionScope,
  AntigravityRuleInspection,
  AntigravityRuleLabelKind,
  AntigravityRuleRiskLevel,
  AntigravityRuleScopeExplanationKind,
} from "@/lib/types"

const RULE_ACTION_PREFIXES = [
  "command(",
  "mcp(",
  "read_file(",
  "write_file(",
  "read_url(",
  "execute_url(",
  "download_url(",
] as const

interface NormalizedRuleSuggestion {
  rule: string
  labelKind: AntigravityRuleLabelKind
  riskLevel: AntigravityRuleRiskLevel
  explanationKind: AntigravityRuleScopeExplanationKind | null
  explanationArg: string | null
}

function isBroadLocalLabel(labelKind: AntigravityRuleLabelKind): boolean {
  return (
    labelKind === "command" ||
    labelKind === "mcp_server" ||
    labelKind === "directory" ||
    labelKind === "url_host"
  )
}

function buildRuleCompletions(
  draft: string,
  ctx: AntigravityRuleInspection["completion_context"] | null
): string[] {
  const candidates: string[] = [...RULE_ACTION_PREFIXES]
  if (ctx?.mcp_server) {
    if (ctx.mcp_tool) {
      candidates.unshift(`mcp(${ctx.mcp_server}/${ctx.mcp_tool})`)
    }
    candidates.unshift(`mcp(${ctx.mcp_server}/*)`)
  }
  if (ctx && ctx.command_tokens.length > 0) {
    if (ctx.command_tokens.length >= 2) {
      candidates.unshift(
        `command(${ctx.command_tokens[0]} ${ctx.command_tokens[1]})`
      )
    }
    candidates.unshift(`command(${ctx.command_tokens[0]})`)
  }
  if (ctx) {
    for (const filePath of ctx.file_paths) {
      candidates.push(`read_file(${filePath})`)
      candidates.push(`write_file(${filePath})`)
    }
    if (ctx.url_host) {
      candidates.unshift(`read_url(${ctx.url_host})`)
    }
  }
  const seen = new Set<string>()
  const unique: string[] = []
  for (const item of candidates) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    unique.push(item)
  }
  const query = draft.trim().toLowerCase()
  const filtered = query
    ? unique.filter((item) => {
        const lower = item.toLowerCase()
        return lower !== query && lower.includes(query)
      })
    : unique
  return filtered.slice(0, 8)
}

/** Only ACP drivers which retain native permission details supply this.
 * Native agent requests use the normalized approval view instead. */
export interface PendingPermission {
  request_id: string
  tool_call: unknown
  options: PermissionOptionInfo[]
  queued?: number
}

interface PermissionDialogProps {
  permission: PendingPermission | null
  /**
   * Answer the request. A host that returns a promise gets the in-flight
   * state: the card stays open and its options wait until the promise
   * settles, and a rejection shows inline with the options usable again —
   * save a `PermissionAnswerRefusedError`, which the host has already told
   * the person about: the options come back, with no inline error. A host
   * that returns nothing keeps the card as it was: fire and forget.
   */
  onRespond: (requestId: string, optionId: string) => void | Promise<void>
  onRejectWithNote?: (
    requestId: string,
    optionId: string,
    message: string
  ) => Promise<void>
  /**
   * Which agent asked. Only used to localise option labels an agent hardcodes
   * in one language (`deepseek-acp` ships Simplified Chinese with no locale
   * switch); optional so a caller with no agent in scope keeps today's verbatim
   * rendering.
   */
  agentType?: AgentType | null
  connectionId?: string | null
  workspacePath?: string | null
}

function formatKindLabel(kind: string, fallbackLabel: string): string {
  const normalized = kind.replace(/_/g, " ").trim()
  return normalized.length > 0 ? normalized : fallbackLabel
}

/**
 * i18n key naming how long a change lasts (see `PermissionChangeScope`).
 * `as const` keeps the literal key types `t()` requires; `satisfies` keeps the
 * map exhaustive as scopes are added.
 */
const CHANGE_SCOPE_LABEL_KEYS = {
  session: "changeScopeSession",
  process: "changeScopeProcess",
  user: "changeScopeUser",
  project: "changeScopeProject",
  project_local: "changeScopeProjectLocal",
  persistent: "changeScopePersistent",
} as const satisfies Record<PermissionChangeScope, string>

function PermissionInputFieldList({
  fields,
}: {
  fields: PermissionInputField[]
}) {
  return (
    <dl className="space-y-1.5">
      {fields.map((field) => (
        <div
          key={JSON.stringify(field.path)}
          className={
            field.multiline
              ? "space-y-0.5"
              : "flex flex-wrap items-start gap-x-2 gap-y-0.5"
          }
        >
          <dt
            className="max-w-full shrink-0 break-all font-mono text-muted-foreground"
            dir="ltr"
          >
            {field.path.map((name, index) => (
              <span key={index}>
                {index > 0 && (
                  <span aria-hidden className="px-0.5 opacity-60">
                    ›
                  </span>
                )}
                {name}
              </span>
            ))}
          </dt>
          <dd
            className={
              field.multiline
                ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-1.5 text-foreground/90"
                : "min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground/90"
            }
          >
            {field.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function AcpToolPermission({
  permission,
  onRespond,
  onRejectWithNote,
  agentType,
  connectionId,
  workspacePath,
}: PermissionDialogProps) {
  const t = useTranslations("Folder.chat.permissionDialog")
  const vocabulary = useAgentVocabulary(agentType)
  const parsed = useMemo(
    () => parsePermissionToolCall(permission?.tool_call),
    [permission?.tool_call]
  )
  // Both the grant list and the buttons below read this, so the two never
  // disagree about what an option is called.
  const options = useMemo(
    () => vocabulary.permissionOptions(permission?.options ?? []),
    [permission?.options, vocabulary]
  )
  // What each option would actually grant, keyed by option id. Empty for every
  // agent that ships no option-level `_meta.permission` — which, on the pinned
  // adapter versions, is ALL of them: codex dropped `changes[]` in 1.7.0 and
  // claude in 0.73.0, both moving the grant text into the option name and the
  // reason into a request-level block (hoisted onto the tool call by the
  // backend, and read as `_meta.permission.title` below). Non-empty only for a
  // user-pinned codex 1.1.8–1.6.2 or claude 0.64.1–0.72.0.
  const optionChanges = useMemo(() => {
    const out: Record<string, PermissionOptionChange[]> = {}
    for (const opt of permission?.options ?? []) {
      const changes = parsePermissionOptionChanges(opt.meta)
      if (changes.length > 0) out[opt.option_id] = changes
    }
    return out
  }, [permission?.options])

  const localSuggestions = useMemo<NormalizedRuleSuggestion[]>(
    () =>
      agentType === "antigravity" && permission?.tool_call
        ? suggestAntigravityPermissionRules(permission.tool_call, parsed).map(
            (item) => ({
              rule: item.rule,
              labelKind: item.labelKind,
              riskLevel: isBroadLocalLabel(item.labelKind) ? "broad" : "safe",
              explanationKind: null,
              explanationArg: null,
            })
          )
        : [],
    [agentType, parsed, permission]
  )

  const defaultScope: AntigravityPermissionScope = connectionId
    ? "session"
    : workspacePath
      ? "project"
      : "global"
  const highRiskGuard = parsed.highRiskGuard
  const defaultBucket: AntigravityPermissionBucket = highRiskGuard
    ? "deny"
    : "allow"

  const [ruleState, setRuleState] = useState<{
    requestId: string
    open: boolean
    scope: AntigravityPermissionScope
    bucket: AntigravityPermissionBucket
    draft: string
    edited: boolean
  }>({
    requestId: "",
    open: false,
    scope: "global",
    bucket: "allow",
    draft: "",
    edited: false,
  })
  const [inspectionState, setInspectionState] = useState<{
    baseKey: string
    draftKey: string
    data: AntigravityRuleInspection
  } | null>(null)
  const [allowInspectionState, setAllowInspectionState] = useState<{
    baseKey: string
    data: AntigravityRuleInspection
  } | null>(null)
  const inspectSeqRef = useRef(0)
  const [autocompleteOpenRequestId, setAutocompleteOpenRequestId] = useState<
    string | null
  >(null)
  const [autocompleteIndex, setAutocompleteIndex] = useState(0)
  const [dismissedProactiveKey, setDismissedProactiveKey] = useState<
    string | null
  >(null)
  const [savingRule, setSavingRule] = useState(false)
  const [rejectNoteState, setRejectNoteState] = useState<{
    requestId: string
    open: boolean
    draft: string
    includeContext: boolean
  }>({
    requestId: "",
    open: false,
    draft: "",
    includeContext: true,
  })
  const [submittingRejectNote, setSubmittingRejectNote] = useState(false)
  const rejectNoteInFlightRef = useRef(false)
  const quoteSummaryLines = useMemo(
    () => summarizePermissionRequestForQuote(parsed),
    [parsed]
  )
  const [jsonOpenRequestId, setJsonOpenRequestId] = useState<string | null>(
    null
  )
  const [copiedCommandRequestId, setCopiedCommandRequestId] = useState<
    string | null
  >(null)
  const copyTimerRef = useRef<number>(0)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const ruleDrawerRef = useRef<HTMLDivElement | null>(null)
  const rejectDrawerRef = useRef<HTMLDivElement | null>(null)
  const inFlight = useRef<string | null>(null)
  const latestRequestIdRef = useRef<string | null>(
    permission?.request_id ?? null
  )
  useEffect(() => {
    latestRequestIdRef.current = permission?.request_id ?? null
    return () => {
      latestRequestIdRef.current = null
    }
  }, [permission?.request_id])
  useEffect(() => () => window.clearTimeout(copyTimerRef.current), [])

  const effectRequestId = permission?.request_id ?? ""
  const effectIsCurrentRule = ruleState.requestId === effectRequestId
  const effectBucket: AntigravityPermissionBucket = effectIsCurrentRule
    ? ruleState.bucket
    : defaultBucket
  const effectBaseKey = `${effectRequestId}\0${effectBucket}\0${workspacePath ?? ""}`
  const allowBaseKey = `${effectRequestId}\0allow\0${workspacePath ?? ""}`
  const effectDraftTrimmed =
    effectIsCurrentRule && ruleState.edited ? ruleState.draft.trim() : ""
  const effectDraftKey = `${effectBaseKey}\0${effectDraftTrimmed}`

  useEffect(() => {
    if (agentType !== "antigravity" || !permission?.tool_call) return
    if (typeof acpAntigravityInspectPermissionRules !== "function") return
    const seq = ++inspectSeqRef.current
    const delayMs = effectDraftTrimmed ? 150 : 0
    const timer = window.setTimeout(() => {
      void acpAntigravityInspectPermissionRules({
        toolCall: permission.tool_call,
        cwd: workspacePath ?? null,
        bucket: effectBucket,
        draftRule: effectDraftTrimmed || null,
      })
        .then((res) => {
          if (!res || seq !== inspectSeqRef.current) return
          setInspectionState({
            baseKey: effectBaseKey,
            draftKey: effectDraftKey,
            data: res,
          })
          if (effectBucket === "allow") {
            setAllowInspectionState({
              baseKey: allowBaseKey,
              data: res,
            })
          }
        })
        .catch(() => {
          // Graceful fallback to local suggestions on inspection error.
        })
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [
    agentType,
    permission?.tool_call,
    workspacePath,
    effectBucket,
    effectBaseKey,
    allowBaseKey,
    effectDraftKey,
    effectDraftTrimmed,
  ])

  // The outcome of answering, for the request it was sent for only.
  const requestId = permission?.request_id ?? null
  const response = useBlockingCardResponse(requestId)
  const responseState = response.state
  const sending = responseState === "sending"
  const collapse = useBlockingCardCollapse(requestId, {
    locked: sending || savingRule || submittingRejectNote,
  })
  const effectRuleOpen = Boolean(
    effectRequestId && effectIsCurrentRule && ruleState.open
  )
  const effectRejectOpen = Boolean(
    effectRequestId &&
    rejectNoteState.requestId === effectRequestId &&
    rejectNoteState.open
  )
  useLayoutEffect(() => {
    if (!effectRuleOpen) return
    revealElementInNearestScroller(ruleDrawerRef.current)
  }, [effectRuleOpen])
  useLayoutEffect(() => {
    if (!effectRejectOpen) return
    revealElementInNearestScroller(rejectDrawerRef.current)
  }, [effectRejectOpen])

  if (!permission) return null

  const currentRequestId = permission.request_id
  const jsonExpanded = jsonOpenRequestId === currentRequestId
  const commandCopied = copiedCommandRequestId === currentRequestId
  const isCurrentRuleState = ruleState.requestId === currentRequestId
  const ruleDrawerOpen = isCurrentRuleState ? ruleState.open : false
  const autocompleteOpen = autocompleteOpenRequestId === currentRequestId
  const isCurrentRejectNoteState =
    rejectNoteState.requestId === currentRequestId
  const rejectDrawerOpen = isCurrentRejectNoteState
    ? rejectNoteState.open
    : false
  const rejectDraft = isCurrentRejectNoteState ? rejectNoteState.draft : ""
  const rejectIncludeContext = isCurrentRejectNoteState
    ? rejectNoteState.includeContext
    : true
  const controlsBusy = sending || savingRule || submittingRejectNote

  const respond = (optionId: string) => {
    if (sending || inFlight.current === permission.request_id) return
    blurFocusedDescendant(cardRef.current)
    const id = permission.request_id
    const result = onRespond(id, optionId)
    if (!isPromiseLike(result)) return
    inFlight.current = id
    response.record(id, "sending")
    // Settled: nothing to do — the resolved request leaves the card. A refusal
    // (an extension still deciding) was already explained in a toast by the
    // host, and the request is still open: the options come back without a
    // second, vaguer error under them.
    result.then(undefined, (e: unknown) => {
      if (inFlight.current === id) inFlight.current = null
      response.record(
        id,
        e instanceof PermissionAnswerRefusedError ? "idle" : "failed"
      )
    })
  }

  const rawScope: AntigravityPermissionScope = isCurrentRuleState
    ? ruleState.scope
    : defaultScope
  const ruleScope: AntigravityPermissionScope =
    rawScope === "session" && !connectionId
      ? defaultScope
      : rawScope === "project" && !workspacePath
        ? defaultScope
        : rawScope
  const ruleBucket: AntigravityPermissionBucket = isCurrentRuleState
    ? ruleState.bucket
    : defaultBucket
  const activeInspection =
    inspectionState && inspectionState.baseKey === effectBaseKey
      ? inspectionState.data
      : null
  const activeAllowInspection =
    allowInspectionState && allowInspectionState.baseKey === allowBaseKey
      ? allowInspectionState.data
      : null
  const activeValidation =
    activeInspection && inspectionState?.draftKey === effectDraftKey
      ? activeInspection.validation
      : null
  const suggestions: NormalizedRuleSuggestion[] = activeInspection
    ? activeInspection.suggestions.map((item) => ({
        rule: item.rule,
        labelKind: item.label_kind,
        riskLevel: item.risk_level,
        explanationKind: item.explanation_kind,
        explanationArg: item.explanation_arg,
      }))
    : localSuggestions
  const allowSuggestions: NormalizedRuleSuggestion[] = activeAllowInspection
    ? activeAllowInspection.suggestions.map((item) => ({
        rule: item.rule,
        labelKind: item.label_kind,
        riskLevel: item.risk_level,
        explanationKind: item.explanation_kind,
        explanationArg: item.explanation_arg,
      }))
    : localSuggestions
  const suggestedRule = suggestions[0]?.rule ?? ""
  const allowSuggestedRule = allowSuggestions[0]?.rule ?? ""
  const topSafeAllowSuggestion =
    allowSuggestions.find((item) => item.riskLevel === "safe") ?? null
  const ruleDraft =
    isCurrentRuleState && ruleState.edited ? ruleState.draft : suggestedRule
  const selectedSuggestion =
    suggestions.find((item) => item.rule === ruleDraft.trim()) ?? null
  const scopeExplanationKind =
    activeValidation?.explanation_kind ??
    selectedSuggestion?.explanationKind ??
    null
  const scopeExplanationArg =
    activeValidation?.explanation_arg ??
    selectedSuggestion?.explanationArg ??
    null
  const unavailableReason = activeInspection?.unavailable_reason ?? null
  const completions = buildRuleCompletions(
    ruleDraft,
    activeInspection?.completion_context ?? null
  )
  const proactiveKey = topSafeAllowSuggestion
    ? `${currentRequestId}:${topSafeAllowSuggestion.rule}`
    : null

  const canSaveAntigravityRule = agentType === "antigravity"
  const allowOption =
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind === "allow_always") ??
    null
  const rejectOption =
    options.find((opt) => opt.kind === "reject_once") ??
    options.find((opt) => opt.kind === "reject_always") ??
    null
  const canRejectWithNote = Boolean(rejectOption && onRejectWithNote)
  const proactiveCount =
    canSaveAntigravityRule && !highRiskGuard && topSafeAllowSuggestion
      ? getAntigravityRuleApprovalCount(
          workspacePath,
          topSafeAllowSuggestion.rule
        )
      : 0
  const showProactiveBanner = Boolean(
    canSaveAntigravityRule &&
    !highRiskGuard &&
    allowOption &&
    topSafeAllowSuggestion &&
    (connectionId || workspacePath) &&
    proactiveKey !== dismissedProactiveKey &&
    shouldProactivelySuggestRule(workspacePath, topSafeAllowSuggestion.rule)
  )
  const primarySettleOption =
    ruleBucket === "allow"
      ? allowOption
      : ruleBucket === "deny"
        ? rejectOption
        : null
  const primarySettleLabel =
    ruleBucket === "allow"
      ? t("saveRuleAndAllow")
      : ruleBucket === "deny"
        ? t("saveRuleAndReject")
        : null

  const autoReview =
    parsed.autoReview && parsed.autoReview.decision !== "approved"
      ? parsed.autoReview
      : null
  const autoReviewModeLabel = autoReview
    ? autoReview.mode === "auto"
      ? t("autoReviewModeAuto")
      : autoReview.mode === "accept-edits" || autoReview.mode === "accept_edits"
        ? t("autoReviewModeAcceptEdits")
        : (autoReview.mode ?? t("autoReviewModeAuto"))
    : ""
  const autoReviewTriggerText = autoReview?.trigger
    ? autoReview.trigger.replace(/[_-]+/g, " ").trim()
    : null

  const handleSaveRule = async (
    settleOptionId?: string,
    override?: {
      bucket?: AntigravityPermissionBucket
      scope?: AntigravityPermissionScope
      rule?: string
    }
  ) => {
    const targetBucket = override?.bucket ?? ruleBucket
    const targetScope = override?.scope ?? ruleScope
    const trimmed = (override?.rule ?? ruleDraft).trim()
    const id = permission.request_id
    if (!trimmed || savingRule) return
    if (targetScope === "session" && !connectionId) return
    if (targetScope === "project" && !workspacePath) return
    blurFocusedDescendant(ruleDrawerRef.current)
    setSavingRule(true)
    try {
      const res =
        targetScope === "global"
          ? await acpAntigravityAddPermissionRule(targetBucket, trimmed)
          : await acpAntigravityAddPermissionRule(targetBucket, trimmed, {
              scope: targetScope,
              connectionId,
              workspace: workspacePath,
            })
      const successMsg =
        targetScope === "session"
          ? t("saveRuleSuccessSession")
          : targetScope === "project"
            ? t("saveRuleSuccessProject")
            : res.affected_sessions > 0
              ? t("saveRuleSuccessWithRestart", {
                  count: res.affected_sessions,
                })
              : t("saveRuleSuccess")
      toast.success(res.added ? successMsg : t("saveRuleDuplicate"))
      if (targetBucket === "allow") {
        markAntigravityRulePromoted(workspacePath, trimmed)
      }
      if (latestRequestIdRef.current === id) {
        setRuleState({
          requestId: id,
          open: false,
          scope: targetScope,
          bucket: targetBucket,
          draft: trimmed,
          edited: true,
        })
        if (settleOptionId) {
          respond(settleOptionId)
        }
      }
    } catch (error) {
      toast.error(`${t("saveRuleFailed")}: ${toErrorMessage(error)}`)
    } finally {
      setSavingRule(false)
    }
  }

  const handleRejectWithNote = async () => {
    if (!rejectOption || !onRejectWithNote) return
    if (rejectNoteInFlightRef.current || savingRule) return
    const message = buildPermissionRejectionMessage(parsed, rejectDraft, {
      includeRequestContext: rejectIncludeContext,
      headerLabel: t("rejectWithNoteQuoteHeader"),
    })
    if (!message) return
    blurFocusedDescendant(rejectDrawerRef.current)
    rejectNoteInFlightRef.current = true
    setSubmittingRejectNote(true)
    response.record(currentRequestId, "idle")
    try {
      await onRejectWithNote(
        permission.request_id,
        rejectOption.option_id,
        message
      )
      if (latestRequestIdRef.current === currentRequestId) {
        response.record(currentRequestId, "sending")
        setRejectNoteState({
          requestId: currentRequestId,
          open: false,
          draft: "",
          includeContext: rejectIncludeContext,
        })
      }
    } catch (error) {
      // The draft stays editable. A host refusal already has a specific message.
      response.record(
        currentRequestId,
        error instanceof PermissionAnswerRefusedError ? "idle" : "failed"
      )
    } finally {
      rejectNoteInFlightRef.current = false
      setSubmittingRejectNote(false)
    }
  }

  const handleCopyCommand = async () => {
    if (!parsed.command) return
    const id = currentRequestId
    const ok = await copyTextToClipboard(parsed.command)
    if (!ok || latestRequestIdRef.current !== id) return
    setCopiedCommandRequestId(id)
    window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedCommandRequestId((prev) => (prev === id ? null : prev))
    }, 1500)
  }

  // Approvals are surfaced one at a time (backend FIFO), so the count of the
  // ones still behind this card has to be visible or they read as a hang.
  const queued = permission.queued ?? 0
  const hasOptionChanges = Object.keys(optionChanges).length > 0

  const hasFileChanges = parsed.fileChanges.length > 0
  const hasPlan =
    parsed.planEntries.length > 0 || Boolean(parsed.planExplanation)
  const hasPlanMarkdown = Boolean(parsed.planMarkdown)
  const hasAllowedPrompts = parsed.allowedPrompts.length > 0
  const hasWeb = Boolean(parsed.url) || Boolean(parsed.query)
  // A Claude Code sandbox asking to let a command reach a host. The request
  // is only that host, so it gets the CLI's own framing rather than a dump of
  // the request: what is being asked, and of which host.
  const networkHost = parsed.networkHost
  const hasOtherStructured =
    Boolean(networkHost) ||
    Boolean(parsed.command) ||
    hasFileChanges ||
    hasPlan ||
    hasPlanMarkdown ||
    hasAllowedPrompts ||
    Boolean(parsed.modeTarget) ||
    hasWeb
  // Agent-provided description (ACP `content` text). Shown when no richer
  // structured view exists, or alongside structured sections when it adds new
  // context rather than restating the heading/command/reason.
  const hasContentText = Boolean(parsed.contentText)
  const hasStructured = hasOtherStructured || hasContentText
  const displayedTitle = networkHost
    ? t("networkRequest")
    : (parsed.description ?? parsed.title)
  const trimmedInputNote = parsed.inputNote?.trim() || null
  const distinctInputNote =
    trimmedInputNote &&
    trimmedInputNote !== displayedTitle &&
    trimmedInputNote !== parsed.reason?.trim() &&
    trimmedInputNote !== parsed.command?.trim()
      ? trimmedInputNote
      : null
  const trimmedContentText = parsed.contentText?.trim() || null
  const shouldShowContentText =
    Boolean(trimmedContentText) &&
    (!hasOtherStructured ||
      (trimmedContentText !== displayedTitle &&
        trimmedContentText !== parsed.command?.trim() &&
        trimmedContentText !== parsed.reason?.trim() &&
        trimmedContentText !== trimmedInputNote))

  return (
    <div
      ref={cardRef}
      role="group"
      data-decor-part="notice"
      aria-label={displayedTitle}
      className="w-full min-w-0 rounded-xl border border-border/70 bg-card/95 p-3 shadow-sm"
    >
      <div
        className={cn(
          "flex justify-between gap-2",
          collapse.collapsed ? "items-center" : "items-start"
        )}
      >
        <div className="min-w-0 space-y-1">
          <div className="flex items-start gap-1.5 text-sm font-medium">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            {/* Prefer the human-readable description (claude-agent-acp
                0.63–0.72 `_meta.claudeCode.title`, else `_meta.permission.title`
                — codex ≥1.7.0 and claude ≥0.73.0, whose permission tool calls
                carry no `claudeCode` block at all) over the raw title (the
                shell command, which the command block below already shows).
                `parsePermissionToolCall` also drops a description that IS that
                command, which is what claude-agent-acp ≥0.79.0 puts there. */}
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {displayedTitle}
            </span>
          </div>
          {/* The agent's own reason for asking, when it gave one — strictly
              more informative than the boilerplate subtitle it replaces, and
              the only place codex-acp ≥1.7.0 still carries it. Wraps rather
              than truncating: this is the sentence the decision rests on. */}
          {!collapse.collapsed && (
            <>
              <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {parsed.reason ??
                  (networkHost
                    ? t("networkQuestion")
                    : (distinctInputNote ?? t("subtitle")))}
              </p>
              {(parsed.reason || networkHost) && distinctInputNote && (
                <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {distinctInputNote}
                </p>
              )}
              {autoReview && (
                <div className="flex items-center gap-1.5 text-2xs text-amber-600 dark:text-amber-400">
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span>
                    {autoReviewTriggerText
                      ? t("autoReviewEscalated", {
                          mode: autoReviewModeLabel,
                          trigger: autoReviewTriggerText,
                        })
                      : t("autoReviewEscalatedGeneric", {
                          mode: autoReviewModeLabel,
                        })}
                  </span>
                </div>
              )}
              {highRiskGuard && (
                <div className="mt-1.5 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">{t("highRiskGuardTitle")}</p>
                    <p className="text-2xs opacity-90">
                      {highRiskGuard.reason}
                    </p>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Only one card shows at a time, so without this the remaining
              approvals look like the agent has stopped responding. */}
          {queued > 0 ? (
            <Badge variant="secondary" className="text-3xs tabular-nums">
              {t("queuedCount", { count: queued })}
            </Badge>
          ) : null}
          <Badge variant="outline" className="max-w-[9rem] truncate text-3xs">
            {networkHost
              ? t("kindNetwork")
              : formatKindLabel(parsed.normalizedKind, t("kindFallbackTool"))}
          </Badge>
          <BlockingCardCollapseButton collapse={collapse} />
        </div>
      </div>

      {/* Folded, the body and the options are hidden, not unmounted: the
          scroll position and an opened <details> are still there on opening.
          No option is offered on the folded line — a one-line strip is too
          easy to hit by accident. */}
      <div id={collapse.bodyId} hidden={collapse.collapsed}>
        <div
          className={cn(
            "mt-3 space-y-2 overflow-y-auto pr-1",
            ruleDrawerOpen || rejectDrawerOpen
              ? "max-h-[min(calc((100dvh-var(--kb-inset,0px))*0.26),14rem)]"
              : "max-h-[min(calc((100dvh-var(--kb-inset,0px))*0.42),22rem)]"
          )}
        >
          {networkHost && (
            <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
              <GlobeLock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="text-muted-foreground">{t("networkHost")}</span>
              <span
                className="break-all font-mono text-foreground/90"
                dir="ltr"
              >
                {networkHost}
              </span>
            </div>
          )}

          {parsed.command && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex items-center gap-1">
                  <Terminal className="h-3.5 w-3.5" />
                  <span>{t("command")}</span>
                </div>
                <button
                  aria-label={commandCopied ? t("copied") : t("copyCommand")}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  onClick={() => void handleCopyCommand()}
                  title={commandCopied ? t("copied") : t("copyCommand")}
                  type="button"
                >
                  {commandCopied ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{commandCopied ? t("copied") : t("copyCommand")}</span>
                </button>
              </div>
              <CodeBlock
                code={parsed.command}
                language="bash"
                preClassName="px-3 py-2.5 text-xs leading-relaxed"
                wrapLines
              />
              {parsed.cwd && (
                <div className="break-all text-xs text-muted-foreground">
                  {t("cwd", { cwd: parsed.cwd })}
                </div>
              )}
            </div>
          )}

          {hasFileChanges && parsed.diffPreview && (
            <UnifiedDiffPreview diffText={parsed.diffPreview} />
          )}

          {hasFileChanges && !parsed.diffPreview && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
              <div className="flex items-center gap-1 text-muted-foreground">
                <FileText className="h-3.5 w-3.5" />
                <span>
                  {t("filesSummary", { count: parsed.fileChanges.length })}
                </span>
              </div>
              <ul className="space-y-1 rounded-md bg-muted/40 p-2 font-mono text-foreground/90">
                {parsed.fileChanges.slice(0, 5).map((change) => (
                  <li key={change.path} className="break-all" dir="ltr">
                    {change.path}
                  </li>
                ))}
                {parsed.fileChanges.length > 5 && (
                  <li className="font-sans text-muted-foreground">
                    {t("moreFiles", { count: parsed.fileChanges.length - 5 })}
                  </li>
                )}
              </ul>
            </div>
          )}

          {hasPlan && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <ListTodo className="h-3.5 w-3.5" />
                <span>{t("plan")}</span>
              </div>
              {parsed.planExplanation && (
                <p className="text-xs text-foreground/90">
                  {parsed.planExplanation}
                </p>
              )}
              {parsed.planEntries.length > 0 && (
                <div className="space-y-1 rounded-md bg-muted/40 p-2">
                  {parsed.planEntries.map((entry, index) => (
                    <div key={`${entry.text}-${index}`} className="text-xs">
                      <span className="text-foreground/90">{entry.text}</span>
                      {entry.status && (
                        <span className="ml-2 text-muted-foreground">
                          ({entry.status})
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {hasPlanMarkdown && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <FileText className="h-3.5 w-3.5" />
                <span>{t("plan")}</span>
              </div>
              <div className="text-sm prose prose-sm dark:prose-invert max-w-none [&_ul]:list-inside [&_ol]:list-inside">
                <MessageResponse>{parsed.planMarkdown!}</MessageResponse>
              </div>
            </div>
          )}

          {hasAllowedPrompts && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <Terminal className="h-3.5 w-3.5" />
                <span>{t("allowedActions")}</span>
              </div>
              <div className="space-y-1 rounded-md bg-muted/40 p-2">
                {parsed.allowedPrompts.map((item, index) => (
                  <div
                    key={`${item.prompt}-${index}`}
                    className="flex items-center gap-2 text-xs"
                  >
                    {item.tool && (
                      <Badge variant="outline" className="shrink-0 text-3xs">
                        {item.tool}
                      </Badge>
                    )}
                    <span className="min-w-0 text-foreground/90 [overflow-wrap:anywhere]">
                      {item.prompt}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {parsed.modeTarget && (
            <div className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
              <div className="flex items-center gap-1 text-muted-foreground">
                <Compass className="h-3.5 w-3.5" />
                <span>{t("targetMode", { mode: parsed.modeTarget })}</span>
              </div>
            </div>
          )}

          {hasWeb && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              {parsed.url && (
                <div className="flex items-center gap-2 text-xs">
                  <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="break-all font-mono text-foreground/90">
                    {parsed.url}
                  </span>
                </div>
              )}
              {parsed.query && (
                <div className="flex items-center gap-2 text-xs">
                  <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="break-all text-foreground/90">
                    {parsed.query}
                  </span>
                </div>
              )}
              {parsed.prompt && (
                <div className="mt-1 text-xs text-muted-foreground">
                  <MessageResponse>{parsed.prompt}</MessageResponse>
                </div>
              )}
            </div>
          )}

          {shouldShowContentText && (
            <div className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs text-foreground/90">
              <MessageResponse>{parsed.contentText!}</MessageResponse>
            </div>
          )}

          {hasStructured && parsed.extraInputFields.length > 0 && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
              <PermissionInputFieldList fields={parsed.extraInputFields} />
            </div>
          )}

          {hasStructured && !networkHost && permission.tool_call != null && (
            <div className="text-xs">
              <button
                aria-expanded={jsonExpanded}
                className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground"
                onClick={() =>
                  setJsonOpenRequestId(jsonExpanded ? null : currentRequestId)
                }
                type="button"
              >
                <ChevronRight
                  className={`h-3.5 w-3.5 transition-transform ${
                    jsonExpanded ? "rotate-90" : ""
                  }`}
                />
                <span>JSON</span>
              </button>
              {jsonExpanded && (
                <pre
                  className="mt-1 whitespace-pre-wrap break-all rounded-md border border-border/60 bg-muted/20 p-2 text-foreground/90"
                  data-testid="permission-json-preview"
                >
                  {parsed.jsonPreview}
                </pre>
              )}
            </div>
          )}

          {/* Nothing above applies (an MCP tool's call, say): its parameters
              one by one, a long text with its line breaks — not the whole call
              as escaped JSON. Every input field is listed, a nested one under
              its parent's name; the whole request's JSON (what lies outside the
              input too) stays one click away below. */}
          {!hasStructured && parsed.inputFields.length > 0 && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
              <PermissionInputFieldList fields={parsed.inputFields} />
              <details>
                <summary className="cursor-pointer text-muted-foreground">
                  JSON
                </summary>
                <pre className="mt-1 whitespace-pre-wrap break-all text-foreground/90">
                  {parsed.jsonPreview}
                </pre>
              </details>
            </div>
          )}

          {!hasStructured && parsed.inputFields.length === 0 && (
            <pre className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs whitespace-pre-wrap break-all text-foreground/90">
              {parsed.jsonPreview}
            </pre>
          )}

          {/* What the buttons below would actually grant (codex-acp ≥1.1.8 /
              claude-agent-acp ≥0.64.1 `_meta.permission.changes`). Kept OUT of the
              buttons: a grant list inside a filled button turns every option into
              a full-width block of small text on the accent colour, and claude
              attaches one to every request. As the last body section it sits
              directly above the options it describes, and a pathological list
              scrolls with the rest instead of pushing the buttons off screen. */}
          {hasOptionChanges && (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <KeyRound className="h-3.5 w-3.5" />
                <span>{t("optionGrants")}</span>
              </div>
              <div className="space-y-2 rounded-md bg-muted/40 p-2">
                {options.map((opt) => {
                  const changes = optionChanges[opt.option_id] ?? []
                  if (changes.length === 0) return null
                  return (
                    <div key={opt.option_id} className="space-y-1">
                      {/* Names the button, since only some options carry a list
                          (claude tags the always-allow one alone). */}
                      <div className="min-w-0 text-xs font-medium text-foreground/90 [overflow-wrap:anywhere]">
                        {opt.name}
                      </div>
                      {changes.map((change, index) => (
                        <div
                          key={index}
                          className="flex items-start gap-2 text-xs"
                        >
                          {/* Duration first, so it reads as a scannable column —
                              only codex states it in its own sentences, and
                              "Always Allow" alone never says whether the rule
                              dies with the session or lands in committed
                              settings. */}
                          {change.scope && (
                            <Badge
                              variant="outline"
                              className="shrink-0 text-3xs"
                            >
                              {t(CHANGE_SCOPE_LABEL_KEYS[change.scope])}
                            </Badge>
                          )}
                          <span className="min-w-0 break-words [overflow-wrap:anywhere] text-foreground/90">
                            {change.description}
                          </span>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {canSaveAntigravityRule && ruleDrawerOpen && (
          <div
            ref={ruleDrawerRef}
            className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/30 p-2.5"
          >
            {suggestions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-2xs text-muted-foreground">
                  {t("ruleGranularityLabel")}
                </span>
                {suggestions.map((item) => {
                  const active = ruleDraft.trim() === item.rule
                  return (
                    <Button
                      key={item.rule}
                      className="h-6 max-w-full min-w-0 shrink px-2 font-mono text-3xs"
                      disabled={savingRule}
                      onClick={() =>
                        setRuleState({
                          requestId: currentRequestId,
                          open: true,
                          scope: ruleScope,
                          bucket: ruleBucket,
                          draft: item.rule,
                          edited: true,
                        })
                      }
                      size="sm"
                      title={`${t(`ruleKind.${item.labelKind}`)}: ${item.rule}`}
                      type="button"
                      variant={active ? "secondary" : "outline"}
                    >
                      <span className="truncate">{item.rule}</span>
                    </Button>
                  )
                })}
              </div>
            )}
            {suggestions.length === 0 && unavailableReason && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-2xs text-amber-700 dark:text-amber-300">
                <span className="min-w-0 flex-1">
                  {t(`ruleUnavailable.${unavailableReason}`)}
                </span>
                {unavailableReason === "compound_or_metachar_command" &&
                  ruleBucket === "allow" && (
                    <Button
                      className="h-6 shrink-0 px-2 text-3xs"
                      disabled={savingRule}
                      onClick={() => {
                        setRuleState({
                          requestId: currentRequestId,
                          open: true,
                          scope: ruleScope,
                          bucket: "deny",
                          draft: "",
                          edited: false,
                        })
                        setAutocompleteOpenRequestId(null)
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {t("ruleSwitchToDeny")}
                    </Button>
                  )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <Select
                disabled={savingRule}
                onValueChange={(value) => {
                  if (
                    value !== "session" &&
                    value !== "project" &&
                    value !== "global"
                  ) {
                    return
                  }
                  setRuleState({
                    requestId: currentRequestId,
                    open: true,
                    scope: value,
                    bucket: ruleBucket,
                    draft: ruleDraft,
                    edited: isCurrentRuleState ? ruleState.edited : false,
                  })
                }}
                value={ruleScope}
              >
                <SelectTrigger
                  aria-label={t("saveRuleScopeLabel")}
                  className="h-7 w-28 text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  {connectionId ? (
                    <SelectItem value="session">
                      {t("saveRuleScopeSession")}
                    </SelectItem>
                  ) : null}
                  {workspacePath ? (
                    <SelectItem value="project">
                      {t("saveRuleScopeProject")}
                    </SelectItem>
                  ) : null}
                  <SelectItem value="global">
                    {t("saveRuleScopeGlobal")}
                  </SelectItem>
                </SelectContent>
              </Select>
              <Select
                disabled={savingRule}
                onValueChange={(value) => {
                  if (
                    value !== "allow" &&
                    value !== "ask" &&
                    value !== "deny"
                  ) {
                    return
                  }
                  setRuleState({
                    requestId: currentRequestId,
                    open: true,
                    scope: ruleScope,
                    bucket: value,
                    draft:
                      isCurrentRuleState && ruleState.edited ? ruleDraft : "",
                    edited: isCurrentRuleState ? ruleState.edited : false,
                  })
                  setAutocompleteOpenRequestId(null)
                }}
                value={ruleBucket}
              >
                <SelectTrigger
                  aria-label={t("saveRuleBucketLabel")}
                  className="h-7 w-24 text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  <SelectItem value="allow">
                    {t("saveRuleBucketAllow")}
                  </SelectItem>
                  <SelectItem value="ask">{t("saveRuleBucketAsk")}</SelectItem>
                  <SelectItem value="deny">
                    {t("saveRuleBucketDeny")}
                  </SelectItem>
                </SelectContent>
              </Select>
              <div className="relative min-w-44 flex-1 max-sm:basis-full">
                <Input
                  aria-autocomplete="list"
                  aria-expanded={autocompleteOpen && completions.length > 0}
                  aria-label={t("saveRulePlaceholder")}
                  className="h-7 w-full font-mono text-xs max-sm:h-9 max-sm:text-base"
                  disabled={savingRule}
                  enterKeyHint="done"
                  onBlur={() => setAutocompleteOpenRequestId(null)}
                  onChange={(e) => {
                    setRuleState({
                      requestId: currentRequestId,
                      open: true,
                      scope: ruleScope,
                      bucket: ruleBucket,
                      draft: e.target.value,
                      edited: true,
                    })
                    setAutocompleteIndex(0)
                    setAutocompleteOpenRequestId(currentRequestId)
                  }}
                  onFocus={() => setAutocompleteOpenRequestId(currentRequestId)}
                  onKeyDown={(e) => {
                    if (!autocompleteOpen || completions.length === 0) {
                      if (
                        e.key === "Enter" &&
                        !e.nativeEvent.isComposing &&
                        e.nativeEvent.keyCode !== 229
                      ) {
                        e.preventDefault()
                        e.currentTarget.blur()
                      }
                      return
                    }
                    if (e.key === "ArrowDown") {
                      e.preventDefault()
                      setAutocompleteIndex((prev) =>
                        prev + 1 >= completions.length ? 0 : prev + 1
                      )
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault()
                      setAutocompleteIndex((prev) =>
                        prev - 1 < 0 ? completions.length - 1 : prev - 1
                      )
                    } else if (e.key === "Escape") {
                      e.preventDefault()
                      setAutocompleteOpenRequestId(null)
                    } else if (e.key === "Tab" || e.key === "Enter") {
                      const chosen =
                        completions[
                          Math.min(autocompleteIndex, completions.length - 1)
                        ]
                      if (chosen) {
                        e.preventDefault()
                        setRuleState({
                          requestId: currentRequestId,
                          open: true,
                          scope: ruleScope,
                          bucket: ruleBucket,
                          draft: chosen,
                          edited: true,
                        })
                        if (!chosen.endsWith("(")) {
                          setAutocompleteOpenRequestId(null)
                        }
                      }
                    }
                  }}
                  placeholder={t("saveRulePlaceholder")}
                  value={ruleDraft}
                />
                {autocompleteOpen && completions.length > 0 && (
                  <ul
                    aria-label={t("ruleAutocompleteLabel")}
                    className="absolute left-0 right-0 top-full z-20 mt-1 max-h-44 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md"
                    role="listbox"
                  >
                    {completions.map((item, idx) => {
                      const active =
                        idx ===
                        Math.min(autocompleteIndex, completions.length - 1)
                      return (
                        <li
                          aria-selected={active}
                          className={`cursor-pointer truncate rounded px-2 py-1 font-mono text-3xs ${
                            active
                              ? "bg-accent text-accent-foreground"
                              : "text-popover-foreground hover:bg-accent/60"
                          }`}
                          key={item}
                          onMouseDown={(e) => {
                            e.preventDefault()
                            setRuleState({
                              requestId: currentRequestId,
                              open: true,
                              scope: ruleScope,
                              bucket: ruleBucket,
                              draft: item,
                              edited: true,
                            })
                            if (!item.endsWith("(")) {
                              setAutocompleteOpenRequestId(null)
                            }
                          }}
                          role="option"
                        >
                          {item}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
              {primarySettleOption && primarySettleLabel && (
                <Button
                  className="h-7 px-2.5 text-xs"
                  disabled={savingRule || !ruleDraft.trim()}
                  onClick={() => handleSaveRule(primarySettleOption.option_id)}
                  size="sm"
                  type="button"
                >
                  {savingRule ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : null}
                  {primarySettleLabel}
                </Button>
              )}
              <Button
                className="h-7 px-2.5 text-xs"
                disabled={savingRule || !ruleDraft.trim()}
                onClick={() => handleSaveRule()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("saveRuleOnly")}
              </Button>
            </div>
            {ruleDraft.trim() && activeValidation && (
              <div className="space-y-1">
                <div
                  className={`flex items-start gap-1.5 text-2xs ${
                    activeValidation.matches_current
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-amber-600 dark:text-amber-400"
                  }`}
                >
                  {activeValidation.matches_current ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="min-w-0">
                    {activeValidation.matches_current
                      ? t("ruleMatchOk")
                      : t("ruleMatchFail", {
                          reason: t(
                            `ruleMismatch.${activeValidation.mismatch_reason ?? "pattern_mismatch"}`
                          ),
                        })}
                  </span>
                </div>
                {activeValidation.broad_warning && (
                  <div className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0">
                      <span className="font-medium">
                        {t("ruleBroadWarningTitle")}:{" "}
                      </span>
                      {t(`ruleBroadWarning.${activeValidation.broad_warning}`)}
                    </span>
                  </div>
                )}
              </div>
            )}
            {scopeExplanationKind && scopeExplanationArg !== null && (
              <p className="text-2xs text-muted-foreground">
                {t("ruleScopeLabel")}{" "}
                {t(`ruleScopeExplain.${scopeExplanationKind}`, {
                  arg: scopeExplanationArg,
                })}
              </p>
            )}
            <p className="text-2xs text-muted-foreground">
              {ruleScope === "session"
                ? t("saveRuleSessionNote")
                : ruleScope === "project"
                  ? t("saveRuleProjectNote")
                  : t("saveRuleRestartNote")}
            </p>
          </div>
        )}

        {canRejectWithNote && rejectDrawerOpen && (
          <div
            ref={rejectDrawerRef}
            className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/30 p-2.5"
          >
            <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
              <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  checked={rejectIncludeContext}
                  className="h-3.5 w-3.5 rounded border-border accent-primary"
                  disabled={submittingRejectNote}
                  onChange={(e) =>
                    setRejectNoteState({
                      requestId: currentRequestId,
                      open: true,
                      draft: rejectDraft,
                      includeContext: e.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t("rejectWithNoteIncludeContext")}</span>
              </label>
              {rejectIncludeContext && quoteSummaryLines.length > 0 && (
                <span
                  className="min-w-0 flex-1 truncate font-mono opacity-80"
                  title={quoteSummaryLines.join(" · ")}
                >
                  {quoteSummaryLines.join(" · ")}
                </span>
              )}
            </div>
            <Textarea
              autoFocus
              className="min-h-16 text-xs max-sm:text-base"
              disabled={submittingRejectNote}
              onChange={(e) =>
                setRejectNoteState({
                  requestId: currentRequestId,
                  open: true,
                  draft: e.target.value,
                  includeContext: rejectIncludeContext,
                })
              }
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault()
                  blurFocusedDescendant(rejectDrawerRef.current)
                  setRejectNoteState({
                    requestId: currentRequestId,
                    open: false,
                    draft: rejectDraft,
                    includeContext: rejectIncludeContext,
                  })
                  return
                }
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault()
                  if (rejectDraft.trim() && !submittingRejectNote) {
                    void handleRejectWithNote()
                  }
                }
              }}
              placeholder={t("rejectWithNotePlaceholder")}
              rows={2}
              value={rejectDraft}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-2xs text-muted-foreground">
                {t("rejectWithNoteHint")}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  className="h-7 px-2.5 text-xs"
                  disabled={submittingRejectNote}
                  onClick={() => {
                    blurFocusedDescendant(rejectDrawerRef.current)
                    setRejectNoteState({
                      requestId: currentRequestId,
                      open: false,
                      draft: rejectDraft,
                      includeContext: rejectIncludeContext,
                    })
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {t("rejectWithNoteCancel")}
                </Button>
                <Button
                  className="h-7 px-2.5 text-xs"
                  disabled={submittingRejectNote || !rejectDraft.trim()}
                  onClick={() => void handleRejectWithNote()}
                  size="sm"
                  type="button"
                >
                  {submittingRejectNote ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : null}
                  {t("rejectWithNoteSend")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {showProactiveBanner && topSafeAllowSuggestion && allowOption && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-2.5 py-2 text-2xs">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 text-foreground/90">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                {t("proactiveSuggestTitle", {
                  count: proactiveCount,
                  rule: topSafeAllowSuggestion.rule,
                })}
              </span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {connectionId ? (
                <Button
                  className="h-6 px-2 text-3xs"
                  disabled={controlsBusy}
                  onClick={() =>
                    handleSaveRule(allowOption.option_id, {
                      bucket: "allow",
                      scope: "session",
                      rule: topSafeAllowSuggestion.rule,
                    })
                  }
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("allowForSession")}
                </Button>
              ) : null}
              {workspacePath ? (
                <Button
                  className="h-6 px-2 text-3xs"
                  disabled={controlsBusy}
                  onClick={() =>
                    handleSaveRule(allowOption.option_id, {
                      bucket: "allow",
                      scope: "project",
                      rule: topSafeAllowSuggestion.rule,
                    })
                  }
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("allowForProject")}
                </Button>
              ) : null}
              <Button
                className="h-6 px-2 text-3xs"
                disabled={controlsBusy}
                onClick={() => {
                  dismissAntigravityRulePromotion(
                    workspacePath,
                    topSafeAllowSuggestion.rule
                  )
                  setDismissedProactiveKey(proactiveKey)
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("proactiveSuggestDismiss")}
              </Button>
            </div>
          </div>
        )}

        {/* `_meta.permission.defaultToNo` (claude-agent-acp ≥0.77.0) marks an ask
            that "must not be approvable by a stray keystroke". codeg pre-selects
            nothing and binds no key, and the adapter already sends the reject
            options first — so all that is left is the emphasis, which today puts
            the single filled button on "Allow". Inverting it keeps every option
            one click away while making the decline the one the eye lands on. */}
        <div className="mt-3 flex min-w-0 flex-wrap gap-2">
          {options.map((opt) => {
            const isReject = opt.kind.startsWith("reject")
            const preferReject = parsed.defaultToNo || Boolean(highRiskGuard)
            const emphasized = preferReject ? isReject : !isReject
            return (
              <Button
                key={opt.option_id}
                variant={emphasized ? "default" : "outline"}
                className="h-auto min-h-9 max-w-full min-w-0 shrink justify-start rounded-2xl py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
                disabled={controlsBusy}
                title={opt.name}
                onClick={() => {
                  if (
                    canSaveAntigravityRule &&
                    !highRiskGuard &&
                    opt.kind === "allow_once" &&
                    topSafeAllowSuggestion
                  ) {
                    recordManualAntigravityApproval(
                      workspacePath,
                      topSafeAllowSuggestion.rule
                    )
                  }
                  respond(opt.option_id)
                }}
              >
                <span className="min-w-0 line-clamp-3">{opt.name}</span>
              </Button>
            )
          })}
          {canRejectWithNote && (
            <Button
              className="h-auto min-h-9 max-w-full min-w-0 shrink justify-start gap-1.5 rounded-2xl py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
              disabled={controlsBusy}
              onClick={() => {
                const nextOpen = !rejectDrawerOpen
                if (!nextOpen) {
                  blurFocusedDescendant(rejectDrawerRef.current)
                } else if (ruleDrawerOpen) {
                  blurFocusedDescendant(ruleDrawerRef.current)
                }
                setRejectNoteState({
                  requestId: currentRequestId,
                  open: nextOpen,
                  draft: rejectDraft,
                  includeContext: rejectIncludeContext,
                })
                if (nextOpen && ruleDrawerOpen) {
                  setRuleState({
                    requestId: currentRequestId,
                    open: false,
                    scope: ruleScope,
                    bucket: ruleBucket,
                    draft: ruleDraft,
                    edited: isCurrentRuleState ? ruleState.edited : false,
                  })
                }
              }}
              type="button"
              variant="outline"
            >
              <MessageSquareText className="h-3.5 w-3.5" />
              {t("rejectWithNoteToggle")}
            </Button>
          )}
          {canSaveAntigravityRule &&
            !highRiskGuard &&
            allowOption &&
            allowSuggestedRule && (
              <>
                {connectionId ? (
                  <Button
                    className="h-auto min-h-9 max-w-full min-w-0 shrink justify-start rounded-2xl py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
                    disabled={controlsBusy}
                    onClick={() =>
                      handleSaveRule(allowOption.option_id, {
                        bucket: "allow",
                        scope: "session",
                        rule: allowSuggestedRule,
                      })
                    }
                    title={allowSuggestedRule}
                    type="button"
                    variant="outline"
                  >
                    {t("allowForSession")}
                  </Button>
                ) : null}
                {workspacePath ? (
                  <Button
                    className="h-auto min-h-9 max-w-full min-w-0 shrink justify-start rounded-2xl py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
                    disabled={controlsBusy}
                    onClick={() =>
                      handleSaveRule(allowOption.option_id, {
                        bucket: "allow",
                        scope: "project",
                        rule: allowSuggestedRule,
                      })
                    }
                    title={allowSuggestedRule}
                    type="button"
                    variant="outline"
                  >
                    {t("allowForProject")}
                  </Button>
                ) : null}
              </>
            )}
          {canSaveAntigravityRule && (
            <Button
              className="h-auto min-h-9 max-w-full min-w-0 shrink justify-start gap-1.5 rounded-2xl py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
              disabled={controlsBusy}
              onClick={() => {
                const nextOpen = !ruleDrawerOpen
                if (!nextOpen) {
                  blurFocusedDescendant(ruleDrawerRef.current)
                } else if (rejectDrawerOpen) {
                  blurFocusedDescendant(rejectDrawerRef.current)
                }
                setRuleState({
                  requestId: currentRequestId,
                  open: nextOpen,
                  scope: ruleScope,
                  bucket: ruleBucket,
                  draft: ruleDraft,
                  edited: isCurrentRuleState ? ruleState.edited : false,
                })
                if (nextOpen && rejectDrawerOpen) {
                  setRejectNoteState({
                    requestId: currentRequestId,
                    open: false,
                    draft: rejectDraft,
                    includeContext: rejectIncludeContext,
                  })
                }
              }}
              type="button"
              variant="outline"
            >
              <ShieldPlus className="h-3.5 w-3.5" />
              {t("saveRuleToggle")}
            </Button>
          )}
        </div>
        {responseState === "failed" && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {t("respondFailed")}
          </p>
        )}
      </div>
    </div>
  )
}
