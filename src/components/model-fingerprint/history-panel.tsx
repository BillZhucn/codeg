"use client"

import { useMemo, useState } from "react"
import { ArrowLeft, History, ShieldCheck, Trash2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { FingerprintHistoryEntry } from "@/lib/types"
import { historyItemToBatchRow } from "./batch-helpers"
import { BatchResultsTable } from "./batch-results-table"
import { ResultPanel } from "./result-panel"

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function FingerprintHistoryPanel({
  entries,
  onDelete,
  onClearAll,
}: {
  entries: readonly FingerprintHistoryEntry[]
  onDelete: (id: string) => void
  onClearAll: () => void
}) {
  const t = useTranslations("ModelFingerprint")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? null,
    [entries, selectedId]
  )

  if (selectedEntry) {
    const rows = selectedEntry.items.map(historyItemToBatchRow)
    const singleItem =
      selectedEntry.mode === "single" ? selectedEntry.items[0] : null
    return (
      <div
        className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
        data-testid="fingerprint-history-detail"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setSelectedId(null)}
            >
              <ArrowLeft className="size-3.5" />
              {t("historyBack")}
            </Button>
            <span className="truncate text-xs font-semibold">
              {selectedEntry.targetLabel}
            </span>
            <Badge variant="outline" className="text-[0.625rem]">
              {t(`historySources.${selectedEntry.sourceKind}`)}
            </Badge>
            <Badge variant="secondary" className="text-[0.625rem]">
              {t(`historyModes.${selectedEntry.mode}`)}
            </Badge>
            {selectedEntry.ephemeralSessionsCleaned ? (
              <Badge
                variant="outline"
                className="gap-1 border-emerald-500/40 text-[0.625rem] text-emerald-600 dark:text-emerald-400"
              >
                <ShieldCheck className="size-3" />
                {t("ephemeralCleanedBadge")}
              </Badge>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
              {formatTimestamp(selectedEntry.createdAt)}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-destructive"
              aria-label={t("historyDelete")}
              onClick={() => {
                onDelete(selectedEntry.id)
                setSelectedId(null)
              }}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>

        {selectedEntry.baseUrlDisplay ? (
          <div className="truncate font-mono text-[0.6875rem] text-muted-foreground">
            {selectedEntry.baseUrlDisplay}
            {selectedEntry.api ? ` · ${t(`apis.${selectedEntry.api}`)}` : ""}
          </div>
        ) : null}

        {selectedEntry.mode === "single" && singleItem ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono font-medium">{singleItem.model}</span>
              {singleItem.responseModel &&
              singleItem.responseModel !== singleItem.model ? (
                <span className="font-mono text-[0.6875rem] text-muted-foreground">
                  {t("responseModelHint", { model: singleItem.responseModel })}
                </span>
              ) : null}
              {singleItem.firstByteMs !== null &&
              singleItem.firstByteMs !== undefined ? (
                <Badge
                  variant="secondary"
                  className="text-[0.625rem] tabular-nums"
                >
                  {singleItem.firstByteMs} ms
                </Badge>
              ) : null}
            </div>
            {singleItem.error ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {singleItem.error}
              </div>
            ) : null}
            {singleItem.analysis ? (
              <ResultPanel analysis={singleItem.analysis} />
            ) : null}
          </div>
        ) : (
          <BatchResultsTable rows={rows} readOnly />
        )}
      </div>
    )
  }

  return (
    <div
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="fingerprint-history-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
          {t("historyNotice")}
        </p>
        {entries.length > 0 ? (
          confirmClear ? (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="destructive"
                size="xs"
                className="h-7 text-xs"
                onClick={() => {
                  onClearAll()
                  setConfirmClear(false)
                }}
              >
                {t("historyConfirmClear")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-7 text-xs"
                onClick={() => setConfirmClear(false)}
              >
                {t("cancelRun")}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 text-xs"
              onClick={() => setConfirmClear(true)}
            >
              <Trash2 className="size-3" />
              {t("historyClearAll")}
            </Button>
          )
        ) : null}
      </div>

      {entries.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
          <History className="size-6 opacity-40" aria-hidden="true" />
          <p>{t("historyEmpty")}</p>
        </div>
      ) : (
        <div className="max-h-96 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
          {entries.map((entry) => {
            const firstItem = entry.items[0]
            return (
              <div
                key={entry.id}
                className="flex items-center justify-between gap-2 px-3 py-2.5 transition-colors hover:bg-muted/40"
                data-testid={`fingerprint-history-entry-${entry.id}`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedId(entry.id)}
                  className="min-w-0 flex-1 text-start"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-xs font-medium">
                      {entry.targetLabel}
                    </span>
                    <Badge
                      variant="outline"
                      className="px-1.5 py-0 text-[0.625rem]"
                    >
                      {t(`historySources.${entry.sourceKind}`)}
                    </Badge>
                    <Badge
                      variant="secondary"
                      className="px-1.5 py-0 text-[0.625rem]"
                    >
                      {t(`historyModes.${entry.mode}`)}
                    </Badge>
                    {entry.ephemeralSessionsCleaned ? (
                      <Badge
                        variant="outline"
                        className="gap-1 border-emerald-500/40 px-1.5 py-0 text-[0.625rem] text-emerald-600 dark:text-emerald-400"
                      >
                        <ShieldCheck className="size-2.5" />
                        {t("ephemeralCleanedBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[0.6875rem] text-muted-foreground tabular-nums">
                    <span>{formatTimestamp(entry.createdAt)}</span>
                    {entry.mode === "single" && firstItem ? (
                      <>
                        <span className="font-mono">{firstItem.model}</span>
                        {firstItem.predictionName ? (
                          <span className="text-foreground">
                            → {firstItem.predictionName}
                            {firstItem.probability !== null &&
                            firstItem.probability !== undefined
                              ? ` (${(firstItem.probability * 100).toFixed(1)}%)`
                              : ""}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <span>
                          {t("summaryTotal", {
                            count: entry.summary.totalModels,
                          })}
                        </span>
                        <span>
                          {t("summaryReachable", {
                            count: entry.summary.probedOk,
                          })}
                        </span>
                        <span>
                          {t("summaryFingerprinted", {
                            count: entry.summary.fingerprintedOk,
                          })}
                        </span>
                      </>
                    )}
                  </div>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label={t("historyDelete")}
                  onClick={() => onDelete(entry.id)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
