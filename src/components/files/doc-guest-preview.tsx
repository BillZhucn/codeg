"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import {
  Copy,
  MoreHorizontal,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  X,
} from "lucide-react"

import { NativeSurfaceHost } from "@/components/browser/browser-surface-host"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  usePublishHtmlPreviewControls,
  type HtmlPreviewChrome,
} from "@/components/files/html-preview-controls"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"
import { useOpenUrlTarget } from "@/hooks/use-open-url-target"
import {
  browserDocOpen,
  browserDocSetMode,
  browserReload,
} from "@/lib/browser/browser-api"
import { getBrowserPrefs } from "@/lib/browser/browser-prefs"
import { subscribeDocTrust } from "@/lib/browser/doc-trust"
import { parkGuest, takeGuest } from "./doc-guest-cache"
import {
  browserTabHiddenAt,
  browserWorkspaceTabId,
  getDocGuestState,
  hasSurfaceClaim,
  releaseBrowserTab,
  setBrowserTabNotice,
  setDocGuestState,
  useBrowserTabNotice,
  useBrowserTabState,
  useDocGuestState,
} from "@/lib/browser/browser-tab-store"
import { displayHostPort } from "@/lib/browser/browser-url"
import type { Bounds, DocMode, DocReset } from "@/lib/browser/types"
import { extractHtmlTitle } from "@/lib/html-preview-inline"
import { getAllowedExternalProtocol } from "@/lib/link-classify"
import { openWithOsHandler } from "@/lib/link-open"
import { cn, copyTextToClipboard } from "@/lib/utils"

