"use client"

import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { BranchSwitcherInfo } from "@/lib/types"
import { cn } from "@/lib/utils"

export interface BranchSwitcherProps {
  switcher: BranchSwitcherInfo
  disabled?: boolean
  switchingBranchId?: string | null
  onSelectBranch: (branchId: string) => void | Promise<void>
  className?: string
}

export function BranchSwitcher({
  switcher,
  disabled = false,
  switchingBranchId = null,
  onSelectBranch,
  className,
}: BranchSwitcherProps) {
  const t = useTranslations("Folder.chat.messageList")
  const total = switcher.versions.length
  if (total <= 1) return null

  const currentIndex = Math.min(Math.max(0, switcher.currentIndex), total - 1)
  const prevOption =
    currentIndex > 0 ? switcher.versions[currentIndex - 1] : null
  const nextOption =
    currentIndex + 1 < total ? switcher.versions[currentIndex + 1] : null
  const isBusy = Boolean(disabled || switchingBranchId)

  const tooltipFor = (
    directionLabel: string,
    option: { labelPreview: string | null } | null
  ) => {
    if (isBusy) return t("branchBusy")
    const preview = option?.labelPreview?.trim()
    if (preview) {
      return t("branchPreviewTooltip", {
        direction: directionLabel,
        preview,
      })
    }
    return directionLabel
  }

  const prevButton = (
    <button
      type="button"
      onClick={() => {
        if (!prevOption || isBusy) return
        void onSelectBranch(prevOption.branchId)
      }}
      disabled={!prevOption || isBusy}
      aria-label={t("branchPrevious")}
      className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
    >
      {prevOption && switchingBranchId === prevOption.branchId ? (
        <Loader2 className="size-3 animate-spin" />
      ) : (
        <ChevronLeft className="size-3.5" />
      )}
    </button>
  )

  const nextButton = (
    <button
      type="button"
      onClick={() => {
        if (!nextOption || isBusy) return
        void onSelectBranch(nextOption.branchId)
      }}
      disabled={!nextOption || isBusy}
      aria-label={t("branchNext")}
      className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
    >
      {nextOption && switchingBranchId === nextOption.branchId ? (
        <Loader2 className="size-3 animate-spin" />
      ) : (
        <ChevronRight className="size-3.5" />
      )}
    </button>
  )

  return (
    <TooltipProvider delayDuration={200}>
      <div
        data-testid="branch-switcher"
        className={cn(
          "mt-1 ml-auto flex w-fit items-center gap-0.5 rounded-full border border-border/60 bg-background/80 px-1 py-0.5 text-muted-foreground shadow-xs",
          className
        )}
      >
        {prevOption ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">{prevButton}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="max-w-xs break-words">
                {tooltipFor(t("branchPrevious"), prevOption)}
              </p>
            </TooltipContent>
          </Tooltip>
        ) : (
          prevButton
        )}

        <span
          data-testid="branch-switcher-counter"
          className="min-w-[2.5ch] select-none px-1 text-center text-[11px] font-medium tabular-nums text-muted-foreground"
        >
          {t("branchCounter", { current: currentIndex + 1, total })}
        </span>

        {nextOption ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">{nextButton}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="max-w-xs break-words">
                {tooltipFor(t("branchNext"), nextOption)}
              </p>
            </TooltipContent>
          </Tooltip>
        ) : (
          nextButton
        )}
      </div>
    </TooltipProvider>
  )
}
