"use client"

import { useState } from "react"
import { LayoutGrid } from "lucide-react"
import { useTranslations } from "next-intl"

import {
  QuickActionsDialogs,
  QuickActionsItems,
  useQuickActions,
} from "@/components/layout/quick-actions-menu"
import { MENU_FADES_UNDER_SUBMENU } from "@/components/layout/status-bar-menu-rows"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

/**
 * The status bar's leading quick-actions launcher, replacing the SpaceRing
 * (SRN) account trigger in this fork while keeping the rail alignment and the
 * full quick-actions menu + dialogs.
 */
export function StatusBarQuickActions({
  compact = false,
}: {
  compact?: boolean
}) {
  const tQuick = useTranslations("Folder.statusBar.quickActions")
  const [open, setOpen] = useState(false)
  const quick = useQuickActions()

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={tQuick("title")}
            title={tQuick("title")}
            data-testid="status-bar-quick-actions"
            data-compact={compact ? "true" : "false"}
            className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-expanded:bg-foreground/10 aria-expanded:text-foreground"
          >
            <LayoutGrid aria-hidden="true" className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          className={cn(
            "w-76 max-w-[calc(100vw-1rem)]",
            MENU_FADES_UNDER_SUBMENU
          )}
        >
          <QuickActionsItems actions={quick} />
        </DropdownMenuContent>
      </DropdownMenu>
      <QuickActionsDialogs actions={quick} />
    </>
  )
}
