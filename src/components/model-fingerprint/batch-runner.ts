import type { Dispatch, SetStateAction } from "react"

import { toErrorMessage } from "@/lib/app-error"
import type {
  FingerprintDetectResult,
  FingerprintProbeResult,
} from "@/lib/types"
import { randomUUID } from "@/lib/utils"
import {
  firstSampleByteMs,
  firstSampleResponseModel,
  runPool,
  type BatchModelRow,
} from "./batch-helpers"

export interface BatchPhase {
  stage: "probing" | "fingerprinting"
  done: number
  total: number
}

export interface BatchRun {
  scope: "api" | "agent"
  signal: { cancelled: boolean }
  activeIds: Set<string>
  progressTargets: Map<string, { scope: "api" | "agent"; modelId: string }>
  setRows: Dispatch<SetStateAction<BatchModelRow[]>>
  setPhase: (phase: BatchPhase) => void
}

export async function runProbeStage(
  run: BatchRun,
  rows: BatchModelRow[],
  ids: string[],
  concurrency: number,
  probe: (id: string, runId: string) => Promise<FingerprintProbeResult>
): Promise<BatchModelRow[]> {
  if (!ids.length) return rows
  const targets = new Set(ids)
  let working: BatchModelRow[] = rows.map((row) =>
    targets.has(row.id)
      ? {
          ...row,
          probeState: "idle",
          probeLatencyMs: null,
          probeHttpStatus: null,
          probeError: null,
          fingerprintState: "idle",
          samples: {},
          challenges: {},
          analysis: null,
          error: null,
          firstByteMs: null,
        }
      : row
  )
  const update = (id: string, patch: Partial<BatchModelRow>) => {
    working = working.map((row) => (row.id === id ? { ...row, ...patch } : row))
    run.setRows(working)
  }

  let done = 0
  run.setPhase({ stage: "probing", done, total: ids.length })
  await runPool(ids, concurrency, run.signal, async (id) => {
    const runId = randomUUID()
    run.activeIds.add(runId)
    update(id, { probeState: "probing" })
    try {
      const result = await probe(id, runId)
      update(id, {
        probeState: result.reachable ? "ok" : "failed",
        probeLatencyMs: result.latencyMs,
        probeHttpStatus: run.scope === "api" ? result.httpStatus : null,
        probeError: result.error,
        ...(result.responseModel != null && {
          responseModel: result.responseModel,
        }),
      })
    } catch (err) {
      update(id, { probeState: "failed", probeError: toErrorMessage(err) })
    } finally {
      run.activeIds.delete(runId)
      done += 1
      run.setPhase({ stage: "probing", done, total: ids.length })
    }
  })
  return working
}

export async function runFingerprintStage(
  run: BatchRun,
  rows: BatchModelRow[],
  ids: string[],
  detect: (id: string, runId: string) => Promise<FingerprintDetectResult>
): Promise<BatchModelRow[]> {
  const targets = new Set(ids)
  let working: BatchModelRow[] = rows.map((row) =>
    targets.has(row.id)
      ? {
          ...row,
          fingerprintState: "queued",
          samples: {},
          challenges: {},
          analysis: null,
          error: null,
          firstByteMs: null,
        }
      : row
  )
  run.setRows(working)
  // History uses the completed snapshot. Patch the live rows separately so
  // streamed samples arriving between state updates are not lost on errors.
  const update = (id: string, patch: Partial<BatchModelRow>) => {
    const apply = (row: BatchModelRow) =>
      row.id === id ? { ...row, ...patch } : row
    working = working.map(apply)
    run.setRows((prev) => prev.map(apply))
  }

  let done = 0
  run.setPhase({ stage: "fingerprinting", done, total: ids.length })
  // Models run one at a time. Only the samples within one model run in parallel.
  for (const id of ids) {
    if (run.signal.cancelled) break
    const runId = randomUUID()
    run.activeIds.add(runId)
    run.progressTargets.set(runId, { scope: run.scope, modelId: id })
    update(id, { fingerprintState: "running" })
    try {
      const result = await detect(id, runId)
      const responseModel = firstSampleResponseModel(result.samples)
      update(id, {
        fingerprintState: result.analysis?.decision ?? "failed",
        samples: { ...result.samples },
        challenges: { ...result.challenges },
        analysis: result.analysis,
        error: result.error,
        firstByteMs: firstSampleByteMs(result.samples),
        ...(responseModel != null && { responseModel }),
      })
    } catch (err) {
      update(id, { fingerprintState: "failed", error: toErrorMessage(err) })
    } finally {
      run.activeIds.delete(runId)
      run.progressTargets.delete(runId)
      done += 1
      run.setPhase({ stage: "fingerprinting", done, total: ids.length })
    }
  }

  if (run.signal.cancelled) {
    const settle = (row: BatchModelRow): BatchModelRow =>
      targets.has(row.id) && row.fingerprintState === "queued"
        ? { ...row, fingerprintState: "skipped" }
        : row
    working = working.map(settle)
    run.setRows((prev) => prev.map(settle))
  }
  return working
}
