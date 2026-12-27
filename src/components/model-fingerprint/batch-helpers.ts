import type {
  AgentFingerprintModelOption,
  FingerprintAnalysis,
  FingerprintApi,
  FingerprintChallenge,
  FingerprintHistoryEntry,
  FingerprintHistoryItem,
  FingerprintHistoryMode,
  FingerprintHistorySourceKind,
  FingerprintHistorySummary,
  FingerprintSample,
  ListedProviderModel,
  ProviderModelEntry,
  ProviderModelsProtocol,
} from "@/lib/types"
import { randomUUID } from "@/lib/utils"

export type BatchProbeState = "idle" | "probing" | "ok" | "failed" | "skipped"

export type BatchFingerprintState =
  | "idle"
  | "queued"
  | "running"
  | "scored"
  | "partial"
  | "unscorable"
  | "not_model"
  | "failed"
  | "skipped"

export interface BatchModelRow {
  id: string
  label: string | null
  group: string | null
  selected: boolean
  probeState: BatchProbeState
  probeLatencyMs: number | null
  probeHttpStatus: number | null
  probeError: string | null
  responseModel: string | null
  fingerprintState: BatchFingerprintState
  samples: Record<number, FingerprintSample>
  challenges: Record<number, FingerprintChallenge>
  analysis: FingerprintAnalysis | null
  error: string | null
  firstByteMs: number | null
}

export interface CandidateModel {
  id: string
  label: string | null
  group: string | null
}

const NON_CHAT_MODEL_RE =
  /(^|[-_/.:])(embed(ding)?s?|rerank(er)?|tts|whisper|dall-?e|moderation|imagen|veo|sora|transcribe|transcription|speech|flux|sdxl|stable-diffusion|midjourney|kling|ocr|vits|cosyvoice|fish-speech|bge)($|[-_/.:\d])/i

export function apiToModelsProtocol(
  api: FingerprintApi
): ProviderModelsProtocol {
  switch (api) {
    case "messages":
      return "anthropic"
    case "gemini":
      return "gemini"
    case "responses":
    case "chat_completions":
      return "openai"
  }
}

/**
 * Normalizes an endpoint URL (e.g. `https://api.openai.com/v1/responses` or
 * `https://.../v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`)
 * back to the base URL expected by `list_provider_models`.
 */
export function stripEndpointSuffixForModelsList(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed) return ""
  try {
    const parsed = new URL(trimmed)
    parsed.search = ""
    parsed.hash = ""
    let path = parsed.pathname.replace(/\/+$/, "")
    for (const suffix of [
      "/chat/completions",
      "/responses",
      "/messages",
    ] as const) {
      if (path.endsWith(suffix)) {
        path = path.slice(0, -suffix.length)
        break
      }
    }
    const geminiMatch = path.match(
      /^(.*)\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/
    )
    if (geminiMatch) {
      path = geminiMatch[1]
    }
    parsed.pathname = path || "/"
    return parsed.toString().replace(/\/+$/, "")
  } catch {
    return trimmed
  }
}

/**
 * Normalizes a full Gemini model endpoint (e.g.
 * `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`)
 * back to its collection base URL for per-model batch probe/fingerprint
 * requests, while leaving other API formats and plain base URLs untouched.
 */
export function normalizeBatchBaseUrl(
  api: FingerprintApi,
  rawBaseUrl: string
): string {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed || api !== "gemini") return trimmed
  try {
    const parsed = new URL(trimmed)
    const path = parsed.pathname.replace(/\/+$/, "")
    const geminiMatch = path.match(
      /^(.*)\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/
    )
    if (!geminiMatch) return trimmed
    const prefix = geminiMatch[1]
    parsed.pathname = prefix ? prefix : "/models"
    if (parsed.search === "?alt=sse") {
      parsed.search = ""
    }
    parsed.hash = ""
    return parsed.toString().replace(/\/+$/, "")
  } catch {
    return trimmed
  }
}

