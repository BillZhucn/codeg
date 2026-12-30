"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertCircle,
  ArrowRightLeft,
  ChevronDown,
  ChevronUp,
  FileCode2,
  Loader2,
  RefreshCw,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { AgentIcon } from "@/components/agent-icon"
import { AgentConfigSection } from "@/components/automations/agent-config-section"
import { useAgentOptions } from "@/components/automations/use-agent-options"
import { askConfigOptions } from "@/components/message/selection-ask-composer"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useTabActions } from "@/contexts/tab-context"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { seedRetainedMessageQueue } from "@/hooks/use-message-queue"
import {
  createConversationHandoff,
  makeConversationTabId,
  previewConversationHandoff,
  type PortableHandoffPreview,
} from "@/lib/portable-handoff-api"
import { toErrorMessage } from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  getSavedModeId,
  getSavedPrefsForConnect,
  setConnectSelection,
} from "@/lib/selector-prefs-storage"
import { TurnBusyError } from "@/lib/turn-busy"
import type { AgentType, SessionConfigOptionInfo } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

export interface PortableHandoffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sourceConversationId: number
  sourceAgentType: AgentType
  sourceTitle?: string | null
  workingDir?: string | null
  sourceBusy?: boolean
}

function currentConfigOptionValue(option: SessionConfigOptionInfo): string {
  return option.kind.type === "boolean"
    ? String(option.kind.current_value)
    : option.kind.current_value
}

export function PortableHandoffDialog(props: PortableHandoffDialogProps) {
  const { open, onOpenChange } = props
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <PortableHandoffDialogBody
          key={props.sourceConversationId}
          {...props}
        />
      ) : null}
    </Dialog>
  )
}

