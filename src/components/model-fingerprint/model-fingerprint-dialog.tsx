"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Bot,
  Check,
  Copy,
  ExternalLink,
  Fingerprint,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Zap,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { AgentIcon } from "@/components/agent-icon"
import { ModelIdInputWithFetch } from "@/components/settings/provider-models"
import { SegmentedFilter } from "@/components/token-usage/token-usage-filters"
import { Badge } from "@/components/ui/badge"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useProviderModels } from "@/hooks/use-provider-models"
import {
  acpListAgents,
  listModelProviders,
  listProviderModels,
  modelFingerprintAgentDetect,
  modelFingerprintAgentProbe,
  modelFingerprintAnalyze,
  modelFingerprintBankStatus,
  modelFingerprintCancel,
  modelFingerprintDetect,
  modelFingerprintGenerateChallenges,
  modelFingerprintHistoryDelete,
  modelFingerprintHistoryList,
  modelFingerprintHistorySave,
  modelFingerprintListAgentModels,
  modelFingerprintProbe,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { subscribe } from "@/lib/platform"
import type {
  AcpAgentInfo,
  AgentFingerprintModelListResult,
  AgentType,
  FingerprintAnalysis,
  FingerprintApi,
  FingerprintBankStatus,
  FingerprintChallenge,
  FingerprintHistoryEntry,
  FingerprintProgressEvent,
  FingerprintSample,
  ModelProviderInfo,
  ProviderProtocol,
} from "@/lib/types"
import { cn, randomUUID } from "@/lib/utils"
import {
  agentOptionsToCandidates,
  apiToModelsProtocol,
  batchRowToHistoryItem,
  buildHistoryEntry,
  firstSampleByteMs,
  firstSampleResponseModel,
  hostLabelOf,
  isLikelyNonChatModel,
  makeBatchRow,
  mergeCandidateModels,
  normalizeBatchBaseUrl,
  parseManualModelIds,
  runPool,
  stripEndpointSuffixForModelsList,
  type BatchModelRow,
} from "./batch-helpers"
import { BatchResultsTable } from "./batch-results-table"
import { FingerprintHistoryPanel } from "./history-panel"
import { ResultPanel, SampleProgressGrid } from "./result-panel"

export const MODEL_FINGERPRINT_PROGRESS_EVENT = "model-fingerprint://progress"
const CUSTOM_PROVIDER_VALUE = "__custom__"
const AGENT_DEFAULT_MODEL_VALUE = "__agent_default__"
const LM_IKALE_URL = "https://lm.ikale.io"
const API_AUTO_FINGERPRINT_GUARD = 20
const AGENT_AUTO_FINGERPRINT_GUARD = 12
const API_PROBE_CONCURRENCY = 4
const AGENT_PROBE_CONCURRENCY = 2

const API_OPTIONS: FingerprintApi[] = [
  "responses",
  "chat_completions",
  "messages",
  "gemini",
]

type DialogTab = "api" | "agent" | "manual" | "history"
type SubMode = "single" | "batch"

function protocolToApi(protocol: ProviderProtocol): FingerprintApi {
  switch (protocol) {
    case "anthropic_messages":
      return "messages"
    case "openai_chat":
      return "chat_completions"
    case "openai_responses":
      return "responses"
    case "gemini":
      return "gemini"
  }
}

export function ModelFingerprintDialog({
  open,
  onOpenChange,
  initialProviderId = null,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialProviderId?: number | null
}) {
  const t = useTranslations("ModelFingerprint")
  const [tab, setTab] = useState<DialogTab>("api")
  const [bankStatus, setBankStatus] = useState<FingerprintBankStatus | null>(
    null
  )
  const [bankLoading, setBankLoading] = useState(false)
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [agents, setAgents] = useState<AcpAgentInfo[]>([])
  const [historyEntries, setHistoryEntries] = useState<
    FingerprintHistoryEntry[]
  >([])

  // API state
  const [apiSubMode, setApiSubMode] = useState<SubMode>("single")
  const [providerValue, setProviderValue] = useState<string>(
    CUSTOM_PROVIDER_VALUE
  )
  const [api, setApi] = useState<FingerprintApi>("responses")
  const [baseUrl, setBaseUrl] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState("")
  const [apiBatchRows, setApiBatchRows] = useState<BatchModelRow[]>([])
  const [apiBatchTargetKey, setApiBatchTargetKey] = useState<string | null>(
    null
  )
  const [apiBatchSearch, setApiBatchSearch] = useState("")
  const [filterNonChat, setFilterNonChat] = useState(true)
  const [manualModelsText, setManualModelsText] = useState("")
  const [apiFetchNotice, setApiFetchNotice] = useState<string | null>(null)
  const [apiGuardNotice, setApiGuardNotice] = useState<string | null>(null)
  const [apiBatchPhase, setApiBatchPhase] = useState<{
    stage: "probing" | "fingerprinting"
    done: number
    total: number
  } | null>(null)

  // Local Agent state
  const [agentSubMode, setAgentSubMode] = useState<SubMode>("batch")
  const [selectedAgentType, setSelectedAgentType] = useState<AgentType | "">("")
  const [agentModelsLoading, setAgentModelsLoading] = useState(false)
  const [agentModelList, setAgentModelList] =
    useState<AgentFingerprintModelListResult | null>(null)
  const [agentSelectedModel, setAgentSelectedModel] = useState<string>(
    AGENT_DEFAULT_MODEL_VALUE
  )
  const [agentBatchRows, setAgentBatchRows] = useState<BatchModelRow[]>([])
  const [agentBatchSearch, setAgentBatchSearch] = useState("")
  const [agentGuardNotice, setAgentGuardNotice] = useState<string | null>(null)
  const [agentBatchPhase, setAgentBatchPhase] = useState<{
    stage: "probing" | "fingerprinting"
    done: number
    total: number
  } | null>(null)
  const [agentCleanedBanner, setAgentCleanedBanner] = useState(false)

  // Shared single-run & cancellation state
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [samples, setSamples] = useState<Record<number, FingerprintSample>>({})
  const [sampleChallenges, setSampleChallenges] = useState<
    Record<number, FingerprintChallenge>
  >({})
  const activeRunIdRef = useRef<string | null>(null)
  const batchCancelRef = useRef<{ cancelled: boolean }>({ cancelled: false })
  const activeBatchRunIdsRef = useRef<Set<string>>(new Set())
  const batchRunMapRef = useRef<
    Map<string, { scope: "api" | "agent"; modelId: string }>
  >(new Map())

  // Manual paste state
  const [challenges, setChallenges] = useState<FingerprintChallenge[]>([])
  const [manualReplies, setManualReplies] = useState<string[]>(["", "", ""])
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)
  const [scoring, setScoring] = useState(false)

  // Shared single analysis result (scoped to the tab that produced it)
  const [analysis, setAnalysis] = useState<FingerprintAnalysis | null>(null)
  const [analysisTab, setAnalysisTab] = useState<DialogTab | null>(null)
  const [apiRawCandidates, setApiRawCandidates] = useState<
    ReturnType<typeof mergeCandidateModels>
  >([])
  const [apiModelsLoading, setApiModelsLoading] = useState(false)

  const selectedProvider = useMemo(() => {
    if (providerValue === CUSTOM_PROVIDER_VALUE) return null
    const id = Number(providerValue)
    return providers.find((p) => p.id === id) ?? null
  }, [providerValue, providers])

  const apiTargetKey = useMemo(
    () =>
      JSON.stringify([
        providerValue,
        api,
        baseUrl.trim(),
        selectedProvider ? "" : apiKey.trim(),
      ]),
    [providerValue, api, baseUrl, selectedProvider, apiKey]
  )
  const apiTargetKeyRef = useRef(apiTargetKey)

  useEffect(() => {
    apiTargetKeyRef.current = apiTargetKey
  }, [apiTargetKey])

  const activeApiBatchRows = useMemo(
    () => (apiBatchTargetKey === apiTargetKey ? apiBatchRows : []),
    [apiBatchRows, apiBatchTargetKey, apiTargetKey]
  )
  const activeApiFetchNotice =
    apiBatchTargetKey === apiTargetKey ? apiFetchNotice : null
  const activeApiGuardNotice =
    apiBatchTargetKey === apiTargetKey ? apiGuardNotice : null

  const clearApiBatchState = useCallback(() => {
    setApiBatchRows([])
    setApiRawCandidates([])
    setApiBatchTargetKey(null)
    setApiFetchNotice(null)
    setApiGuardNotice(null)
    setRunError(null)
  }, [])

  const normalizedBaseForList = useMemo(
    () => stripEndpointSuffixForModelsList(baseUrl),
    [baseUrl]
  )

  const batchBaseUrl = useMemo(
    () => normalizeBatchBaseUrl(api, baseUrl),
    [api, baseUrl]
  )

  const providerModels = useProviderModels(
    open && tab === "api" && normalizedBaseForList
      ? {
          protocol: apiToModelsProtocol(api),
          baseUrl: normalizedBaseForList,
          apiKey: selectedProvider ? "" : apiKey,
          providerId: selectedProvider ? selectedProvider.id : null,
        }
      : null
  )

  const availableAgents = useMemo(() => {
    const enabledInstalled = agents.filter((a) => a.available && a.enabled)
    if (enabledInstalled.length > 0) return enabledInstalled
    return agents.filter((a) => a.available)
  }, [agents])

  const loadBank = useCallback(async (refresh: boolean) => {
    setBankLoading(true)
    try {
      const next = await modelFingerprintBankStatus(refresh)
      setBankStatus(next)
      if (refresh && next.error) {
        toast.error(next.error)
      }
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      setBankLoading(false)
    }
  }, [])

  const persistHistory = useCallback(async (entry: FingerprintHistoryEntry) => {
    if (typeof modelFingerprintHistorySave !== "function") return
    try {
      const updated = await modelFingerprintHistorySave(entry)
      if (Array.isArray(updated)) {
        setHistoryEntries(updated)
      }
    } catch {
      // Best-effort history save should never fail the active test view.
    }
  }, [])

  const applyProviderSelection = useCallback(
    (provider: ModelProviderInfo, preserveModel = false) => {
      setProviderValue(String(provider.id))
      const firstEndpoint = provider.endpoints[0]
      if (firstEndpoint) {
        setApi(protocolToApi(firstEndpoint.protocol))
      }
      setBaseUrl(firstEndpoint?.baseUrl ?? "")
      setApiKey("")
      setModel((cur) => {
        if (preserveModel && cur.trim()) return cur
        return provider.models[0]?.id ?? ""
      })
      if (!preserveModel) {
        setApiBatchRows([])
        setApiRawCandidates([])
        setApiBatchTargetKey(null)
        setApiFetchNotice(null)
        setApiGuardNotice(null)
      }
    },
    []
  )

  useEffect(() => {
    if (!open) return
    let active = true
    modelFingerprintBankStatus(false)
      .then((next) => {
        if (active) setBankStatus(next)
      })
      .catch(() => {})
    listModelProviders()
      .then((rows) => {
        if (!active) return
        setProviders(rows)
        if (initialProviderId !== null) {
          const matched = rows.find((p) => p.id === initialProviderId)
          if (matched) {
            applyProviderSelection(
              matched,
              providerValue === String(matched.id)
            )
            return
          }
        }
        if (
          rows.length > 0 &&
          providerValue === CUSTOM_PROVIDER_VALUE &&
          !baseUrl
        ) {
          applyProviderSelection(rows[0], false)
        }
      })
      .catch(() => {})
    if (typeof acpListAgents === "function") {
      acpListAgents()
        .then((list) => {
          if (!active || !Array.isArray(list)) return
          setAgents(list)
          const usable = list.filter((a) => a.available && a.enabled)
          const fallback =
            usable.length > 0 ? usable : list.filter((a) => a.available)
          setSelectedAgentType((cur) => cur || fallback[0]?.agent_type || "")
        })
        .catch(() => {})
    }
    if (typeof modelFingerprintHistoryList === "function") {
      modelFingerprintHistoryList()
        .then((rows) => {
          if (active && Array.isArray(rows)) setHistoryEntries(rows)
        })
        .catch(() => {})
    }
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialize once per dialog open
  }, [open, initialProviderId])

  useEffect(() => {
    if (!open) return
    let active = true
    let unsub: (() => void) | null = null
    subscribe<FingerprintProgressEvent>(
      MODEL_FINGERPRINT_PROGRESS_EVENT,
      (event) => {
        if (!active) return
        if (event.runId === activeRunIdRef.current) {
          setSamples((prev) => ({ ...prev, [event.index]: event.sample }))
          setSampleChallenges((prev) => ({
            ...prev,
            [event.index]: event.challenge,
          }))
          return
        }
        const batchTarget = batchRunMapRef.current.get(event.runId)
        if (!batchTarget) return
        const updater = (prev: BatchModelRow[]) =>
          prev.map((row) =>
            row.id === batchTarget.modelId
              ? {
                  ...row,
                  samples: { ...row.samples, [event.index]: event.sample },
                  challenges: {
                    ...row.challenges,
                    [event.index]: event.challenge,
                  },
                }
              : row
          )
        if (batchTarget.scope === "api") {
          setApiBatchRows(updater)
        } else {
          setAgentBatchRows(updater)
        }
      }
    )
      .then((fn) => {
        if (!active) {
          fn()
        } else {
          unsub = fn
        }
      })
      .catch(() => {})
    return () => {
      active = false
      unsub?.()
    }
  }, [open])

  const loadManualChallenges = useCallback(async () => {
    try {
      const next = await modelFingerprintGenerateChallenges(3)
      setChallenges(next)
      setManualReplies(next.map(() => ""))
    } catch (err) {
      toast.error(toErrorMessage(err))
    }
  }, [])

  useEffect(() => {
    if (!open || tab !== "manual" || challenges.length > 0) return
    let active = true
    modelFingerprintGenerateChallenges(3)
      .then((next) => {
        if (!active) return
        setChallenges(next)
        setManualReplies(next.map(() => ""))
      })
      .catch((err) => {
        if (active) toast.error(toErrorMessage(err))
      })
    return () => {
      active = false
    }
  }, [open, tab, challenges.length])

  const handleCancelAll = useCallback(() => {
    batchCancelRef.current.cancelled = true
    const singleRunId = activeRunIdRef.current
    if (singleRunId) {
      void modelFingerprintCancel(singleRunId).catch(() => {})
    }
    for (const runId of activeBatchRunIdsRef.current) {
      void modelFingerprintCancel(runId).catch(() => {})
    }
  }, [])

  useEffect(
    () => () => {
      handleCancelAll()
    },
    [handleCancelAll]
  )

  const handleProviderChange = (value: string) => {
    if (value === CUSTOM_PROVIDER_VALUE) {
      setProviderValue(CUSTOM_PROVIDER_VALUE)
      setApiKey("")
      setApiBatchRows([])
      setApiRawCandidates([])
      setApiBatchTargetKey(null)
      setApiFetchNotice(null)
      setApiGuardNotice(null)
      return
    }
    const provider = providers.find((p) => String(p.id) === value)
    if (provider) {
      applyProviderSelection(provider, false)
    }
  }

  // ── API Single Detect ───────────────────────────────────────────────────
  const handleStartApiSingleDetect = async () => {
    const trimmedModel = model.trim()
    if (!trimmedModel) {
      setRunError(t("validationModelRequired"))
      return
    }
    if (!selectedProvider && (!baseUrl.trim() || !apiKey.trim())) {
      setRunError(t("validationEndpointRequired"))
      return
    }
    const runId = randomUUID()
    activeRunIdRef.current = runId
    setRunning(true)
    setRunError(null)
    setAnalysis(null)
    setSamples({})
    setSampleChallenges({})

    try {
      const result = await modelFingerprintDetect({
        providerId: selectedProvider?.id ?? null,
        baseUrl: baseUrl.trim() || null,
        apiKey: selectedProvider ? null : apiKey.trim(),
        model: trimmedModel,
        api,
        stream: true,
        strict: false,
        count: 3,
        parallel: 3,
        timeoutSecs: 120,
        runId,
      })
      const nextSamples: Record<number, FingerprintSample> = {}
      const nextChallenges: Record<number, FingerprintChallenge> = {}
      result.samples.forEach((s, idx) => {
        nextSamples[idx] = s
      })
      result.challenges.forEach((c, idx) => {
        nextChallenges[idx] = c
      })
      setSamples(nextSamples)
      setSampleChallenges(nextChallenges)
      setAnalysis(result.analysis)
      setAnalysisTab("api")
      if (result.error) setRunError(result.error)
      if (!bankStatus?.ready) {
        void loadBank(false)
      }
      if (result.error !== "Cancelled.") {
        const entry = buildHistoryEntry({
          sourceKind: selectedProvider ? "api_provider" : "api_custom",
          mode: "single",
          targetLabel:
            selectedProvider?.name ||
            hostLabelOf(baseUrl) ||
            t("customProvider"),
          providerId: selectedProvider?.id ?? null,
          api,
          baseUrl,
          ephemeralSessionsCleaned: false,
          items: [
            {
              model: trimmedModel,
              responseModel: firstSampleResponseModel(result.samples),
              fingerprintStatus: result.analysis
                ? result.analysis.decision
                : "failed",
              prediction: result.analysis?.prediction || null,
              predictionName: result.analysis?.predictionName || null,
              familyPredictionName:
                result.analysis?.familyPredictionName || null,
              probability: result.analysis?.probability ?? null,
              firstByteMs: firstSampleByteMs(result.samples),
              error: result.error,
              analysis: result.analysis,
            },
          ],
        })
        void persistHistory(entry)
      }
    } catch (err) {
      setRunError(toErrorMessage(err))
    } finally {
      if (activeRunIdRef.current === runId) {
        activeRunIdRef.current = null
      }
      setRunning(false)
    }
  }

  // ── API Batch (Scheme C: Two-Stage Probe -> Fingerprint) ────────────────
  const fetchApiBatchCandidates = useCallback(async (): Promise<
    BatchModelRow[]
  > => {
    setApiFetchNotice(null)
    setApiGuardNotice(null)
    if (!selectedProvider && (!baseUrl.trim() || !apiKey.trim())) {
      setRunError(t("validationEndpointRequired"))
      return []
    }
    setRunError(null)
    setApiModelsLoading(true)
    const runTargetKey = apiTargetKey
    let listed = providerModels.list?.models ?? []
    let fetchErrorText: string | null = null

    try {
      if (providerModels.request) {
        try {
          const fresh = await listProviderModels(providerModels.request)
          listed = fresh.models
        } catch (err) {
          fetchErrorText = toErrorMessage(err)
        }
      }

      if (apiTargetKeyRef.current !== runTargetKey) {
        return []
      }

      const merged = mergeCandidateModels(
        listed,
        selectedProvider?.models ?? []
      )
      setApiRawCandidates(merged)
      const filtered = filterNonChat
        ? merged.filter((m) => !isLikelyNonChatModel(m.id))
        : merged

      if (fetchErrorText) {
        setApiFetchNotice(t("modelsFetchFallback", { reason: fetchErrorText }))
      }

      const nextRows = filtered.map((c) => makeBatchRow(c, true))
      setApiBatchRows(nextRows)
      setApiBatchTargetKey(runTargetKey)
      return nextRows
    } finally {
      setApiModelsLoading(false)
    }
  }, [
    apiKey,
    apiTargetKey,
    baseUrl,
    filterNonChat,
    providerModels.list?.models,
    providerModels.request,
    selectedProvider,
    t,
  ])

  const handleAddManualModels = () => {
    const ids = parseManualModelIds(manualModelsText)
    if (ids.length === 0) return
    const currentKey = apiTargetKey
    setApiBatchRows((prev) => {
      const base = apiBatchTargetKey === currentKey ? prev : []
      const existing = new Set(base.map((r) => r.id))
      const added = ids
        .filter((id) => !existing.has(id))
        .map((id) => makeBatchRow({ id, label: null, group: null }, true))
      return [...base, ...added]
    })
    setApiBatchTargetKey(currentKey)
    setManualModelsText("")
  }

  const handleImportBankModels = () => {
    const bankModels = bankStatus?.models ?? []
    if (bankModels.length === 0) return
    const currentKey = apiTargetKey
    setApiBatchRows((prev) => {
      const base = apiBatchTargetKey === currentKey ? prev : []
      const existing = new Set(base.map((r) => r.id))
      const added = bankModels
        .filter((m) => !existing.has(m.id))
        .map((m) =>
          makeBatchRow(
            { id: m.id, label: m.displayName, group: m.familyName },
            true
          )
        )
      return [...base, ...added]
    })
    setApiBatchTargetKey(currentKey)
  }

  const runApiFingerprintStage = async (
    rowsSnapshot: BatchModelRow[],
    targetIds: string[],
    cancelSignal: { cancelled: boolean }
  ): Promise<BatchModelRow[]> => {
    let working = rowsSnapshot.map((row) =>
      targetIds.includes(row.id)
        ? {
            ...row,
            fingerprintState: "queued" as const,
            samples: {},
            challenges: {},
            analysis: null,
            error: null,
            firstByteMs: null,
          }
        : row
    )
    setApiBatchRows(working)

    let done = 0
    setApiBatchPhase({
      stage: "fingerprinting",
      done: 0,
      total: targetIds.length,
    })

    const updateRow = (id: string, patch: Partial<BatchModelRow>) => {
      working = working.map((r) => (r.id === id ? { ...r, ...patch } : r))
      setApiBatchRows((prev) =>
        prev.map((r) => (r.id === id ? { ...r, ...patch } : r))
      )
    }

    await runPool(targetIds, 1, cancelSignal, async (modelId) => {
      if (cancelSignal.cancelled) return
      const runId = randomUUID()
      activeBatchRunIdsRef.current.add(runId)
      batchRunMapRef.current.set(runId, { scope: "api", modelId })
      updateRow(modelId, { fingerprintState: "running" })

      try {
        const result = await modelFingerprintDetect({
          providerId: selectedProvider?.id ?? null,
          baseUrl: batchBaseUrl || null,
          apiKey: selectedProvider ? null : apiKey.trim(),
          model: modelId,
          api,
          stream: true,
          strict: false,
          count: 3,
          parallel: 3,
          timeoutSecs: 120,
          runId,
        })
        const nextSamples: Record<number, FingerprintSample> = {}
        const nextChallenges: Record<number, FingerprintChallenge> = {}
        result.samples.forEach((s, idx) => {
          nextSamples[idx] = s
        })
        result.challenges.forEach((c, idx) => {
          nextChallenges[idx] = c
        })
        const nextState = result.analysis ? result.analysis.decision : "failed"
        updateRow(modelId, {
          fingerprintState: nextState,
          samples: nextSamples,
          challenges: nextChallenges,
          analysis: result.analysis,
          error: result.error,
          firstByteMs: firstSampleByteMs(result.samples),
          responseModel:
            firstSampleResponseModel(result.samples) ??
            working.find((r) => r.id === modelId)?.responseModel ??
            null,
        })
      } catch (err) {
        updateRow(modelId, {
          fingerprintState: "failed",
          error: toErrorMessage(err),
        })
      } finally {
        activeBatchRunIdsRef.current.delete(runId)
        batchRunMapRef.current.delete(runId)
        done += 1
        setApiBatchPhase({
          stage: "fingerprinting",
          done,
          total: targetIds.length,
        })
      }
    })

    return working
  }

  const handleRunApiBatch = async (
    mode: "two_stage" | "probe_only" | "fingerprint_selected" | "retry_failed"
  ) => {
    if (!selectedProvider && (!baseUrl.trim() || !apiKey.trim())) {
      setRunError(t("validationEndpointRequired"))
      return
    }
    setRunError(null)
    setApiGuardNotice(null)

    const cancelSignal = { cancelled: false }
    batchCancelRef.current = cancelSignal
    setRunning(true)

    try {
      const runTargetKey = apiTargetKey
      let currentRows = apiBatchTargetKey === runTargetKey ? apiBatchRows : []
      if (
        (mode === "two_stage" || mode === "probe_only") &&
        currentRows.length === 0
      ) {
        currentRows = await fetchApiBatchCandidates()
      }

      if (mode === "fingerprint_selected") {
        const targetIds = currentRows
          .filter(
            (r) =>
              r.selected && (r.probeState === "ok" || r.probeState === "idle")
          )
          .map((r) => r.id)
        if (targetIds.length === 0) {
          setRunError(t("noReachableModels"))
          return
        }
        const finalRows = await runApiFingerprintStage(
          currentRows,
          targetIds,
          cancelSignal
        )
        const tested = finalRows.filter(
          (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
        )
        if (tested.length > 0) {
          void persistHistory(
            buildHistoryEntry({
              sourceKind: selectedProvider ? "api_provider" : "api_custom",
              mode: "batch",
              targetLabel:
                selectedProvider?.name ||
                hostLabelOf(baseUrl) ||
                t("customProvider"),
              providerId: selectedProvider?.id ?? null,
              api,
              baseUrl: batchBaseUrl,
              ephemeralSessionsCleaned: false,
              items: tested.map(batchRowToHistoryItem),
            })
          )
        }
        return
      }

      if (mode === "retry_failed") {
        const probeFailedIds = currentRows
          .filter((r) => r.probeState === "failed")
          .map((r) => r.id)
        const fpFailedIds = currentRows
          .filter(
            (r) =>
              r.probeState !== "failed" &&
              (r.fingerprintState === "failed" ||
                r.fingerprintState === "unscorable" ||
                r.fingerprintState === "not_model")
          )
          .map((r) => r.id)

        let working = currentRows
        if (probeFailedIds.length > 0) {
          let done = 0
          setApiBatchPhase({
            stage: "probing",
            done: 0,
            total: probeFailedIds.length,
          })
          await runPool(
            probeFailedIds,
            API_PROBE_CONCURRENCY,
            cancelSignal,
            async (modelId) => {
              if (cancelSignal.cancelled) return
              const runId = randomUUID()
              activeBatchRunIdsRef.current.add(runId)
              working = working.map((r) =>
                r.id === modelId
                  ? { ...r, probeState: "probing", probeError: null }
                  : r
              )
              setApiBatchRows(working)
              try {
                const res = await modelFingerprintProbe({
                  providerId: selectedProvider?.id ?? null,
                  baseUrl: batchBaseUrl || null,
                  apiKey: selectedProvider ? null : apiKey.trim(),
                  model: modelId,
                  api,
                  timeoutSecs: 15,
                  runId,
                })
                working = working.map((r) =>
                  r.id === modelId
                    ? {
                        ...r,
                        probeState: res.reachable ? "ok" : "failed",
                        probeLatencyMs: res.latencyMs,
                        probeHttpStatus: res.httpStatus,
                        probeError: res.error,
                        responseModel: res.responseModel ?? r.responseModel,
                        selected: res.reachable,
                      }
                    : r
                )
                setApiBatchRows(working)
              } catch (err) {
                working = working.map((r) =>
                  r.id === modelId
                    ? {
                        ...r,
                        probeState: "failed",
                        probeError: toErrorMessage(err),
                      }
                    : r
                )
                setApiBatchRows(working)
              } finally {
                activeBatchRunIdsRef.current.delete(runId)
                done += 1
                setApiBatchPhase({
                  stage: "probing",
                  done,
                  total: probeFailedIds.length,
                })
              }
            }
          )
        }

        const newlyReachable = probeFailedIds.filter(
          (id) => working.find((r) => r.id === id)?.probeState === "ok"
        )
        const nextFpIds = [...new Set([...fpFailedIds, ...newlyReachable])]
        if (!cancelSignal.cancelled && nextFpIds.length > 0) {
          working = await runApiFingerprintStage(
            working,
            nextFpIds,
            cancelSignal
          )
        }
        const tested = working.filter(
          (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
        )
        if (tested.length > 0) {
          void persistHistory(
            buildHistoryEntry({
              sourceKind: selectedProvider ? "api_provider" : "api_custom",
              mode: "batch",
              targetLabel:
                selectedProvider?.name ||
                hostLabelOf(baseUrl) ||
                t("customProvider"),
              providerId: selectedProvider?.id ?? null,
              api,
              baseUrl: batchBaseUrl,
              ephemeralSessionsCleaned: false,
              items: tested.map(batchRowToHistoryItem),
            })
          )
        }
        return
      }

      // Stage 1: Probe selected models
      const probeIds = currentRows.filter((r) => r.selected).map((r) => r.id)
      if (probeIds.length === 0) {
        setRunError(t("noModelsSelected"))
        return
      }

      let working = currentRows.map((row) =>
        row.selected
          ? {
              ...row,
              probeState: "idle" as const,
              probeLatencyMs: null,
              probeHttpStatus: null,
              probeError: null,
              fingerprintState: "idle" as const,
              samples: {},
              challenges: {},
              analysis: null,
              error: null,
              firstByteMs: null,
            }
          : row
      )
      setApiBatchRows(working)

      let probeDone = 0
      setApiBatchPhase({ stage: "probing", done: 0, total: probeIds.length })

      await runPool(
        probeIds,
        API_PROBE_CONCURRENCY,
        cancelSignal,
        async (modelId) => {
          if (cancelSignal.cancelled) return
          const runId = randomUUID()
          activeBatchRunIdsRef.current.add(runId)
          working = working.map((r) =>
            r.id === modelId ? { ...r, probeState: "probing" } : r
          )
          setApiBatchRows(working)

          try {
            const res = await modelFingerprintProbe({
              providerId: selectedProvider?.id ?? null,
              baseUrl: batchBaseUrl || null,
              apiKey: selectedProvider ? null : apiKey.trim(),
              model: modelId,
              api,
              timeoutSecs: 15,
              runId,
            })
            working = working.map((r) =>
              r.id === modelId
                ? {
                    ...r,
                    probeState: res.reachable ? "ok" : "failed",
                    probeLatencyMs: res.latencyMs,
                    probeHttpStatus: res.httpStatus,
                    probeError: res.error,
                    responseModel: res.responseModel ?? r.responseModel,
                    selected: res.reachable,
                  }
                : r
            )
            setApiBatchRows(working)
          } catch (err) {
            working = working.map((r) =>
              r.id === modelId
                ? {
                    ...r,
                    probeState: "failed",
                    probeError: toErrorMessage(err),
                    selected: false,
                  }
                : r
            )
            setApiBatchRows(working)
          } finally {
            activeBatchRunIdsRef.current.delete(runId)
            probeDone += 1
            setApiBatchPhase({
              stage: "probing",
              done: probeDone,
              total: probeIds.length,
            })
          }
        }
      )

      const reachableIds = working
        .filter((r) => probeIds.includes(r.id) && r.probeState === "ok")
        .map((r) => r.id)

      if (!cancelSignal.cancelled && mode === "two_stage") {
        if (reachableIds.length === 0) {
          setRunError(t("noReachableModels"))
        } else if (reachableIds.length > API_AUTO_FINGERPRINT_GUARD) {
          setApiGuardNotice(
            t("batchReachableGuard", {
              count: reachableIds.length,
              limit: API_AUTO_FINGERPRINT_GUARD,
            })
          )
        } else {
          working = await runApiFingerprintStage(
            working,
            reachableIds,
            cancelSignal
          )
        }
      }

      if (!bankStatus?.ready) {
        void loadBank(false)
      }

      const tested = working.filter(
        (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
      )
      if (tested.length > 0) {
        void persistHistory(
          buildHistoryEntry({
            sourceKind: selectedProvider ? "api_provider" : "api_custom",
            mode: "batch",
            targetLabel:
              selectedProvider?.name ||
              hostLabelOf(baseUrl) ||
              t("customProvider"),
            providerId: selectedProvider?.id ?? null,
            api,
            baseUrl: batchBaseUrl,
            ephemeralSessionsCleaned: false,
            items: tested.map(batchRowToHistoryItem),
          })
        )
      }
    } finally {
      setApiBatchPhase(null)
      setRunning(false)
    }
  }

  // ── Local Agent Discovery, Single & Two-Stage Batch (1B) ────────────────
  const handleLoadAgentModels = useCallback(
    async (
      agentTypeOverride?: AgentType
    ): Promise<{
      list: AgentFingerprintModelListResult | null
      rows: BatchModelRow[]
    }> => {
      const targetAgent = agentTypeOverride || selectedAgentType
      if (!targetAgent) {
        setRunError(t("validationAgentRequired"))
        return { list: null, rows: [] }
      }
      setAgentModelsLoading(true)
      setRunError(null)
      setAgentGuardNotice(null)
      try {
        const res = await modelFingerprintListAgentModels(targetAgent)
        setAgentModelList(res)
        const candidates = agentOptionsToCandidates(res.models)
        const rows =
          candidates.length > 0
            ? candidates.map((c) => makeBatchRow(c, true))
            : [
                makeBatchRow(
                  {
                    id: AGENT_DEFAULT_MODEL_VALUE,
                    label: t("agentDefaultModel"),
                    group: null,
                  },
                  true
                ),
              ]
        setAgentBatchRows(rows)
        setAgentSelectedModel(
          res.currentModel ||
            res.recommendedModel ||
            candidates[0]?.id ||
            AGENT_DEFAULT_MODEL_VALUE
        )
        return { list: res, rows }
      } catch (err) {
        setRunError(toErrorMessage(err))
        return { list: null, rows: [] }
      } finally {
        setAgentModelsLoading(false)
      }
    },
    [selectedAgentType, t]
  )

  const handleStartAgentSingleDetect = async () => {
    if (!selectedAgentType) {
      setRunError(t("validationAgentRequired"))
      return
    }
    const runId = randomUUID()
    activeRunIdRef.current = runId
    setRunning(true)
    setRunError(null)
    setAnalysis(null)
    setSamples({})
    setSampleChallenges({})
    setAgentCleanedBanner(false)

    const effectiveModel =
      agentSelectedModel === AGENT_DEFAULT_MODEL_VALUE
        ? null
        : agentSelectedModel.trim() || null

    try {
      const result = await modelFingerprintAgentDetect({
        agentType: selectedAgentType,
        modelOptionId: agentModelList?.modelOptionId ?? null,
        model: effectiveModel,
        strict: false,
        count: 3,
        parallel: 2,
        timeoutSecs: 120,
        runId,
      })
      const nextSamples: Record<number, FingerprintSample> = {}
      const nextChallenges: Record<number, FingerprintChallenge> = {}
      result.samples.forEach((s, idx) => {
        nextSamples[idx] = s
      })
      result.challenges.forEach((c, idx) => {
        nextChallenges[idx] = c
      })
      setSamples(nextSamples)
      setSampleChallenges(nextChallenges)
      setAnalysis(result.analysis)
      setAnalysisTab("agent")
      setAgentCleanedBanner(true)
      if (result.error) setRunError(result.error)
      if (!bankStatus?.ready) {
        void loadBank(false)
      }
      if (result.error !== "Cancelled.") {
        const displayModel =
          effectiveModel ||
          firstSampleResponseModel(result.samples) ||
          t("agentDefaultModel")
        void persistHistory(
          buildHistoryEntry({
            sourceKind: "local_agent",
            mode: "single",
            targetLabel: getAgentLabel(selectedAgentType),
            agentType: selectedAgentType,
            ephemeralSessionsCleaned: true,
            items: [
              {
                model: displayModel,
                responseModel: firstSampleResponseModel(result.samples),
                fingerprintStatus: result.analysis
                  ? result.analysis.decision
                  : "failed",
                prediction: result.analysis?.prediction || null,
                predictionName: result.analysis?.predictionName || null,
                familyPredictionName:
                  result.analysis?.familyPredictionName || null,
                probability: result.analysis?.probability ?? null,
                firstByteMs: firstSampleByteMs(result.samples),
                error: result.error,
                analysis: result.analysis,
              },
            ],
          })
        )
      }
    } catch (err) {
      setRunError(toErrorMessage(err))
      setAgentCleanedBanner(true)
    } finally {
      if (activeRunIdRef.current === runId) {
        activeRunIdRef.current = null
      }
      setRunning(false)
    }
  }

  const runAgentFingerprintStage = async (
    agentType: AgentType,
    modelOptionId: string | null,
    rowsSnapshot: BatchModelRow[],
    targetIds: string[],
    cancelSignal: { cancelled: boolean }
  ): Promise<BatchModelRow[]> => {
    let working = rowsSnapshot.map((row) =>
      targetIds.includes(row.id)
        ? {
            ...row,
            fingerprintState: "queued" as const,
            samples: {},
            challenges: {},
            analysis: null,
            error: null,
            firstByteMs: null,
          }
        : row
    )
    setAgentBatchRows(working)

    let done = 0
    setAgentBatchPhase({
      stage: "fingerprinting",
      done: 0,
      total: targetIds.length,
    })

    const updateRow = (id: string, patch: Partial<BatchModelRow>) => {
      working = working.map((r) => (r.id === id ? { ...r, ...patch } : r))
      setAgentBatchRows((prev) =>
        prev.map((r) => (r.id === id ? { ...r, ...patch } : r))
      )
    }

    await runPool(targetIds, 1, cancelSignal, async (rowId) => {
      if (cancelSignal.cancelled) return
      const runId = randomUUID()
      activeBatchRunIdsRef.current.add(runId)
      batchRunMapRef.current.set(runId, { scope: "agent", modelId: rowId })
      updateRow(rowId, { fingerprintState: "running" })

      const effectiveModel = rowId === AGENT_DEFAULT_MODEL_VALUE ? null : rowId
      try {
        const result = await modelFingerprintAgentDetect({
          agentType,
          modelOptionId,
          model: effectiveModel,
          strict: false,
          count: 3,
          parallel: 2,
          timeoutSecs: 120,
          runId,
        })
        const nextSamples: Record<number, FingerprintSample> = {}
        const nextChallenges: Record<number, FingerprintChallenge> = {}
        result.samples.forEach((s, idx) => {
          nextSamples[idx] = s
        })
        result.challenges.forEach((c, idx) => {
          nextChallenges[idx] = c
        })
        const nextState = result.analysis ? result.analysis.decision : "failed"
        updateRow(rowId, {
          fingerprintState: nextState,
          samples: nextSamples,
          challenges: nextChallenges,
          analysis: result.analysis,
          error: result.error,
          firstByteMs: firstSampleByteMs(result.samples),
          responseModel:
            firstSampleResponseModel(result.samples) ??
            working.find((r) => r.id === rowId)?.responseModel ??
            null,
        })
      } catch (err) {
        updateRow(rowId, {
          fingerprintState: "failed",
          error: toErrorMessage(err),
        })
      } finally {
        activeBatchRunIdsRef.current.delete(runId)
        batchRunMapRef.current.delete(runId)
        done += 1
        setAgentBatchPhase({
          stage: "fingerprinting",
          done,
          total: targetIds.length,
        })
      }
    })

    return working
  }

  const handleRunAgentBatch = async (
    mode: "two_stage" | "probe_only" | "fingerprint_selected" | "retry_failed"
  ) => {
    if (!selectedAgentType) {
      setRunError(t("validationAgentRequired"))
      return
    }
    setRunError(null)
    setAgentGuardNotice(null)
    setAgentCleanedBanner(false)

    const cancelSignal = { cancelled: false }
    batchCancelRef.current = cancelSignal
    setRunning(true)

    try {
      let currentList = agentModelList
      let currentRows = agentBatchRows
      if (
        (mode === "two_stage" || mode === "probe_only") &&
        (currentRows.length === 0 ||
          currentList?.agentType !== selectedAgentType)
      ) {
        const loaded = await handleLoadAgentModels(selectedAgentType)
        currentList = loaded.list
        currentRows = loaded.rows
      }
      const modelOptionId = currentList?.modelOptionId ?? null

      if (mode === "fingerprint_selected") {
        const targetIds = currentRows
          .filter(
            (r) =>
              r.selected && (r.probeState === "ok" || r.probeState === "idle")
          )
          .map((r) => r.id)
        if (targetIds.length === 0) {
          setRunError(t("noReachableModels"))
          return
        }
        const finalRows = await runAgentFingerprintStage(
          selectedAgentType,
          modelOptionId,
          currentRows,
          targetIds,
          cancelSignal
        )
        setAgentCleanedBanner(true)
        const tested = finalRows.filter(
          (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
        )
        if (tested.length > 0) {
          void persistHistory(
            buildHistoryEntry({
              sourceKind: "local_agent",
              mode: "batch",
              targetLabel: getAgentLabel(selectedAgentType),
              agentType: selectedAgentType,
              ephemeralSessionsCleaned: true,
              items: tested.map((r) => ({
                ...batchRowToHistoryItem(r),
                model:
                  r.id === AGENT_DEFAULT_MODEL_VALUE
                    ? r.responseModel || t("agentDefaultModel")
                    : r.id,
              })),
            })
          )
        }
        return
      }

      if (mode === "retry_failed") {
        const probeFailedIds = currentRows
          .filter((r) => r.probeState === "failed")
          .map((r) => r.id)
        const fpFailedIds = currentRows
          .filter(
            (r) =>
              r.probeState !== "failed" &&
              (r.fingerprintState === "failed" ||
                r.fingerprintState === "unscorable" ||
                r.fingerprintState === "not_model")
          )
          .map((r) => r.id)
        let working = currentRows
        if (probeFailedIds.length > 0) {
          let done = 0
          setAgentBatchPhase({
            stage: "probing",
            done: 0,
            total: probeFailedIds.length,
          })
          await runPool(
            probeFailedIds,
            AGENT_PROBE_CONCURRENCY,
            cancelSignal,
            async (rowId) => {
              if (cancelSignal.cancelled) return
              const runId = randomUUID()
              activeBatchRunIdsRef.current.add(runId)
              working = working.map((r) =>
                r.id === rowId
                  ? { ...r, probeState: "probing", probeError: null }
                  : r
              )
              setAgentBatchRows(working)
              try {
                const res = await modelFingerprintAgentProbe({
                  agentType: selectedAgentType,
                  modelOptionId,
                  model: rowId === AGENT_DEFAULT_MODEL_VALUE ? null : rowId,
                  timeoutSecs: 45,
                  runId,
                })
                working = working.map((r) =>
                  r.id === rowId
                    ? {
                        ...r,
                        probeState: res.reachable ? "ok" : "failed",
                        probeLatencyMs: res.latencyMs,
                        probeError: res.error,
                        responseModel: res.responseModel ?? r.responseModel,
                        selected: res.reachable,
                      }
                    : r
                )
                setAgentBatchRows(working)
              } catch (err) {
                working = working.map((r) =>
                  r.id === rowId
                    ? {
                        ...r,
                        probeState: "failed",
                        probeError: toErrorMessage(err),
                      }
                    : r
                )
                setAgentBatchRows(working)
              } finally {
                activeBatchRunIdsRef.current.delete(runId)
                done += 1
                setAgentBatchPhase({
                  stage: "probing",
                  done,
                  total: probeFailedIds.length,
                })
              }
            }
          )
        }
        const newlyReachable = probeFailedIds.filter(
          (id) => working.find((r) => r.id === id)?.probeState === "ok"
        )
        const nextFpIds = [...new Set([...fpFailedIds, ...newlyReachable])]
        if (!cancelSignal.cancelled && nextFpIds.length > 0) {
          working = await runAgentFingerprintStage(
            selectedAgentType,
            modelOptionId,
            working,
            nextFpIds,
            cancelSignal
          )
        }
        setAgentCleanedBanner(true)
        const tested = working.filter(
          (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
        )
        if (tested.length > 0) {
          void persistHistory(
            buildHistoryEntry({
              sourceKind: "local_agent",
              mode: "batch",
              targetLabel: getAgentLabel(selectedAgentType),
              agentType: selectedAgentType,
              ephemeralSessionsCleaned: true,
              items: tested.map((r) => ({
                ...batchRowToHistoryItem(r),
                model:
                  r.id === AGENT_DEFAULT_MODEL_VALUE
                    ? r.responseModel || t("agentDefaultModel")
                    : r.id,
              })),
            })
          )
        }
        return
      }

      const probeIds = currentRows.filter((r) => r.selected).map((r) => r.id)
      if (probeIds.length === 0) {
        setRunError(t("noModelsSelected"))
        return
      }

      let working = currentRows.map((row) =>
        row.selected
          ? {
              ...row,
              probeState: "idle" as const,
              probeLatencyMs: null,
              probeHttpStatus: null,
              probeError: null,
              fingerprintState: "idle" as const,
              samples: {},
              challenges: {},
              analysis: null,
              error: null,
              firstByteMs: null,
            }
          : row
      )
      setAgentBatchRows(working)

      let probeDone = 0
      setAgentBatchPhase({
        stage: "probing",
        done: 0,
        total: probeIds.length,
      })

      await runPool(
        probeIds,
        AGENT_PROBE_CONCURRENCY,
        cancelSignal,
        async (rowId) => {
          if (cancelSignal.cancelled) return
          const runId = randomUUID()
          activeBatchRunIdsRef.current.add(runId)
          working = working.map((r) =>
            r.id === rowId ? { ...r, probeState: "probing" } : r
          )
          setAgentBatchRows(working)
          try {
            const res = await modelFingerprintAgentProbe({
              agentType: selectedAgentType,
              modelOptionId,
              model: rowId === AGENT_DEFAULT_MODEL_VALUE ? null : rowId,
              timeoutSecs: 45,
              runId,
            })
            working = working.map((r) =>
              r.id === rowId
                ? {
                    ...r,
                    probeState: res.reachable ? "ok" : "failed",
                    probeLatencyMs: res.latencyMs,
                    probeError: res.error,
                    responseModel: res.responseModel ?? r.responseModel,
                    selected: res.reachable,
                  }
                : r
            )
            setAgentBatchRows(working)
          } catch (err) {
            working = working.map((r) =>
              r.id === rowId
                ? {
                    ...r,
                    probeState: "failed",
                    probeError: toErrorMessage(err),
                    selected: false,
                  }
                : r
            )
            setAgentBatchRows(working)
          } finally {
            activeBatchRunIdsRef.current.delete(runId)
            probeDone += 1
            setAgentBatchPhase({
              stage: "probing",
              done: probeDone,
              total: probeIds.length,
            })
          }
        }
      )

      const reachableIds = working
        .filter((r) => probeIds.includes(r.id) && r.probeState === "ok")
        .map((r) => r.id)

      if (!cancelSignal.cancelled && mode === "two_stage") {
        if (reachableIds.length === 0) {
          setRunError(t("noReachableModels"))
        } else if (reachableIds.length > AGENT_AUTO_FINGERPRINT_GUARD) {
          setAgentGuardNotice(
            t("batchReachableGuard", {
              count: reachableIds.length,
              limit: AGENT_AUTO_FINGERPRINT_GUARD,
            })
          )
        } else {
          working = await runAgentFingerprintStage(
            selectedAgentType,
            modelOptionId,
            working,
            reachableIds,
            cancelSignal
          )
        }
      }

      setAgentCleanedBanner(true)
      if (!bankStatus?.ready) {
        void loadBank(false)
      }

      const tested = working.filter(
        (r) => r.probeState !== "idle" || r.fingerprintState !== "idle"
      )
      if (tested.length > 0) {
        void persistHistory(
          buildHistoryEntry({
            sourceKind: "local_agent",
            mode: "batch",
            targetLabel: getAgentLabel(selectedAgentType),
            agentType: selectedAgentType,
            ephemeralSessionsCleaned: true,
            items: tested.map((r) => ({
              ...batchRowToHistoryItem(r),
              model:
                r.id === AGENT_DEFAULT_MODEL_VALUE
                  ? r.responseModel || t("agentDefaultModel")
                  : r.id,
            })),
          })
        )
      }
    } finally {
      setAgentBatchPhase(null)
      setRunning(false)
    }
  }

  // ── Manual Paste Scoring ────────────────────────────────────────────────
  const handleCopyPrompt = async (index: number, prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt)
      setCopiedIndex(index)
      window.setTimeout(
        () => setCopiedIndex((cur) => (cur === index ? null : cur)),
        1500
      )
    } catch {
      toast.error(t("copyFailed"))
    }
  }

  const handleManualAnalyze = async () => {
    const outputs = challenges
      .map((challenge, idx) => ({
        text: (manualReplies[idx] ?? "").trim(),
        expectedCount: challenge.expectedCount,
      }))
      .filter((o) => o.text.length > 0)
    if (outputs.length === 0) {
      setRunError(t("validationReplyRequired"))
      return
    }
    setScoring(true)
    setRunError(null)
    try {
      const next = await modelFingerprintAnalyze(outputs, false)
      setAnalysis(next)
      setAnalysisTab("manual")
      if (!bankStatus?.ready) {
        void loadBank(false)
      }
      void persistHistory(
        buildHistoryEntry({
          sourceKind: "manual",
          mode: "single",
          targetLabel: t("tabManual"),
          ephemeralSessionsCleaned: false,
          items: [
            {
              model: next.predictionName || t("unscorable"),
              fingerprintStatus: next.decision,
              prediction: next.prediction || null,
              predictionName: next.predictionName || null,
              familyPredictionName: next.familyPredictionName || null,
              probability: next.probability ?? null,
              analysis: next,
            },
          ],
        })
      )
    } catch (err) {
      setRunError(toErrorMessage(err))
    } finally {
      setScoring(false)
    }
  }

  // ── History Actions ─────────────────────────────────────────────────────
  const handleDeleteHistory = async (id: string) => {
    try {
      const updated = await modelFingerprintHistoryDelete(id)
      setHistoryEntries(updated)
    } catch (err) {
      toast.error(toErrorMessage(err))
    }
  }

  const handleClearHistory = async () => {
    try {
      const updated = await modelFingerprintHistoryDelete(null)
      setHistoryEntries(updated)
    } catch (err) {
      toast.error(toErrorMessage(err))
    }
  }

  const apiReachableSelectedCount = useMemo(
    () =>
      activeApiBatchRows.filter(
        (r) => r.selected && (r.probeState === "ok" || r.probeState === "idle")
      ).length,
    [activeApiBatchRows]
  )
  const apiHasFailed = useMemo(
    () =>
      activeApiBatchRows.some(
        (r) =>
          r.probeState === "failed" ||
          r.fingerprintState === "failed" ||
          r.fingerprintState === "unscorable" ||
          r.fingerprintState === "not_model"
      ),
    [activeApiBatchRows]
  )
  const agentReachableSelectedCount = useMemo(
    () =>
      agentBatchRows.filter(
        (r) => r.selected && (r.probeState === "ok" || r.probeState === "idle")
      ).length,
    [agentBatchRows]
  )
  const agentHasFailed = useMemo(
    () =>
      agentBatchRows.some(
        (r) =>
          r.probeState === "failed" ||
          r.fingerprintState === "failed" ||
          r.fingerprintState === "unscorable" ||
          r.fingerprintState === "not_model"
      ),
    [agentBatchRows]
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-4xl flex-col gap-3 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border px-5 pt-4 pb-3">
          <div className="flex flex-wrap items-center gap-2 pe-6">
            <Fingerprint className="size-4 text-primary" aria-hidden="true" />
            <DialogTitle className="text-sm font-semibold">
              {t("title")}
            </DialogTitle>
            {bankStatus?.ready ? (
              <Badge variant="secondary" className="text-[0.6875rem]">
                {t("bankReady", { count: bankStatus.modelCount })}
              </Badge>
            ) : (
              <Badge variant="outline" className="text-[0.6875rem]">
                {bankLoading ? t("bankLoading") : t("bankNotLoaded")}
              </Badge>
            )}
            <div className="ms-auto flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={bankLoading}
                onClick={() => void loadBank(true)}
              >
                <RefreshCw
                  className={cn("size-3.5", bankLoading && "animate-spin")}
                />
                {t("refreshBank")}
              </Button>
              <BrowserLink
                href={LM_IKALE_URL}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span>{t("openSite")}</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </BrowserLink>
            </div>
          </div>
          <DialogDescription className="text-xs">
            {t("subtitle")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pb-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedFilter
              ariaLabel={t("modeLabel")}
              value={tab}
              onChange={(next) => {
                setTab(next as DialogTab)
                setRunError(null)
              }}
              options={[
                { value: "api", label: t("tabApi") },
                { value: "agent", label: t("tabAgent") },
                { value: "manual", label: t("tabManual") },
                {
                  value: "history",
                  label:
                    historyEntries.length > 0
                      ? t("tabHistoryCount", { count: historyEntries.length })
                      : t("tabHistory"),
                },
              ]}
            />
          </div>

          {tab === "api" ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label className="text-xs">{t("providerLabel")}</Label>
                  <Select
                    value={providerValue}
                    onValueChange={handleProviderChange}
                    disabled={running}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {providers.map((p) => (
                        <SelectItem key={p.id} value={String(p.id)}>
                          {p.name}
                        </SelectItem>
                      ))}
                      <SelectItem value={CUSTOM_PROVIDER_VALUE}>
                        {t("customProvider")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-xs">{t("apiFormatLabel")}</Label>
                  <Select
                    value={api}
                    disabled={running}
                    onValueChange={(next) => {
                      const nextApi = next as FingerprintApi
                      if (nextApi === api) return
                      setApi(nextApi)
                      if (selectedProvider) {
                        const matched = selectedProvider.endpoints.find(
                          (e) => protocolToApi(e.protocol) === nextApi
                        )
                        if (matched) setBaseUrl(matched.baseUrl)
                      }
                      clearApiBatchState()
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {API_OPTIONS.map((opt) => (
                        <SelectItem key={opt} value={opt}>
                          {t(`apis.${opt}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {selectedProvider && selectedProvider.endpoints.length > 1 ? (
                <div className="flex flex-wrap gap-1.5">
                  {selectedProvider.endpoints.map((ep) => {
                    const epApi = protocolToApi(ep.protocol)
                    const active = api === epApi && baseUrl === ep.baseUrl
                    return (
                      <button
                        key={`${ep.protocol}-${ep.baseUrl}`}
                        type="button"
                        disabled={running}
                        onClick={() => {
                          if (epApi === api && ep.baseUrl === baseUrl) return
                          setApi(epApi)
                          setBaseUrl(ep.baseUrl)
                          clearApiBatchState()
                        }}
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 font-mono text-[0.6875rem]",
                          active
                            ? "border-primary/40 bg-primary/10 text-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {t(`apis.${epApi}`)}
                      </button>
                    )
                  })}
                </div>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label className="text-xs">{t("baseUrlLabel")}</Label>
                  <Input
                    value={baseUrl}
                    disabled={running}
                    onChange={(e) => {
                      setBaseUrl(e.target.value)
                      clearApiBatchState()
                    }}
                    placeholder="https://api.openai.com/v1"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("apiKeyLabel")}</Label>
                  <Input
                    type="password"
                    value={apiKey}
                    disabled={running || Boolean(selectedProvider)}
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      clearApiBatchState()
                    }}
                    placeholder={
                      selectedProvider
                        ? t("usingSavedKey")
                        : t("apiKeyPlaceholder")
                    }
                    className="h-8 text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                <SegmentedFilter
                  ariaLabel={t("subModeLabel")}
                  value={apiSubMode}
                  onChange={(next) => {
                    setApiSubMode(next as SubMode)
                    setRunError(null)
                  }}
                  options={[
                    { value: "single", label: t("subModeSingle") },
                    { value: "batch", label: t("subModeBatch") },
                  ]}
                />
                {apiBatchPhase ? (
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                    {apiBatchPhase.stage === "probing"
                      ? t("batchProgressProbing", {
                          done: apiBatchPhase.done,
                          total: apiBatchPhase.total,
                        })
                      : t("batchProgressFingerprinting", {
                          done: apiBatchPhase.done,
                          total: apiBatchPhase.total,
                        })}
                  </span>
                ) : null}
              </div>

              {apiSubMode === "single" ? (
                <>
                  <div className="space-y-1.5">
                    <Label className="text-xs">{t("modelLabel")}</Label>
                    <ModelIdInputWithFetch
                      value={model}
                      onChange={setModel}
                      state={providerModels}
                      disabled={running}
                      placeholder="claude-sonnet-4-5"
                      aria-label={t("modelLabel")}
                      className="font-mono text-xs"
                    />
                    {selectedProvider && selectedProvider.models.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {selectedProvider.models.slice(0, 10).map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            disabled={running}
                            onClick={() => setModel(m.id)}
                            className={cn(
                              "rounded-full border px-2 py-0.5 font-mono text-[0.6875rem] transition-colors",
                              model === m.id
                                ? "border-primary/40 bg-primary/10 text-foreground"
                                : "border-border bg-card text-muted-foreground hover:text-foreground"
                            )}
                          >
                            {m.id}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {running ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={handleCancelAll}
                      >
                        <Square className="size-3.5" />
                        {t("cancelRun")}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => void handleStartApiSingleDetect()}
                      >
                        <Play className="size-3.5" />
                        {t("startDetect")}
                      </Button>
                    )}
                    <span className="text-[0.6875rem] text-muted-foreground">
                      {t("detectHint")}
                    </span>
                  </div>

                  <SampleProgressGrid
                    samples={samples}
                    challenges={sampleChallenges}
                  />
                </>
              ) : (
                <div className="space-y-3" data-testid="api-batch-section">
                  <div className="flex flex-wrap items-center gap-2">
                    {running ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={handleCancelAll}
                      >
                        <Square className="size-3.5" />
                        {t("cancelRun")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={() => void handleRunApiBatch("two_stage")}
                        >
                          <Sparkles className="size-3.5" />
                          {t("startTwoStage")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={() => void handleRunApiBatch("probe_only")}
                        >
                          <Zap className="size-3.5" />
                          {t("startProbeOnly")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 text-xs"
                          disabled={apiModelsLoading}
                          onClick={() => void fetchApiBatchCandidates()}
                        >
                          <RefreshCw
                            className={cn(
                              "size-3.5",
                              apiModelsLoading && "animate-spin"
                            )}
                          />
                          {apiModelsLoading
                            ? t("fetchingModels")
                            : t("fetchModels")}
                        </Button>
                      </>
                    )}
                  </div>

                  <p className="text-[0.6875rem] text-muted-foreground">
                    {t("batchApiHint")}
                  </p>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Checkbox
                        checked={filterNonChat}
                        disabled={running}
                        onCheckedChange={(v) => {
                          const nextFilter = v === true
                          setFilterNonChat(nextFilter)
                          if (
                            apiBatchTargetKey === apiTargetKey &&
                            apiRawCandidates.length > 0
                          ) {
                            setApiBatchRows((prev) => {
                              const byId = new Map(prev.map((r) => [r.id, r]))
                              const manualExtras = prev.filter(
                                (r) =>
                                  !apiRawCandidates.some((c) => c.id === r.id)
                              )
                              const visible = nextFilter
                                ? apiRawCandidates.filter(
                                    (c) => !isLikelyNonChatModel(c.id)
                                  )
                                : apiRawCandidates
                              return [
                                ...visible.map(
                                  (c) => byId.get(c.id) ?? makeBatchRow(c, true)
                                ),
                                ...manualExtras,
                              ]
                            })
                          }
                        }}
                      />
                      <span>{t("filterNonChat")}</span>
                    </label>
                    {activeApiBatchRows.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        <div className="relative w-44">
                          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            value={apiBatchSearch}
                            onChange={(e) => setApiBatchSearch(e.target.value)}
                            placeholder={t("searchModelsPlaceholder")}
                            className="h-7 ps-7 text-xs"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={running}
                          onClick={() =>
                            setApiBatchRows((prev) =>
                              prev.map((r) => ({ ...r, selected: true }))
                            )
                          }
                        >
                          {t("selectAll")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={running}
                          onClick={() =>
                            setApiBatchRows((prev) =>
                              prev.map((r) => ({ ...r, selected: false }))
                            )
                          }
                        >
                          {t("selectNone")}
                        </Button>
                        {activeApiBatchRows.some(
                          (r) => r.probeState === "ok"
                        ) ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={running}
                            onClick={() =>
                              setApiBatchRows((prev) =>
                                prev.map((r) => ({
                                  ...r,
                                  selected: r.probeState === "ok",
                                }))
                              )
                            }
                          >
                            {t("selectReachable")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {activeApiFetchNotice ? (
                    <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      {activeApiFetchNotice}
                    </div>
                  ) : null}

                  {activeApiGuardNotice ? (
                    <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-700 dark:text-sky-300">
                      {activeApiGuardNotice}
                    </div>
                  ) : null}

                  {activeApiBatchRows.length > 0 ? (
                    <>
                      <BatchResultsTable
                        rows={activeApiBatchRows}
                        disabled={running}
                        searchQuery={apiBatchSearch}
                        onToggleSelect={(id, selected) =>
                          setApiBatchRows((prev) =>
                            prev.map((r) =>
                              r.id === id ? { ...r, selected } : r
                            )
                          )
                        }
                      />
                      {!running ? (
                        <div className="flex flex-wrap items-center gap-2">
                          {apiReachableSelectedCount > 0 &&
                          activeApiBatchRows.some(
                            (r) => r.probeState === "ok"
                          ) ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="h-7 text-xs"
                              onClick={() =>
                                void handleRunApiBatch("fingerprint_selected")
                              }
                            >
                              <Fingerprint className="size-3.5" />
                              {t("startFingerprintSelected", {
                                count: apiReachableSelectedCount,
                              })}
                            </Button>
                          ) : null}
                          {apiHasFailed ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() =>
                                void handleRunApiBatch("retry_failed")
                              }
                            >
                              <RotateCcw className="size-3.5" />
                              {t("retryFailed")}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : null}

                  <div className="space-y-1.5 border-t border-border/60 pt-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label className="text-[0.6875rem] text-muted-foreground">
                        {t("manualModelsLabel")}
                      </Label>
                      {bankStatus?.models.length ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={running}
                          className="h-6 text-[0.6875rem]"
                          onClick={handleImportBankModels}
                        >
                          <Plus className="size-3" />
                          {t("importBankModels")}
                        </Button>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        value={manualModelsText}
                        disabled={running}
                        onChange={(e) => setManualModelsText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault()
                            handleAddManualModels()
                          }
                        }}
                        placeholder={t("manualModelsPlaceholder")}
                        className="h-7 flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={running || !manualModelsText.trim()}
                        className="h-7 text-xs"
                        onClick={handleAddManualModels}
                      >
                        <Plus className="size-3" />
                        {t("addManualModels")}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : tab === "agent" ? (
            <div
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
              data-testid="local-agent-section"
            >
              <div className="flex items-start gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-[0.6875rem] text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
                <span>{t("agentIsolationNotice")}</span>
              </div>

              {availableAgents.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                  <Bot className="size-6 opacity-40" />
                  <span>{t("agentEmpty")}</span>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-48 flex-1 space-y-1">
                      <Label className="text-xs">{t("agentLabel")}</Label>
                      <Select
                        value={selectedAgentType}
                        disabled={running || agentModelsLoading}
                        onValueChange={(next) => {
                          setSelectedAgentType(next as AgentType)
                          setAgentModelList(null)
                          setAgentBatchRows([])
                          setAgentSelectedModel(AGENT_DEFAULT_MODEL_VALUE)
                          setAgentGuardNotice(null)
                          setAgentCleanedBanner(false)
                          setRunError(null)
                        }}
                      >
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {availableAgents.map((a) => (
                            <SelectItem key={a.agent_type} value={a.agent_type}>
                              <span className="inline-flex items-center gap-1.5">
                                <AgentIcon
                                  agentType={a.agent_type}
                                  className="size-3.5"
                                />
                                <span>{getAgentLabel(a.agent_type)}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={
                        running || agentModelsLoading || !selectedAgentType
                      }
                      onClick={() => void handleLoadAgentModels()}
                    >
                      <RefreshCw
                        className={cn(
                          "size-3.5",
                          agentModelsLoading && "animate-spin"
                        )}
                      />
                      {agentModelsLoading
                        ? t("agentLoadingModels")
                        : t("agentLoadModels")}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                    <SegmentedFilter
                      ariaLabel={t("subModeLabel")}
                      value={agentSubMode}
                      onChange={(next) => {
                        setAgentSubMode(next as SubMode)
                        setRunError(null)
                      }}
                      options={[
                        { value: "batch", label: t("subModeBatch") },
                        { value: "single", label: t("subModeSingle") },
                      ]}
                    />
                    <div className="flex items-center gap-2">
                      {agentBatchPhase ? (
                        <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                          <Loader2 className="size-3.5 animate-spin text-primary" />
                          {agentBatchPhase.stage === "probing"
                            ? t("batchProgressProbing", {
                                done: agentBatchPhase.done,
                                total: agentBatchPhase.total,
                              })
                            : t("batchProgressFingerprinting", {
                                done: agentBatchPhase.done,
                                total: agentBatchPhase.total,
                              })}
                        </span>
                      ) : null}
                      {agentCleanedBanner && !running ? (
                        <Badge
                          variant="outline"
                          className="gap-1 border-emerald-500/40 text-[0.6875rem] text-emerald-600 dark:text-emerald-400"
                          data-testid="ephemeral-cleaned-badge"
                        >
                          <ShieldCheck className="size-3" />
                          {t("ephemeralCleanedBadge")}
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  {agentSubMode === "single" ? (
                    <>
                      <div className="space-y-1">
                        <Label className="text-xs">{t("modelLabel")}</Label>
                        {agentModelList && agentModelList.models.length > 0 ? (
                          <Select
                            value={agentSelectedModel}
                            disabled={running}
                            onValueChange={setAgentSelectedModel}
                          >
                            <SelectTrigger className="h-8 font-mono text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={AGENT_DEFAULT_MODEL_VALUE}>
                                {t("agentDefaultModel")}
                              </SelectItem>
                              {agentModelList.models.map((m) => (
                                <SelectItem key={m.id} value={m.id}>
                                  {m.name !== m.id
                                    ? `${m.id} (${m.name})`
                                    : m.id}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            {agentModelList
                              ? t("agentNoAdvertisedModels")
                              : t("agentDefaultModel")}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {running ? (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={handleCancelAll}
                          >
                            <Square className="size-3.5" />
                            {t("cancelRun")}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={() => void handleStartAgentSingleDetect()}
                          >
                            <Play className="size-3.5" />
                            {t("startDetect")}
                          </Button>
                        )}
                        <span className="text-[0.6875rem] text-muted-foreground">
                          {t("detectHint")}
                        </span>
                      </div>

                      <SampleProgressGrid
                        samples={samples}
                        challenges={sampleChallenges}
                      />
                    </>
                  ) : (
                    <div
                      className="space-y-3"
                      data-testid="agent-batch-section"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {running ? (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={handleCancelAll}
                          >
                            <Square className="size-3.5" />
                            {t("cancelRun")}
                          </Button>
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              className="h-8 text-xs"
                              disabled={agentModelsLoading}
                              onClick={() =>
                                void handleRunAgentBatch("two_stage")
                              }
                            >
                              <Sparkles className="size-3.5" />
                              {t("startTwoStage")}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 text-xs"
                              disabled={agentModelsLoading}
                              onClick={() =>
                                void handleRunAgentBatch("probe_only")
                              }
                            >
                              <Zap className="size-3.5" />
                              {t("startProbeOnly")}
                            </Button>
                          </>
                        )}
                      </div>

                      <p className="text-[0.6875rem] text-muted-foreground">
                        {t("agentBatchHint")}
                      </p>

                      {agentGuardNotice ? (
                        <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-700 dark:text-sky-300">
                          {agentGuardNotice}
                        </div>
                      ) : null}

                      {agentBatchRows.length > 0 ? (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[0.6875rem] text-muted-foreground">
                              {t("fetchedModelsCount", {
                                count: agentBatchRows.length,
                              })}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              <div className="relative w-44">
                                <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
                                <Input
                                  value={agentBatchSearch}
                                  onChange={(e) =>
                                    setAgentBatchSearch(e.target.value)
                                  }
                                  placeholder={t("searchModelsPlaceholder")}
                                  className="h-7 ps-7 text-xs"
                                />
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                disabled={running}
                                onClick={() =>
                                  setAgentBatchRows((prev) =>
                                    prev.map((r) => ({ ...r, selected: true }))
                                  )
                                }
                              >
                                {t("selectAll")}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                disabled={running}
                                onClick={() =>
                                  setAgentBatchRows((prev) =>
                                    prev.map((r) => ({ ...r, selected: false }))
                                  )
                                }
                              >
                                {t("selectNone")}
                              </Button>
                            </div>
                          </div>

                          <BatchResultsTable
                            rows={agentBatchRows}
                            disabled={running}
                            searchQuery={agentBatchSearch}
                            onToggleSelect={(id, selected) =>
                              setAgentBatchRows((prev) =>
                                prev.map((r) =>
                                  r.id === id ? { ...r, selected } : r
                                )
                              )
                            }
                          />

                          {!running ? (
                            <div className="flex flex-wrap items-center gap-2">
                              {agentReachableSelectedCount > 0 &&
                              agentBatchRows.some(
                                (r) => r.probeState === "ok"
                              ) ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  className="h-7 text-xs"
                                  onClick={() =>
                                    void handleRunAgentBatch(
                                      "fingerprint_selected"
                                    )
                                  }
                                >
                                  <Fingerprint className="size-3.5" />
                                  {t("startFingerprintSelected", {
                                    count: agentReachableSelectedCount,
                                  })}
                                </Button>
                              ) : null}
                              {agentHasFailed ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs"
                                  onClick={() =>
                                    void handleRunAgentBatch("retry_failed")
                                  }
                                >
                                  <RotateCcw className="size-3.5" />
                                  {t("retryFailed")}
                                </Button>
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : tab === "manual" ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {t("manualHint")}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => void loadManualChallenges()}
                >
                  <RefreshCw className="size-3.5" />
                  {t("regeneratePrompts")}
                </Button>
              </div>
              <div className="space-y-2.5">
                {challenges.map((ch, idx) => (
                  <div
                    key={ch.id}
                    className="space-y-1.5 rounded-md border border-border bg-card p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium">
                        {t("promptTitle", {
                          index: idx + 1,
                          count: ch.expectedCount,
                        })}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[0.6875rem]"
                        onClick={() => void handleCopyPrompt(idx, ch.prompt)}
                      >
                        {copiedIndex === idx ? (
                          <Check className="size-3" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        {copiedIndex === idx ? t("copied") : t("copyPrompt")}
                      </Button>
                    </div>
                    <div className="max-h-20 overflow-y-auto rounded bg-muted/50 px-2 py-1.5 text-[0.6875rem] leading-relaxed text-muted-foreground">
                      {ch.prompt}
                    </div>
                    <Textarea
                      value={manualReplies[idx] ?? ""}
                      onChange={(e) => {
                        const val = e.target.value
                        setManualReplies((prev) => {
                          const next = [...prev]
                          next[idx] = val
                          return next
                        })
                      }}
                      placeholder={t("replyPlaceholder")}
                      className="min-h-16 font-mono text-xs"
                    />
                  </div>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                className="h-8 text-xs"
                disabled={scoring || challenges.length === 0}
                onClick={() => void handleManualAnalyze()}
              >
                {scoring ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Fingerprint className="size-3.5" />
                )}
                {t("scoreReplies")}
              </Button>
            </div>
          ) : (
            <FingerprintHistoryPanel
              entries={historyEntries}
              onDelete={(id) => void handleDeleteHistory(id)}
              onClearAll={() => void handleClearHistory()}
            />
          )}

          {runError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {runError}
            </div>
          ) : null}

          {analysis &&
          analysisTab === tab &&
          ((tab === "api" && apiSubMode === "single") ||
            (tab === "agent" && agentSubMode === "single") ||
            tab === "manual") ? (
            <ResultPanel analysis={analysis} />
          ) : null}

          <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t("disclaimer")}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
