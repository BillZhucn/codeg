"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useState,
  type ComponentType,
} from "react"
import { Loader2, Menu, Settings, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { useIsMobile } from "@/hooks/use-mobile"
import { isShortcutRecorderArmed } from "@/lib/keyboard-shortcuts"
import {
  closeSettingsModal,
  navigateSettingsModal,
  type SettingsModalHref,
  type SettingsModalState,
} from "@/lib/settings-modal"
import { cn } from "@/lib/utils"
import type { AcpAgentSettingsProps } from "./agents/page/agent-settings-page"
import { SettingsNavigationProvider } from "./remote-access/settings-navigation"
import { settingsNavItemsFor, showsRemoteAccessNav } from "./settings-shell"

const AppearanceSettings = lazy(() =>
  import("./appearance-settings").then((m) => ({
    default: m.AppearanceSettings,
  }))
)
const GeneralSettings = lazy(() =>
  import("./general-settings").then((m) => ({ default: m.GeneralSettings }))
)
const CollaborationSettings = lazy(() =>
  import("./collaboration-settings").then((m) => ({
    default: m.CollaborationSettings,
  }))
)
const AcpAgentSettings = lazy(() =>
  import("./agents/page/agent-settings-page").then((m) => ({
    default: m.AcpAgentSettings,
  }))
)
const ModelProviderSettings = lazy(() =>
  import("./model-provider-settings").then((m) => ({
    default: m.ModelProviderSettings,
  }))
)
const QuickMessagesSettings = lazy(() =>
  import("./quick-messages-settings").then((m) => ({
    default: m.QuickMessagesSettings,
  }))
)
const VoiceSettingsPage = lazy(() =>
  import("./voice/voice-settings").then((m) => ({
    default: m.VoiceSettingsPage,
  }))
)
const BrowserSettings = lazy(() =>
  import("./browser-settings").then((m) => ({ default: m.BrowserSettings }))
)
const ComputerUseSettings = lazy(() =>
  import("./computer-use-settings").then((m) => ({
    default: m.ComputerUseSettings,
  }))
)
const ShortcutSettings = lazy(() =>
  import("./shortcut-settings").then((m) => ({ default: m.ShortcutSettings }))
)
const VersionControlSettings = lazy(() =>
  import("./version-control-settings").then((m) => ({
    default: m.VersionControlSettings,
  }))
)
const ChatChannelSettings = lazy(() =>
  import("./chat-channel-settings").then((m) => ({
    default: m.ChatChannelSettings,
  }))
)
const RemoteAccessSettings = lazy(() =>
  import("./remote-access/remote-access-settings").then((m) => ({
    default: m.RemoteAccessSettings,
  }))
)
const LogsSettings = lazy(() =>
  import("./logs-settings").then((m) => ({ default: m.LogsSettings }))
)
const SystemNetworkSettings = lazy(() =>
  import("./system-network-settings").then((m) => ({
    default: m.SystemNetworkSettings,
  }))
)

const SETTINGS_MODAL_PAGES: Readonly<
  Record<Exclude<SettingsModalHref, "/settings/agents">, ComponentType>
> = {
  "/settings/appearance": AppearanceSettings,
  "/settings/general": GeneralSettings,
  "/settings/collaboration": CollaborationSettings,
  "/settings/model-providers": ModelProviderSettings,
  "/settings/quick-messages": QuickMessagesSettings,
  "/settings/voice": VoiceSettingsPage,
  "/settings/browser": BrowserSettings,
  "/settings/computer-use": ComputerUseSettings,
  "/settings/shortcuts": ShortcutSettings,
  "/settings/version-control": VersionControlSettings,
  "/settings/chat-channels": ChatChannelSettings,
  "/settings/remote-access": RemoteAccessSettings,
  "/settings/logs": LogsSettings,
  "/settings/system": SystemNetworkSettings,
}

export const SETTINGS_MODAL_PAGE_HREFS: readonly SettingsModalHref[] = [
  ...(Object.keys(SETTINGS_MODAL_PAGES) as SettingsModalHref[]),
  "/settings/agents",
]

function renderSettingsPage(
  state: SettingsModalState,
  agentsLoadingLabel: string
) {
  if (state.href === "/settings/agents") {
    const props: AcpAgentSettingsProps = {
      requestedAgentType: state.agentType,
      requestedSource: state.source,
      requestedAgentRequestId: state.requestId,
    }
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{agentsLoadingLabel}</span>
          </div>
        }
      >
        <AcpAgentSettings {...props} />
      </Suspense>
    )
  }

  const Page = SETTINGS_MODAL_PAGES[state.href]
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      }
    >
      <Page />
    </Suspense>
  )
}