function PortableHandoffDialogBody({
  open,
  onOpenChange,
  sourceConversationId,
  sourceAgentType,
  sourceTitle,
  workingDir,
  sourceBusy = false,
}: PortableHandoffDialogProps) {
  const t = useTranslations("Folder.portableHandoff")
  const { agents } = useAcpAgents()
  const { openTab } = useTabActions()
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  const upsertFolder = useAppWorkspaceStore((s) => s.upsertFolder)
  const storeInProgress = useAppWorkspaceStore(
    (s) =>
      s.conversations.find((c) => c.id === sourceConversationId)?.status ===
      "in_progress"
  )
  const liveBusy = sourceBusy || storeInProgress

  const enabledAgents = useMemo(
    () => agents.filter((a) => a.enabled && a.available),
    [agents]
  )

  const defaultTargetAgent = useMemo<AgentType>(() => {
    const other = enabledAgents.find((a) => a.agent_type !== sourceAgentType)
    return other?.agent_type ?? enabledAgents[0]?.agent_type ?? sourceAgentType
  }, [enabledAgents, sourceAgentType])

  const [pickedAgent, setPickedAgent] = useState<AgentType | null>(null)
  const targetAgent = pickedAgent ?? defaultTargetAgent
  const [pickedModeId, setPickedModeId] = useState<string | null | undefined>(
    undefined
  )
  const modeId =
    pickedModeId === undefined ? getSavedModeId(targetAgent) : pickedModeId
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [continuationPrompt, setContinuationPrompt] = useState("")
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [fetchResult, setFetchResult] = useState<
    | { id: number; tick: number; ok: true; preview: PortableHandoffPreview }
    | { id: number; tick: number; ok: false; error: string }
    | null
  >(null)
  const [busyTransitionState, setBusyTransitionState] = useState({
    prevBusy: liveBusy,
    settledCount: 0,
  })
  if (busyTransitionState.prevBusy !== liveBusy) {
    setBusyTransitionState({
      prevBusy: liveBusy,
      settledCount:
        busyTransitionState.prevBusy && !liveBusy
          ? busyTransitionState.settledCount + 1
          : busyTransitionState.settledCount,
    })
  }
  const [manualRefreshCount, setManualRefreshCount] = useState(0)
  const activeTick = busyTransitionState.settledCount + manualRefreshCount
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open || sourceConversationId <= 0) return
    let cancelled = false
    const requestTick = activeTick
    previewConversationHandoff(sourceConversationId)
      .then((res) => {
        if (!cancelled) {
          setFetchResult({
            id: sourceConversationId,
            tick: requestTick,
            ok: true,
            preview: res,
          })
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setFetchResult({
            id: sourceConversationId,
            tick: requestTick,
            ok: false,
            error: toErrorMessage(err),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, sourceConversationId, activeTick])

  const currentResult =
    fetchResult && fetchResult.id === sourceConversationId ? fetchResult : null
  const preview = currentResult?.ok ? currentResult.preview : null
  const previewError =
    currentResult && !currentResult.ok ? currentResult.error : null
  const previewLoading =
    open && sourceConversationId > 0 && currentResult == null
  const refreshing =
    open &&
    sourceConversationId > 0 &&
    currentResult != null &&
    currentResult.tick !== activeTick

  // If the backend snapshot reported `sourceBusy: true` (e.g. opened from the
  // header `⋯` menu while a turn was finishing), poll gently until the backend
  // reports idle so the button unlocks and the preview includes the finished turn.
  const backendReportedBusy = Boolean(preview?.sourceBusy)
  useEffect(() => {
    if (
      !open ||
      sourceConversationId <= 0 ||
      liveBusy ||
      !backendReportedBusy ||
      refreshing
    ) {
      return
    }
    const timer = window.setTimeout(() => {
      setManualRefreshCount((n) => n + 1)
    }, 1500)
    return () => {
      window.clearTimeout(timer)
    }
  }, [open, sourceConversationId, liveBusy, backendReportedBusy, refreshing])

  const handleSelectAgent = useCallback((next: AgentType) => {
    setPickedAgent(next)
    setPickedModeId(getSavedModeId(next))
    setPicks({})
  }, [])

  const savedPrefs = useMemo(
    () => getSavedPrefsForConnect(targetAgent).configValues ?? {},
    [targetAgent]
  )
  const probeValues = useMemo(
    () => ({ ...savedPrefs, ...picks }),
    [savedPrefs, picks]
  )
  const probe = useAgentOptions(
    targetAgent,
    workingDir ?? null,
    open,
    probeValues,
    [],
    null,
    // A linked continuation is a newly created, user-started session. Probe
    // the same source rules the agent will use when its new tab opens.
    true
  )
  const snapshot = probe.current ? probe.snapshot : null
  const resolvedConfigOptions = useMemo(
    () => askConfigOptions(snapshot?.config_options ?? [], savedPrefs, picks),
    [snapshot?.config_options, savedPrefs, picks]
  )

  const handleConfigChange = useCallback(
    (optionId: string, valueId: string | null) => {
      setPicks((prev) => {
        const next = { ...prev }
        if (valueId == null) delete next[optionId]
        else next[optionId] = valueId
        return next
      })
    },
    []
  )

  const busy = liveBusy || backendReportedBusy
  const emptyHistory = preview != null && preview.totalTurns === 0
  const canSubmit =
    !submitting &&
    !previewLoading &&
    !refreshing &&
    !previewError &&
    preview != null &&
    !busy &&
    !emptyHistory &&
    enabledAgents.length > 0

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !preview) return
    setSubmitting(true)
    try {
      const configValues: Record<string, string> = {
        ...savedPrefs,
        ...picks,
      }
      for (const opt of resolvedConfigOptions) {
        configValues[opt.id] = currentConfigOptionValue(opt)
      }
      const effectiveModeId = resolvedConfigOptions.length === 0 ? modeId : null
      const promptText = continuationPrompt.trim() || t("defaultPrompt")

      const created = await createConversationHandoff({
        sourceConversationId,
        targetAgentType: targetAgent,
        continuationPrompt: promptText,
        modeId: effectiveModeId,
        configValues,
        contextMarkdown: preview.contextMarkdown,
      })

      if (created.folder) {
        upsertFolder(created.folder)
      }

      const targetTabId = makeConversationTabId(
        created.folderId,
        created.agentType,
        created.conversationId
      )
      if (Object.keys(configValues).length > 0) {
        setConnectSelection(targetTabId, created.agentType, configValues)
      }
      seedRetainedMessageQueue(targetTabId, `conv:${created.conversationId}`, {
        draft: {
          blocks: [{ type: "text", text: created.promptEnvelope }],
          displayText: created.promptEnvelope,
        },
        modeId: effectiveModeId,
      })

      refreshConversations()
      openTab(
        created.folderId,
        created.conversationId,
        created.agentType,
        true,
        created.title ?? undefined
      )
      onOpenChange(false)
    } catch (err) {
      if (err instanceof TurnBusyError) {
        toast.warning(t("sourceBusyWarning"))
      } else {
        toast.error(t("handoffFailed", { error: toErrorMessage(err) }))
      }
    } finally {
      setSubmitting(false)
    }
  }, [
    canSubmit,
    continuationPrompt,
    modeId,
    onOpenChange,
    openTab,
    picks,
    preview,
    refreshConversations,
    resolvedConfigOptions,
    savedPrefs,
    sourceConversationId,
    t,
    targetAgent,
    upsertFolder,
  ])

  const displaySourceTitle =
    formatConversationTitle(sourceTitle ?? preview?.sourceTitle ?? "") ||
    t("untitled")

  return (
    <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <ArrowRightLeft className="size-4 shrink-0" aria-hidden="true" />
          <span>{t("dialogTitle")}</span>
        </DialogTitle>
        <DialogDescription>{t("dialogDescription")}</DialogDescription>
      </DialogHeader>

      <div className="min-w-0 space-y-4 text-sm">
        {/* Source summary pill */}
        <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs">
          <span className="shrink-0 text-muted-foreground">
            {t("sourceLabel")}
          </span>
          <AgentIcon
            agentType={sourceAgentType}
            className="size-3.5 shrink-0"
          />
          <span className="shrink-0 font-medium">
            {getAgentLabel(sourceAgentType)}
          </span>
          <span className="shrink-0 font-mono text-muted-foreground">
            #{sourceConversationId}
          </span>
          <span className="min-w-0 truncate text-muted-foreground">
            {displaySourceTitle}
          </span>
        </div>

        {/* Target agent selector */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">
            {t("targetAgentLabel")}
          </div>
          {enabledAgents.length === 0 ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {t("noEnabledAgents")}
            </div>
          ) : (
            <div
              role="radiogroup"
              aria-label={t("targetAgentLabel")}
              className="flex flex-wrap gap-1.5"
            >
              {enabledAgents.map((agent) => {
                const selected = agent.agent_type === targetAgent
                return (
                  <button
                    key={agent.agent_type}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleSelectAgent(agent.agent_type)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                      selected
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border/70 bg-card/50 text-foreground/85 hover:bg-accent/50"
                    )}
                  >
                    <AgentIcon
                      agentType={agent.agent_type}
                      className="size-3.5 shrink-0"
                    />
                    <span>{agent.name || getAgentLabel(agent.agent_type)}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Target agent model / effort / mode config */}
        {enabledAgents.length > 0 ? (
          <div className="rounded-lg border border-border/60 bg-card/30 p-3">
            <AgentConfigSection
              snapshot={snapshot}
              agentType={targetAgent}
              loading={!probe.current && probe.error == null}
              stale={!probe.current}
              error={probe.error}
              onReload={probe.reload}
              modeId={modeId}
              configValues={probeValues}
              onModeChange={setPickedModeId}
              onConfigChange={handleConfigChange}
              layout="stacked"
            />
          </div>
        ) : null}

        {/* Compacted handoff summary & collapsible preview */}
        <div className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-2">
          {previewLoading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>{t("loadingPreview")}</span>
            </div>
          ) : previewError ? (
            <div className="flex items-center gap-2 text-xs text-destructive">
              <AlertCircle className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{previewError}</span>
            </div>
          ) : preview ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {t("contextSummaryHeading")}
                </span>
                <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {t("turnsBadge", {
                    included: preview.includedTurns,
                    total: preview.totalTurns,
                  })}
                </span>
                {preview.touchedFiles.length > 0 ? (
                  <span className="inline-flex items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    <FileCode2 className="size-3 shrink-0" />
                    {t("filesBadge", {
                      count: preview.touchedFiles.length,
                    })}
                  </span>
                ) : null}
                <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {t("tokensBadge", {
                    tokens: preview.estimatedTokens.toLocaleString(),
                  })}
                </span>
                {preview.contextMarkdown ? (
                  <div className="ms-auto flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="handoff-preview-refresh"
                      aria-label={t("loadingPreview")}
                      disabled={refreshing || submitting}
                      onClick={() => setManualRefreshCount((n) => n + 1)}
                      className="inline-flex items-center text-muted-foreground hover:text-foreground disabled:opacity-50"
                    >
                      <RefreshCw
                        className={cn("size-3.5", refreshing && "animate-spin")}
                      />
                    </button>
                    <button
                      type="button"
                      data-testid="handoff-preview-toggle"
                      onClick={() => setPreviewExpanded((v) => !v)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <span>
                        {previewExpanded ? t("hidePreview") : t("showPreview")}
                      </span>
                      {previewExpanded ? (
                        <ChevronUp className="size-3.5" />
                      ) : (
                        <ChevronDown className="size-3.5" />
                      )}
                    </button>
                  </div>
                ) : null}
              </div>

              {preview.truncated ? (
                <p className="text-[11px] text-muted-foreground">
                  {t("truncatedNotice")}
                </p>
              ) : null}

              {previewExpanded && preview.contextMarkdown ? (
                <div
                  data-testid="handoff-preview-markdown"
                  className="max-h-56 overflow-y-auto rounded border border-border/50 bg-background/70 p-2.5 text-xs"
                >
                  <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground/90">
                    {preview.contextMarkdown}
                  </pre>
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        {busy ? (
          <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>{t("sourceBusyWarning")}</span>
          </div>
        ) : emptyHistory ? (
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>{t("emptyConversationWarning")}</span>
          </div>
        ) : null}

        {/* Continuation instruction */}
        <div className="space-y-1.5">
          <label
            htmlFor="portable-handoff-instruction"
            className="text-xs font-medium text-muted-foreground"
          >
            {t("instructionLabel")}
          </label>
          <Textarea
            id="portable-handoff-instruction"
            value={continuationPrompt}
            onChange={(e) => setContinuationPrompt(e.target.value)}
            placeholder={t("defaultPrompt")}
            rows={3}
            className="resize-y text-sm"
          />
        </div>
      </div>

      <DialogFooter>
        <Button
          variant="outline"
          onClick={() => onOpenChange(false)}
          disabled={submitting}
        >
          {t("cancel")}
        </Button>
        <Button onClick={handleSubmit} disabled={!canSubmit}>
          {submitting ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              <span>{t("starting")}</span>
            </>
          ) : (
            <>
              <ArrowRightLeft className="size-3.5" />
              <span>{t("startHandoff")}</span>
            </>
          )}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
