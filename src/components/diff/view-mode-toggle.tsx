"use client"

import { Columns2, Rows3 } from "lucide-react"
import { useTranslations } from "next-intl"

import type { DiffViewMode } from "@/lib/diff-view-mode-prefs"
import { cn } from "@/lib/utils"

/** Shows the icon and label of the layout the button switches to. */
export function ViewModeToggle({
  view,
  onSwitch,
  className,
  iconClassName,
  currentLabel,
}: {
  view: DiffViewMode
  onSwitch: (mode: DiffViewMode) => void
  className?: string
  iconClassName?: string
  /** Full-file viewers also show the current layout beside the icon. */
  currentLabel?: string
}) {
  const t = useTranslations("Folder.diffPreview")
  const next: DiffViewMode = view === "split" ? "unified" : "split"
  const label = t(`viewMode.${next}`)
  const Icon = (currentLabel ? view : next) === "split" ? Columns2 : Rows3
  return (
    <button
      type="button"
      onClick={() => onSwitch(next)}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
        className
      )}
    >
      <Icon className={cn("h-3 w-3", iconClassName)} />
      {currentLabel}
    </button>
  )
}