/** Strips credentials, query params, and fragments before display or storage. */
export function sanitizeUrlDisplay(
  raw: string | null | undefined
): string | null {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null
    }
    parsed.username = ""
    parsed.password = ""
    parsed.search = ""
    parsed.hash = ""
    return parsed.toString().replace(/\/+$/, "")
  } catch {
    return null
  }
}

export function hostLabelOf(raw: string | null | undefined): string {
  const safe = sanitizeUrlDisplay(raw)
  if (!safe) return ""
  try {
    return new URL(safe).host
  } catch {
    return safe
  }
}

export function isLikelyNonChatModel(modelId: string): boolean {
  return NON_CHAT_MODEL_RE.test(modelId.trim())
}

export function mergeCandidateModels(
  listed: readonly ListedProviderModel[],
  saved: readonly ProviderModelEntry[]
): CandidateModel[] {
  const seen = new Set<string>()
  const out: CandidateModel[] = []
  for (const m of listed) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: m.displayName && m.displayName !== id ? m.displayName : null,
      group: null,
    })
  }
  for (const m of saved) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: m.name && m.name !== id ? m.name : null,
      group: null,
    })
  }
  return out
}

export function agentOptionsToCandidates(
  models: readonly AgentFingerprintModelOption[]
): CandidateModel[] {
  const seen = new Set<string>()
  const out: CandidateModel[] = []
  for (const m of models) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: m.name && m.name !== id ? m.name : null,
      group: m.group ?? null,
    })
  }
  return out
}

export function makeBatchRow(
  candidate: CandidateModel,
  selected = true
): BatchModelRow {
  return {
    id: candidate.id,
    label: candidate.label,
    group: candidate.group,
    selected,
    probeState: "idle",
    probeLatencyMs: null,
    probeHttpStatus: null,
    probeError: null,
    responseModel: null,
    fingerprintState: "idle",
    samples: {},
    challenges: {},
    analysis: null,
    error: null,
    firstByteMs: null,
  }
}

export function selectedRetryStage(
  row: BatchModelRow
): "probe" | "fingerprint" | null {
  if (!row.selected) return null
  if (row.probeState === "failed") return "probe"
  if (
    row.fingerprintState === "failed" ||
    row.fingerprintState === "unscorable" ||
    row.fingerprintState === "not_model"
  ) {
    return "fingerprint"
  }
  return null
}

// Freeze both stages before the first request. A recovered probe never
// authorizes a new three-sample fingerprint test during the same retry.
export function batchStageTargets(
  rows: readonly BatchModelRow[],
  retry: boolean
) {
  const probeIds: string[] = []
  const fingerprintRetries: string[] = []
  for (const row of rows) {
    if (!row.selected) continue
    const stage = retry ? selectedRetryStage(row) : "probe"
    if (stage === "probe") probeIds.push(row.id)
    if (stage === "fingerprint") fingerprintRetries.push(row.id)
  }
  return { probeIds, fingerprintRetries }
}

export function parseManualModelIds(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\r\n,;\s]+/)) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function firstSampleByteMs(
  samples: readonly FingerprintSample[]
): number | null {
  const values = samples
    .map((s) => s.firstByteMs)
    .filter((v): v is number => v !== null && Number.isFinite(v))
  if (values.length === 0) return null
  return Math.min(...values)
}

export function firstSampleResponseModel(
  samples: readonly FingerprintSample[]
): string | null {
  for (const s of samples) {
    if (s.responseModel && s.responseModel.trim()) {
      return s.responseModel.trim()
    }
  }
  return null
}