export function SettingsModalDialog({ state }: { state: SettingsModalState }) {
  const t = useTranslations("SettingsShell")
  const tPages = useTranslations("SettingsPages")
  const tWindow = useTranslations("Folder.windowControls")
  const isMobile = useIsMobile()
  const [navOpen, setNavOpen] = useState(false)

  const navItems = settingsNavItemsFor({
    remoteAccess: showsRemoteAccessNav(),
  })
  const activeNavItem = navItems.find((item) => item.href === state.href)

  const handleClose = useCallback(() => {
    setNavOpen(false)
    closeSettingsModal()
  }, [])

  const handleNavigate = useCallback((href: string) => {
    navigateSettingsModal(href)
    setNavOpen(false)
  }, [])

  useHistoryBackDismiss(state.open, handleClose)
  useHistoryBackDismiss(isMobile && state.open && navOpen, () =>
    setNavOpen(false)
  )

  const navContent = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-2 pb-2 text-2xs font-medium text-muted-foreground">
        {t("preferences")}
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <nav className="space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon
            const translationKey = `nav.${item.labelKey}` as const
            const active = state.href === item.href
            return (
              <Button
                key={item.href}
                variant={active ? "secondary" : "ghost"}
                size="sm"
                className={cn("w-full justify-start px-2")}
                type="button"
                onClick={() => handleNavigate(item.href)}
                aria-current={active ? "page" : undefined}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t(translationKey)}</span>
                </span>
              </Button>
            )
          })}
        </nav>
      </ScrollArea>
    </div>
  )

  return (
    <Dialog
      open={state.open}
      onOpenChange={(open) => {
        if (!open) handleClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          if (isShortcutRecorderArmed()) {
            event.preventDefault()
            return
          }
          if (isMobile && navOpen) {
            event.preventDefault()
            setNavOpen(false)
          }
        }}
        className="flex h-[calc(100dvh-2rem)] max-h-[calc(100dvh-2rem)] w-full max-w-[1160px] flex-col gap-0 overflow-hidden rounded-2xl p-0 md:h-[min(88dvh,860px)]"
      >
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-muted/60 px-3 select-none md:h-10">
          <div className="flex min-w-0 items-center gap-2">
            {isMobile ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="h-8 w-8 shrink-0"
                aria-label={t("preferences")}
                aria-expanded={navOpen}
                onClick={() => setNavOpen((prev) => !prev)}
              >
                <Menu className="h-4 w-4" />
              </Button>
            ) : (
              <Settings className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <DialogTitle className="truncate text-sm font-semibold tracking-tight">
              {t("title")}
            </DialogTitle>
            {isMobile && activeNavItem ? (
              <span className="truncate text-xs text-muted-foreground">
                / {t(`nav.${activeNavItem.labelKey}` as const)}
              </span>
            ) : null}
          </div>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="h-7 w-7 shrink-0 hover:text-destructive focus-visible:text-destructive"
              aria-label={tWindow("close")}
              title={tWindow("close")}
            >
              <X className="h-4 w-4" />
            </Button>
          </DialogClose>
        </div>

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {!isMobile && (
            <aside className="flex min-h-0 w-56 shrink-0 flex-col border-e bg-muted/20 px-2 py-3">
              {navContent}
            </aside>
          )}

          {isMobile && navOpen && (
            <div className="absolute inset-0 z-20 flex">
              <aside className="flex h-full w-[min(16.25rem,85%)] shrink-0 flex-col border-e bg-background px-2 py-3 shadow-xl">
                {navContent}
              </aside>
              <button
                type="button"
                className="flex-1 bg-black/40"
                aria-label={tWindow("close")}
                onClick={() => setNavOpen(false)}
              />
            </div>
          )}

          <section className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <SettingsNavigationProvider onNavigate={handleNavigate}>
              {renderSettingsPage(state, tPages("agentsLoading"))}
            </SettingsNavigationProvider>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
