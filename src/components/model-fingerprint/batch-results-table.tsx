"use client"

import { useMemo, useState } from "react"
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  XCircle,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { cn } from "@/lib/utils"
import type { BatchModelRow } from "./batch-helpers"
import { ResultPanel, SampleProgressGrid } from "./result-panel"

type RowFilter = "all" | "reachable" | "scored" | "failed"

export function BatchResultsTable({
  rows,
  readOnly = false,
  disabled = false,
  searchQuery = "",
  onToggleSelect,
}: {
  rows: readonly BatchModelRow[]
  readOnly?: boolean
  disabled?: boolean
  searchQuery?: string
  onToggleSelect?: (id: string, selected: boolean) => void
}) {
  const t = useTranslations("ModelFingerprint")
  const [filter, setFilter] = useState<RowFilter>("all")
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  const stats = useMemo(() => {
    let reachable = 0
    let probeFailed = 0
    let scored = 0
    let failed = 0
    for (const r of rows) {
      if (r.probeState === "ok") reachable += 1
      else if (r.probeState === "failed") probeFailed += 1
      if (r.fingerprintState === "scored" || r.fingerprintState === "partial") {
        scored += 1
      }
      if (
        r.probeState === "failed" ||
        r.fingerprintState === "failed" ||
        r.fingerprintState === "unscorable" ||
        r.fingerprintState === "not_model"
      ) {
        failed += 1
      }
    }
    return { reachable, probeFailed, scored, failed }
  }, [rows])

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return rows.filter((row) => {
      if (q) {
        const hay = [
          row.id,
          row.label ?? "",
          row.group ?? "",
          row.responseModel ?? "",
          row.analysis?.predictionName ?? "",
        ]
          .join(" ")
          .toLowerCase()
        if (!hay.includes(q)) return false
      }
      if (filter === "reachable") return row.probeState === "ok"
      if (filter === "scored") {
        return (
          row.fingerprintState === "scored" ||
          row.fingerprintState === "partial"
        )
      }
      if (filter === "failed") {
        return (
          row.probeState === "failed" ||
          row.fingerprintState === "failed" ||
          row.fingerprintState === "unscorable" ||
          row.fingerprintState === "not_model"
        )
      }
      return true
    })
  }, [rows, filter, searchQuery])

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="space-y-2" data-testid="fingerprint-batch-table">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem]">
        <div className="flex flex-wrap items-center gap-1.5 tabular-nums text-muted-foreground">
          <span>{t("summaryTotal", { count: rows.length })}</span>
          {stats.reachable > 0 ? (
            <Badge variant="secondary" className="px-1.5 py-0 text-[0.625rem]">
              {t("summaryReachable", { count: stats.reachable })}
            </Badge>
          ) : null}
          {stats.probeFailed > 0 ? (
            <Badge variant="outline" className="px-1.5 py-0 text-[0.625rem]">
              {t("summaryProbeFailed", { count: stats.probeFailed })}
            </Badge>
          ) : null}
          {stats.scored > 0 ? (
            <Badge className="px-1.5 py-0 text-[0.625rem]">
              {t("summaryFingerprinted", { count: stats.scored })}
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ["all", t("filterAll")],
              ["reachable", t("filterReachable")],
              ["scored", t("filterScored")],
              ["failed", t("filterFailed")],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              type="button"
              variant={filter === key ? "secondary" : "ghost"}
              size="xs"
              className="h-6 px-2 text-[0.6875rem]"
              onClick={() => setFilter(key)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      <div className="max-h-80 overflow-y-auto rounded-lg border border-border bg-card">
        {visibleRows.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            {t("noFilteredRows")}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {visibleRows.map((row) => {
              const hasDetails =
                Boolean(row.analysis) ||
                Object.keys(row.samples).length > 0 ||
                Boolean(row.probeError) ||
                Boolean(row.error)
              const isExpanded = expanded.has(row.id)
              const sampleCount = Object.values(row.samples).filter(
                (s) => s.state === "complete" || s.state === "truncated"
              ).length

              return (
                <div
                  key={row.id}
                  className="text-xs"
                  data-testid={`batch-model-row-${row.id}`}
                >
                  <div className="flex items-center gap-2 px-2.5 py-2">
                    {!readOnly ? (
                      <Checkbox
                        checked={row.selected}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          onToggleSelect?.(row.id, checked === true)
                        }
                        aria-label={row.id}
                      />
                    ) : null}

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-medium">
                          {row.id}
                        </span>
                        {row.group ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                            {row.group}
                          </span>
                        ) : null}
                        {row.label && row.label !== row.id ? (
                          <span className="truncate text-[0.6875rem] text-muted-foreground">
                            {row.label}
                          </span>
                        ) : null}
                      </div>
                      {row.responseModel && row.responseModel !== row.id ? (
                        <div className="truncate font-mono text-[0.625rem] text-muted-foreground">
                          {t("responseModelHint", {
                            model: row.responseModel,
                          })}
                        </div>
                      ) : null}
                      {row.probeError && !isExpanded ? (
                        <div className="truncate text-[0.6875rem] text-destructive">
                          {row.probeError}
                        </div>
                      ) : row.error && !isExpanded ? (
                        <div className="truncate text-[0.6875rem] text-destructive">
                          {row.error}
                        </div>
                      ) : null}
                    </div>

                    {/* Stage 1 probe badge */}
                    <div className="flex shrink-0 items-center gap-1.5">
                      {row.probeState === "probing" ? (
                        <Badge
                          variant="outline"
                          className="gap-1 px-1.5 py-0 text-[0.625rem]"
                        >
                          <Loader2 className="size-3 animate-spin" />
                          {t("probeStates.probing")}
                        </Badge>
                      ) : row.probeState === "ok" ? (
                        <Badge
                          variant="secondary"
                          className="gap-1 px-1.5 py-0 text-[0.625rem] tabular-nums text-emerald-600 dark:text-emerald-400"
                        >
                          <CheckCircle2 className="size-3" />
                          {row.probeLatencyMs !== null
                            ? `${row.probeLatencyMs} ms`
                            : t("probeStates.ok")}
                        </Badge>
                      ) : row.probeState === "failed" ? (
                        <Badge
                          variant="destructive"
                          className="gap-1 px-1.5 py-0 text-[0.625rem] tabular-nums"
                        >
                          <XCircle className="size-3" />
                          {row.probeHttpStatus
                            ? `HTTP ${row.probeHttpStatus}`
                            : t("probeStates.failed")}
                        </Badge>
                      ) : null}

                      {/* Stage 2 fingerprint badge */}
                      {row.fingerprintState === "running" ? (
                        <Badge
                          variant="outline"
                          className="gap-1 px-1.5 py-0 text-[0.625rem] tabular-nums"
                        >
                          <Loader2 className="size-3 animate-spin" />
                          {sampleCount}/3
                        </Badge>
                      ) : row.fingerprintState === "queued" ||
                        row.fingerprintState === "skipped" ? (
                        <Badge
                          variant="outline"
                          className="px-1.5 py-0 text-[0.625rem]"
                        >
                          {t(`fpStates.${row.fingerprintState}`)}
                        </Badge>
                      ) : row.analysis &&
                        (row.fingerprintState === "scored" ||
                          row.fingerprintState === "partial") ? (
                        <Badge
                          variant={
                            row.fingerprintState === "scored"
                              ? "default"
                              : "secondary"
                          }
                          className="max-w-44 truncate px-1.5 py-0 text-[0.625rem] tabular-nums"
                          title={row.analysis.predictionName}
                        >
                          {row.analysis.predictionName}
                          {row.analysis.probability !== null
                            ? ` · ${(row.analysis.probability * 100).toFixed(1)}%`
                            : ""}
                        </Badge>
                      ) : row.fingerprintState === "failed" ||
                        row.fingerprintState === "unscorable" ||
                        row.fingerprintState === "not_model" ? (
                        <Badge
                          variant="destructive"
                          className="px-1.5 py-0 text-[0.625rem]"
                        >
                          {t(`fpStates.${row.fingerprintState}`)}
                        </Badge>
                      ) : null}

                      {hasDetails ? (
                        <button
                          type="button"
                          onClick={() => toggleExpand(row.id)}
                          className={cn(
                            "inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                          )}
                          aria-label={
                            isExpanded
                              ? t("collapseDetails")
                              : t("expandDetails")
                          }
                          aria-expanded={isExpanded}
                        >
                          {isExpanded ? (
                            <ChevronDown className="size-3.5" />
                          ) : (
                            <ChevronRight className="size-3.5" />
                          )}
                        </button>
                      ) : (
                        <span className="inline-block size-6" />
                      )}
                    </div>
                  </div>

                  {isExpanded && hasDetails ? (
                    <div className="space-y-2 border-t border-border/60 bg-muted/20 px-3 py-2.5">
                      {row.probeError ? (
                        <div className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive">
                          {row.probeError}
                        </div>
                      ) : null}
                      {row.error ? (
                        <div className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive">
                          {row.error}
                        </div>
                      ) : null}
                      <SampleProgressGrid
                        samples={row.samples}
                        challenges={row.challenges}
                      />
                      {row.analysis ? (
                        <ResultPanel analysis={row.analysis} compact />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
