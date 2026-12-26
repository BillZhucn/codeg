"use client"

import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import type {
  FingerprintAnalysis,
  FingerprintChallenge,
  FingerprintSample,
} from "@/lib/types"
import { cn } from "@/lib/utils"

export function SampleProgressGrid({
  samples,
  challenges,
}: {
  samples: Record<number, FingerprintSample>
  challenges: Record<number, FingerprintChallenge>
}) {
  const t = useTranslations("ModelFingerprint")
  const indices = Object.keys(samples)
    .map(Number)
    .sort((a, b) => a - b)

  if (indices.length === 0) return null

  return (
    <div className="grid gap-2 sm:grid-cols-3">
      {indices.map((idx) => {
        const s = samples[idx]
        const ch = challenges[idx]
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
                    : s.state === "complete" || s.state === "truncated"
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
              {s.firstByteMs !== null ? <span>{s.firstByteMs} ms</span> : null}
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
  )
}

export function ResultPanel({
  analysis,
  compact = false,
}: {
  analysis: FingerprintAnalysis
  compact?: boolean
}) {
  const t = useTranslations("ModelFingerprint")
  const topResults = analysis.results.slice(0, 8)
  const topScore = topResults[0]?.score ?? 0
  const minScore =
    topResults.length > 0 ? topResults[topResults.length - 1].score : 0
  const span = Math.max(0.0001, topScore - minScore)

  return (
    <div
      className={cn(
        "space-y-3 rounded-lg border border-border bg-card p-3",
        compact && "bg-muted/15"
      )}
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