function dirname(path: string): string {
  const cut = path.replace(/[\\/]+$/, "")
  const at = Math.max(cut.lastIndexOf("/"), cut.lastIndexOf("\\"))
  return at > 0 ? cut.slice(0, at) : cut
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

const headerBtn =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors text-muted-foreground hover:bg-primary/8 disabled:opacity-50"
const iconBtn =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-primary/8 disabled:opacity-50"

interface PreviewProps {
  tab: FileWorkspaceTab
  /** Sub-resource resolution root: the owning workspace folder, else null
   *  (the file's own directory). Same value the inline preview takes. */
  rootPath: string | null
  /** Its own header strip, or the host's (see `html-preview-controls`). */
  chrome?: HtmlPreviewChrome
  /** The user prefers the inline preview for this file. */
  onUseInline: () => void
}

function attachGuest(key: string, path: string, fresh = false) {
  const id = fresh ? "doc-" + crypto.randomUUID() : takeGuest(key, path)
  let invalidated = false
  return {
    id,
    invalidate: () => {
      invalidated = true
    },
    detach(storeKey: string) {
      // StrictMode replays the host effect without actually leaving the file.
      queueMicrotask(() => {
        if (browserTabHiddenAt(storeKey) === null) return
        if (invalidated) releaseBrowserTab(storeKey)
        else parkGuest(key, path, id)
      })
    },
  }
}

type Guest = ReturnType<typeof attachGuest>

export function DocGuestPreview(props: PreviewProps) {
  const path = props.tab.path ?? ""
  const root = props.rootPath ?? dirname(path)
  const slot = JSON.stringify([root, path, getBrowserPrefs().devtools])
  return <GuestSlot key={slot} {...props} slot={slot} />
}

function GuestSlot(props: PreviewProps & { slot: string }) {
  const { slot, tab } = props
  const path = tab.path ?? ""
  const [guest, setGuest] = useState<Guest | null>(null)
  const current = useRef<Guest | null>(null)
  // Claim once the mount commits. A render that React abandons must never
  // take a hidden guest out of the idle set or compete with a second host.
  useLayoutEffect(() => {
    current.current ??= attachGuest(slot, path)
    setGuest(current.current)
    return subscribeDocTrust(() => {
      current.current?.invalidate()
      current.current = attachGuest(slot, path, true)
      setGuest(current.current)
    })
  }, [path, slot])
  return guest ? <GuestView key={guest.id} {...props} guest={guest} /> : null
}

function GuestView({
  tab,
  rootPath,
  chrome = "bar",
  onUseInline,
  guest,
}: PreviewProps & { guest: Guest }) {
  const t = useTranslations("Browser.doc")
  const path = tab.path ?? ""
  const backendId = guest.id
  const storeKey = browserWorkspaceTabId(backendId)
  const state = useBrowserTabState(storeKey)
  const doc = useDocGuestState(storeKey)
  // Notices about an address this preview refused to follow. The store's
  // other kinds — a tab losing the sharing it was given, either way it can
  // lose it — cannot reach a document guest: it shows a local file, and a
  // local file has no origin to tie a grant to, so one is never made here in
  // the first place.
  const raw = useBrowserTabNotice(storeKey)
  const notice =
    raw?.kind === "agent-grant-lost" || raw?.kind === "agent-grant-replaced"
      ? null
      : raw
  const openUrlTarget = useOpenUrlTarget()
  const [switching, setSwitching] = useState(false)
  const [dismissedReset, setDismissedReset] = useState<DocReset | null>(null)
  const root = rootPath ?? dirname(path)

  const create = useCallback(
    (bounds: Bounds) =>
      browserDocOpen({
        tabId: backendId,
        path,
        root,
        bounds,
        devtools: getBrowserPrefs().devtools,
      }).then((result) => {
        // A newer mode change can arrive over the event channel first.
        if (hasSurfaceClaim(backendId) && !getDocGuestState(storeKey)) {
          setDocGuestState(result.doc)
        }
        return result.state
      }),
    [backendId, path, root, storeKey]
  )

  // The file on disk changed under the guest — a save from the editor, an
  // external change the watcher picked up: show the new one. The value at
  // mount is what the guest is being created from; a change is only
  // consumed once there is a guest to reload, so a save that lands while
  // the guest is still being created is applied as soon as it exists.
  const savedRef = useRef(tab.savedContent)
  useEffect(() => {
    if (!state || !doc) return
    if (savedRef.current === tab.savedContent) return
    savedRef.current = tab.savedContent
    // The native watcher also follows saves while a trusted guest is idle.
    if (!doc.liveReload) void browserReload(backendId).catch(() => {})
  }, [backendId, doc, state, tab.savedContent])

  // When the backend drops the guest back to safe mode (a served file
  // changed after scripts were enabled) it reloads the document itself; the
  // preview only has to say so, and offer to approve again.
  const mode: DocMode = doc?.mode ?? "safe"
  const setMode = useCallback(
    async (next: DocMode) => {
      setSwitching(true)
      try {
        const nextDoc = await browserDocSetMode(backendId, next)
        if (hasSurfaceClaim(backendId)) setDocGuestState(nextDoc)
      } catch {
        /* the guest is gone; the next mount starts over */
      } finally {
        setSwitching(false)
      }
    },
    [backendId]
  )

  const heading =
    state?.title || extractHtmlTitle(tab.content ?? "") || basename(path)
  const error = state?.error ?? null
  const reset = doc?.reset && doc.reset !== dismissedReset ? doc.reset : null

  const reload = useCallback(
    () => void browserReload(backendId).catch(() => {}),
    [backendId]
  )
  const toggleScripts = useCallback(
    () => void setMode(mode === "dynamic" ? "safe" : "dynamic"),
    [mode, setMode]
  )
  const scriptsLabel = mode === "dynamic" ? t("scriptsOn") : t("scriptsOff")
  const scriptsHint = doc?.trusted ? t("scriptsTrustedHint") : t("scriptsHint")
  // Whether there is a guest behind the surface at all. A BOOLEAN, not `state`
  // itself: the published controls only care that one exists, and `state` is a
  // fresh object on every page event (url, title, loading), which would
  // republish — and re-render the host header — on each one.
  const guestReady = Boolean(state)
  const scriptsDisabled = switching || !guestReady
  // Hoisted: the host header shows all of this, so the strip below is not
  // rendered at all. Copying the path is NOT published — a host with a header
  // of its own already names the file and can offer that itself.
  usePublishHtmlPreviewControls(
    tab.id,
    useMemo(
      () =>
        chrome !== "hoisted"
          ? null
          : {
              scripts: {
                on: mode === "dynamic",
                disabled: scriptsDisabled,
                label: scriptsLabel,
                hint: scriptsHint,
                toggle: toggleScripts,
              },
              reload: guestReady ? { label: t("reload"), run: reload } : null,
              switchEngine: {
                to: "inline" as const,
                label: t("useInline"),
                run: onUseInline,
              },
              note: tab.isDirty ? t("unsaved") : null,
            },
      [
        chrome,
        guestReady,
        mode,
        onUseInline,
        reload,
        scriptsDisabled,
        scriptsHint,
        scriptsLabel,
        t,
        tab.isDirty,
        toggleScripts,
      ]
    )
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {chrome === "bar" && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border bg-muted/20 px-3">
          <span
            className="min-w-0 truncate text-xs font-medium text-foreground/80"
            title={heading || undefined}
          >
            {heading}
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            {tab.isDirty ? (
              <span className="mr-1 truncate text-2xs text-muted-foreground">
                {t("unsaved")}
              </span>
            ) : null}
            <button
              type="button"
              onClick={toggleScripts}
              aria-pressed={mode === "dynamic"}
              disabled={scriptsDisabled}
              title={scriptsHint}
              className={cn(
                headerBtn,
                mode === "dynamic" &&
                  "text-amber-600 hover:bg-amber-500/10 dark:text-amber-500"
              )}
            >
              {mode === "dynamic" ? (
                <ShieldOff className="h-3.5 w-3.5" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              {scriptsLabel}
            </button>
            <button
              type="button"
              className={iconBtn}
              title={t("reload")}
              aria-label={t("reload")}
              disabled={!state}
              onClick={reload}
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={iconBtn}
                  title={t("more")}
                  aria-label={t("more")}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() => void copyTextToClipboard(path)}
                >
                  <Copy className="h-3.5 w-3.5" />
                  {t("copyPath")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onUseInline}>
                  {t("useInline")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}
      {reset ? (
        <NoticeRow
          text={t("reset", { file: reset.path })}
          onDismiss={() => setDismissedReset(reset)}
        >
          <NoticeAction
            label={t("enableAgain")}
            onClick={() => {
              setDismissedReset(reset)
              void setMode("dynamic")
            }}
          />
        </NoticeRow>
      ) : null}
      {notice ? (
        <NoticeRow
          text={
            notice.kind === "navigation-blocked" && notice.reason === "download"
              ? t("downloadRefused")
              : notice.reason === "external" ||
                  (notice.kind === "popup-denied" &&
                    /^https?:/i.test(notice.url))
                ? t("externalLink", {
                    host: displayHostPort(notice.url) ?? notice.url,
                  })
                : t("schemeBlocked", { url: notice.url })
          }
          onDismiss={() => setBrowserTabNotice(storeKey, null)}
        >
          {notice.reason === "external" ||
          (notice.kind === "popup-denied" && /^https?:/i.test(notice.url)) ? (
            <NoticeAction
              label={t("openLink")}
              onClick={() => {
                // The same decision every link in the app takes: the user's
                // default for the editor, site rules included.
                openUrlTarget(notice.url, { source: "editor" })
                setBrowserTabNotice(storeKey, null)
              }}
            />
          ) : notice.kind === "navigation-blocked" &&
            notice.reason === "scheme" &&
            getAllowedExternalProtocol(notice.url) ? (
            <NoticeAction
              label={t("openWithSystem")}
              onClick={() => {
                void openWithOsHandler(notice.url)
                setBrowserTabNotice(storeKey, null)
              }}
            />
          ) : null}
        </NoticeRow>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <NativeSurfaceHost
          backendId={backendId}
          storeKey={storeKey}
          create={create}
          onDetach={guest.detach}
          hidden={error !== null}
          className={error ? "invisible" : undefined}
        />
        {error ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background px-6 text-center">
            <ShieldAlert className="h-8 w-8 text-muted-foreground/60" />
            <p className="text-sm font-medium text-foreground">
              {t("cannotShow")}
            </p>
            {error.message ? (
              <p className="max-w-md text-xs text-muted-foreground/80">
                {error.message}
              </p>
            ) : null}
            <button
              type="button"
              className="mt-1 inline-flex h-7 items-center gap-1.5 rounded-full border border-border px-3 text-xs hover:bg-primary/8"
              onClick={reload}
            >
              <RotateCw className="h-3.5 w-3.5" />
              {t("reload")}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** A dismissible line between the header and the document. Outside the
 *  native surface's rect on purpose: a native view paints over any DOM
 *  placed on top of it. */
function NoticeRow({
  text,
  onDismiss,
  children,
}: {
  text: string
  onDismiss: () => void
  children?: React.ReactNode
}) {
  const t = useTranslations("Browser.doc")
  return (
    <div
      role="status"
      className="flex h-8 shrink-0 items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 text-xs text-foreground"
    >
      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
      <span className="min-w-0 flex-1 truncate" title={text}>
        {text}
      </span>
      {children}
      <button
        type="button"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-primary/8"
        title={t("dismiss")}
        aria-label={t("dismiss")}
        onClick={onDismiss}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function NoticeAction({
  label,
  onClick,
}: {
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium text-primary hover:bg-primary/8"
      onClick={onClick}
    >
      {label}
    </button>
  )
}
