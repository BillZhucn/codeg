"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Check,
  Copy,
  ExternalLink,
  Fingerprint,
  Loader2,
  Play,
  RefreshCw,
  Square,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { SegmentedFilter } from "@/components/token-usage/token-usage-filters"
import { Badge } from "@/components/ui/badge"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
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
import {
  listModelProviders,
  modelFingerprintAnalyze,
  modelFingerprintBankStatus,
  modelFingerprintCancel,
  modelFingerprintDetect,
  modelFingerprintGenerateChallenges,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { subscribe } from "@/lib/platform"
import type {
  FingerprintAnalysis,
  FingerprintApi,
  FingerprintBankStatus,
  FingerprintChallenge,
  FingerprintProgressEvent,
  FingerprintSample,
  ModelProviderInfo,
  ProviderProtocol,
} from "@/lib/types"
import { cn, randomUUID } from "@/lib/utils"

export const MODEL_FINGERPRINT_PROGRESS_EVENT = "model-fingerprint://progress"
const CUSTOM_PROVIDER_VALUE = "__custom__"
const LM_IKALE_URL = "https://lm.ikale.io"

const API_OPTIONS: FingerprintApi[] = [
  "responses",
  "chat_completions",
  "messages",
  "gemini",
]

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
  const [tab, setTab] = useState<"api" | "manual">("api")
  const [bankStatus, setBankStatus] = useState<FingerprintBankStatus | null>(
    null
  )
  const [bankLoading, setBankLoading] = useState(false)
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])

  // API quick-test state
  const [providerValue, setProviderValue] = useState<string>(
    CUSTOM_PROVIDER_VALUE
  )
  const [api, setApi] = useState<FingerprintApi>("responses")
  const [baseUrl, setBaseUrl] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState("")
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [samples, setSamples] = useState<Record<number, FingerprintSample>>({})
  const [sampleChallenges, setSampleChallenges] = useState<
    Record<number, FingerprintChallenge>
  >({})
  const activeRunIdRef = useRef<string | null>(null)

  // Manual paste state
  const [challenges, setChallenges] = useState<FingerprintChallenge[]>([])
  const [manualReplies, setManualReplies] = useState<string[]>(["", "", ""])
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)
  const [scoring, setScoring] = useState(false)

  // Shared analysis result
  const [analysis, setAnalysis] = useState<FingerprintAnalysis | null>(null)

  const selectedProvider = useMemo(() => {
    if (providerValue === CUSTOM_PROVIDER_VALUE) return null
    const id = Number(providerValue)
    return providers.find((p) => p.id === id) ?? null
  }, [providerValue, providers])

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
        if (!active || event.runId !== activeRunIdRef.current) return
        setSamples((prev) => ({ ...prev, [event.index]: event.sample }))
        setSampleChallenges((prev) => ({
          ...prev,
          [event.index]: event.challenge,
        }))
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

  const handleProviderChange = (value: string) => {
    if (value === CUSTOM_PROVIDER_VALUE) {
      setProviderValue(CUSTOM_PROVIDER_VALUE)
      setApiKey("")
      return
    }
    const provider = providers.find((p) => String(p.id) === value)
    if (provider) {
      applyProviderSelection(provider, false)
    }
  }

  const handleStartDetect = async () => {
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
      if (result.error) setRunError(result.error)
      if (!bankStatus?.ready) {
        void loadBank(false)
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

  const handleCancelDetect = () => {
    const runId = activeRunIdRef.current
    if (!runId) return
    void modelFingerprintCancel(runId).catch(() => {})
  }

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
      if (!bankStatus?.ready) {
        void loadBank(false)
      }
    } catch (err) {
      setRunError(toErrorMessage(err))
    } finally {
      setScoring(false)
    }
  }

  const sampleIndices = Object.keys(samples)
    .map(Number)
    .sort((a, b) => a - b)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] max-w-3xl flex-col gap-3 overflow-hidden p-0">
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
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedFilter
              ariaLabel={t("modeLabel")}
              value={tab}
              onChange={(next) => {
                setTab(next as "api" | "manual")
                setRunError(null)
              }}
              options={[
                { value: "api", label: t("tabApi") },
                { value: "manual", label: t("tabManual") },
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
                    onValueChange={(next) => {
                      const nextApi = next as FingerprintApi
                      setApi(nextApi)
                      if (selectedProvider) {
                        const matched = selectedProvider.endpoints.find(
                          (e) => protocolToApi(e.protocol) === nextApi
                        )
                        if (matched) setBaseUrl(matched.baseUrl)
                      }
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
                        onClick={() => {
                          setApi(epApi)
                          setBaseUrl(ep.baseUrl)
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
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">{t("apiKeyLabel")}</Label>
                  <Input
                    type="password"
                    value={apiKey}
                    disabled={Boolean(selectedProvider)}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      selectedProvider
                        ? t("usingSavedKey")
                        : t("apiKeyPlaceholder")
                    }
                    className="h-8 text-xs"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">{t("modelLabel")}</Label>
                <Input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="claude-sonnet-4-5"
                  className="h-8 font-mono text-xs"
                />
                {selectedProvider && selectedProvider.models.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {selectedProvider.models.slice(0, 10).map((m) => (
                      <button
                        key={m.id}
                        type="button"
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
                    onClick={handleCancelDetect}
                  >
                    <Square className="size-3.5" />
                    {t("cancelRun")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() => void handleStartDetect()}
                  >
                    <Play className="size-3.5" />
                    {t("startDetect")}
                  </Button>
                )}
                <span className="text-[0.6875rem] text-muted-foreground">
                  {t("detectHint")}
                </span>
              </div>

              {sampleIndices.length > 0 ? (
                <div className="grid gap-2 sm:grid-cols-3">
                  {sampleIndices.map((idx) => {
                    const s = samples[idx]
                    const ch = sampleChallenges[idx]
                    return (
                      <div
                        key={idx}
                        className="rounded-md border border-border bg-card p-2 text-[0.6875rem]"
                        data-testid={`fingerprint-sample-${idx}`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-medium">
                            {t("sampleTitle", { index: idx + 1 })}
                          </span>
                          <Badge
                            variant={
                              s.state === "failed"
                                ? "destructive"
                                : s.state === "complete" ||
                                    s.state === "truncated"
                                  ? "secondary"
                                  : "outline"
                            }
                            className="px-1.5 py-0 text-[0.625rem]"
                          >
                            {t(`sampleStates.${s.state}`)}
                          </Badge>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-muted-foreground tabular-nums">
                          <span>
                            {s.count}/{ch?.expectedCount ?? s.expectedCount}
                          </span>
                          {s.firstByteMs !== null ? (
                            <span>{s.firstByteMs} ms</span>
                          ) : null}
                        </div>
                        {s.responseModel ? (
                          <div className="mt-0.5 truncate font-mono text-[0.625rem] text-muted-foreground">
                            {s.responseModel}
                          </div>
                        ) : null}
                        {s.error ? (
                          <div className="mt-1 line-clamp-3 text-destructive">
                            {s.error}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ) : (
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
          )}

          {runError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {runError}
            </div>
          ) : null}

          {analysis ? <ResultPanel analysis={analysis} /> : null}

          <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t("disclaimer")}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ResultPanel({ analysis }: { analysis: FingerprintAnalysis }) {
  const t = useTranslations("ModelFingerprint")
  const topResults = analysis.results.slice(0, 8)
  const topScore = topResults[0]?.score ?? 0
  const minScore =
    topResults.length > 0 ? topResults[topResults.length - 1].score : 0
  const span = Math.max(0.0001, topScore - minScore)

  return (
    <div
      className="space-y-3 rounded-lg border border-border bg-card p-3"
      data-testid="fingerprint-result-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-[0.6875rem] text-muted-foreground">
            {t("predictionLabel")}
          </div>
          <div className="text-base font-semibold">
            {analysis.predictionName || t("unscorable")}
          </div>
          {analysis.familyPredictionName ? (
            <div className="text-xs text-muted-foreground">
              {t("familyLabel", { family: analysis.familyPredictionName })}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className="text-[0.6875rem]">
            {t(`decisions.${analysis.decision}`)}
          </Badge>
          {analysis.probability !== null ? (
            <Badge className="text-[0.6875rem] tabular-nums">
              {(analysis.probability * 100).toFixed(1)}%
            </Badge>
          ) : null}
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        {analysis.evidence.reason}
      </p>

      {topResults.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">
            {t("topCandidates")}
          </div>
          {topResults.map((row, idx) => {
            const pctWidth =
              row.probability !== null
                ? Math.max(2, Math.min(100, row.probability * 100))
                : Math.max(
                    4,
                    Math.min(100, ((row.score - minScore) / span) * 100)
                  )
            return (
              <div key={row.model} className="space-y-0.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    <span className="me-1.5 font-mono text-[0.6875rem] text-muted-foreground">
                      {idx + 1}.
                    </span>
                    <span className={cn(idx === 0 && "font-semibold")}>
                      {row.displayName}
                    </span>
                    <span className="ms-1.5 text-[0.6875rem] text-muted-foreground">
                      {row.familyName}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[0.6875rem] tabular-nums text-muted-foreground">
                    {row.probability !== null
                      ? `${(row.probability * 100).toFixed(1)}%`
                      : row.score.toFixed(3)}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full",
                      idx === 0 ? "bg-sky-500" : "bg-muted-foreground/45"
                    )}
                    style={{ width: `${pctWidth}%` }}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : null}

      <div className="grid gap-1.5 text-[0.6875rem] text-muted-foreground sm:grid-cols-3">
        {analysis.diagnostics.map((d) => (
          <div
            key={d.index}
            className="flex items-center justify-between rounded border border-border px-2 py-1 tabular-nums"
          >
            <span>{t("sampleTitle", { index: d.index + 1 })}</span>
            <span>
              {d.parsedNumbers}/{d.minimumNumbers} {d.accepted ? "✓" : "×"}
            </span>
          </div>
        ))}
      </div>

      {analysis.sequence ? (
        <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] text-muted-foreground tabular-nums">
          <span>
            {t("autocorrelation", {
              value: analysis.sequence.autocorrelation.toFixed(3),
            })}
          </span>
          <span>
            {t("smallStepShare", {
              value: `${(analysis.sequence.smallStepShare * 100).toFixed(1)}%`,
            })}
          </span>
          <span>
            {t("modelLike", {
              value: analysis.sequence.modelLike ? t("yes") : t("no"),
            })}
          </span>
        </div>
      ) : null}
    </div>
  )
}