/** Runs `worker` over `items` with bounded concurrency, stopping launches as soon as `signal.cancelled` flips true. */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: { cancelled: boolean },
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let nextIndex = 0
  const runners = Array.from({ length: limit }, async () => {
    while (!signal.cancelled) {
      const idx = nextIndex++
      if (idx >= items.length) break
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

export function batchRowToHistoryItem(
  row: BatchModelRow
): FingerprintHistoryItem {
  const fpStatus =
    row.fingerprintState === "idle" || row.fingerprintState === "queued"
      ? "skipped"
      : row.fingerprintState === "running"
        ? "failed"
        : row.fingerprintState
  return {
    model: row.id,
    modelLabel: row.label,
    probeStatus:
      row.probeState === "idle" || row.probeState === "probing"
        ? null
        : row.probeState,
    probeLatencyMs: row.probeLatencyMs,
    probeHttpStatus: row.probeHttpStatus,
    probeError: row.probeError,
    responseModel: row.responseModel,
    fingerprintStatus: fpStatus,
    prediction: row.analysis?.prediction || null,
    predictionName: row.analysis?.predictionName || null,
    familyPredictionName: row.analysis?.familyPredictionName || null,
    probability: row.analysis?.probability ?? null,
    firstByteMs: row.firstByteMs,
    error: row.error,
    analysis: row.analysis,
  }
}

export function historyItemToBatchRow(
  item: FingerprintHistoryItem
): BatchModelRow {
  const probeState: BatchProbeState =
    item.probeStatus === "ok" ||
    item.probeStatus === "failed" ||
    item.probeStatus === "skipped"
      ? item.probeStatus
      : "idle"
  const fpState: BatchFingerprintState =
    item.fingerprintStatus === "scored" ||
    item.fingerprintStatus === "partial" ||
    item.fingerprintStatus === "unscorable" ||
    item.fingerprintStatus === "not_model" ||
    item.fingerprintStatus === "failed" ||
    item.fingerprintStatus === "skipped"
      ? item.fingerprintStatus
      : "idle"
  return {
    id: item.model,
    label: item.modelLabel ?? null,
    group: null,
    selected: false,
    probeState,
    probeLatencyMs: item.probeLatencyMs ?? null,
    probeHttpStatus: item.probeHttpStatus ?? null,
    probeError: item.probeError ?? null,
    responseModel: item.responseModel ?? null,
    fingerprintState: fpState,
    samples: {},
    challenges: {},
    analysis: item.analysis ?? null,
    error: item.error ?? null,
    firstByteMs: item.firstByteMs ?? null,
  }
}

export function computeHistorySummary(
  items: readonly FingerprintHistoryItem[]
): FingerprintHistorySummary {
  let probedOk = 0
  let probedFailed = 0
  let fingerprintedOk = 0
  let fingerprintedFailed = 0
  for (const item of items) {
    if (item.probeStatus === "ok") probedOk += 1
    else if (item.probeStatus === "failed") probedFailed += 1
    if (
      item.fingerprintStatus === "scored" ||
      item.fingerprintStatus === "partial"
    ) {
      fingerprintedOk += 1
    } else if (
      item.fingerprintStatus === "failed" ||
      item.fingerprintStatus === "unscorable" ||
      item.fingerprintStatus === "not_model"
    ) {
      fingerprintedFailed += 1
    }
  }
  return {
    totalModels: items.length,
    probedOk,
    probedFailed,
    fingerprintedOk,
    fingerprintedFailed,
  }
}

export function buildHistoryEntry(params: {
  sourceKind: FingerprintHistorySourceKind
  mode: FingerprintHistoryMode
  targetLabel: string
  providerId?: number | null
  agentType?: string | null
  api?: FingerprintApi | null
  baseUrl?: string | null
  items: FingerprintHistoryItem[]
}): FingerprintHistoryEntry {
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    sourceKind: params.sourceKind,
    mode: params.mode,
    targetLabel: params.targetLabel,
    providerId: params.providerId ?? null,
    agentType: params.agentType ?? null,
    api: params.api ?? null,
    baseUrlDisplay: sanitizeUrlDisplay(params.baseUrl),
    // The legacy wire field requires a boolean. The client has no proof an
    // external agent removed its own session records.
    ephemeralSessionsCleaned: false,
    summary: computeHistorySummary(params.items),
    items: params.items,
  }
}
