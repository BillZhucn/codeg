"use client"

import type { ReactNode } from "react"
import { X } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { usePlatform } from "@/hooks/use-platform"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  opensAppPagesInPlace,
  returnFromInPlaceAppPage,
} from "@/lib/relay/open-app-path"
import { cn } from "@/lib/utils"
import { WindowControls } from "./window-controls"

interface AppTitleBarProps {
  left?: ReactNode
  center?: ReactNode
  right?: ReactNode
  className?: string
  rowClassName?: string
  showWindowControls?: boolean
}

function InPlaceCloseButton() {
  const t = useTranslations("Folder.windowControls")
  const label = t("closeWindow")
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="h-7 w-7"
      aria-label={label}
      title={label}
      onClick={() => returnFromInPlaceAppPage()}
    >
      <X className="h-4 w-4" />
    </Button>
  )
}

export function AppTitleBar({
  left,
  center,
  right,
  className,
  rowClassName,
  showWindowControls = true,
}: AppTitleBarProps) {
  const { isMac, isWindows, isLinux } = usePlatform()
  const isMobile = useIsMobile()
  const isDesktopRuntime =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
  const hasDesktopWindowChrome = showWindowControls && isDesktopRuntime
  const showsInPlaceClose =
    showWindowControls && !isDesktopRuntime && opensAppPagesInPlace()
  // Windows and Linux both render custom controls on the right (macOS keeps
  // native traffic lights on the left via the overlay title bar).
  const usesRightControls = (isWindows || isLinux) && hasDesktopWindowChrome

  const rowPadding = cn(
    "px-3",
    isMac && hasDesktopWindowChrome && "pl-[92px]",
    usesRightControls && "pr-[138px]"
  )

  return (
    <div
      className={cn(
        "relative shrink-0 border-b bg-muted/70 select-none",
        isMobile ? "h-11" : "h-8",
        className
      )}
    >
      <div data-tauri-drag-region className="absolute inset-0" />

      <div
        data-tauri-drag-region
        className={cn(
          "relative z-10 flex h-full items-center",
          rowPadding,
          rowClassName
        )}
      >
        <div
          data-tauri-drag-region
          className="flex h-full min-w-0 flex-1 items-center"
        >
          {left}
        </div>
        {right || showsInPlaceClose ? (
          <div
            data-tauri-drag-region
            className={cn(
              "ml-auto flex h-full shrink-0 items-center gap-1",
              usesRightControls && "mr-4"
            )}
          >
            {right}
            {showsInPlaceClose ? <InPlaceCloseButton /> : null}
          </div>
        ) : null}
      </div>

      {center ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
          <div>{center}</div>
        </div>
      ) : null}

      {usesRightControls ? (
        <div className="absolute inset-y-0 right-0 z-30 flex items-stretch">
          <WindowControls />
        </div>
      ) : null}
    </div>
  )
}
