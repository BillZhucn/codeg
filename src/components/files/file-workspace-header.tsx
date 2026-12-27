"use client"

import { useCallback, useMemo } from "react"
import {
  AppWindow,
  Check,
  ChevronDown,
  Code,
  Copy,
  Download,
  EllipsisVertical,
  ExternalLink,
  Eye,
  FileDiff,
  FileSearch,
  Folder,
  FolderOpen,
  Frame,
  RotateCw,
  ShieldCheck,
  ShieldOff,
  SquareTerminal,
  WrapText,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  isLocalDesktop,
  isRemoteDesktopWindow,
  openLocalFile,
  revealItemInDir,
} from "@/lib/platform"
import { isHtmlPreviewable } from "@/lib/language-detect"
import {
  downloadWorkspaceFile,
  isWorkspaceFileApiAvailable,
  openInExternalApp,
  WORKSPACE_DOWNLOAD_CANCELLED,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { findOwningFolder, splitAbsPath } from "@/lib/file-open-target"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useMobileUi } from "@/contexts/mobile-ui-context"
import { useOptionalTerminalContext } from "@/contexts/terminal-context"
import {
  useWorkspaceActions,
  useWorkspaceFileTabs,
} from "@/contexts/workspace-context"
import {
  DEFAULT_APP_TARGET_ID,
  ExternalAppIcon,
  setPreferredExternalOpenAppId,
  useExternalOpenApps,
} from "@/components/files/external-open-apps"
import {
  setInPlaceDiffActive,
  useFilePanelControls,
} from "@/components/files/file-panel-controls"
import { FilePathBreadcrumb } from "@/components/files/file-path-breadcrumb"
import { useHtmlPreviewControls } from "@/components/files/html-preview-controls"
import {
  ExtensionFileViewerSwitch,
  useFileTabViewers,
} from "@/components/extensions/mounts/file-viewers"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn, copyTextFromMenu } from "@/lib/utils"

interface PrimaryOpenTarget {
  id: string
  label: string
  supportsLine: boolean
}

const pillBtn =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border/75 bg-muted/45 px-2.5 text-xs font-medium text-foreground/85 transition-colors hover:border-border hover:bg-muted/85 hover:text-foreground disabled:pointer-events-none disabled:opacity-45"

const pillBtnActive =
  "border-primary/45 bg-primary/12 text-primary hover:border-primary/60 hover:bg-primary/18 hover:text-primary"

const iconPillBtn =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border/75 bg-muted/45 text-foreground/80 transition-colors hover:border-border hover:bg-muted/85 hover:text-foreground disabled:pointer-events-none disabled:opacity-45"

/**
 * Codex-inspired file-detail header: the active file's clickable breadcrumb
 * (plus uncommitted `+N -M` diff stats) on the left, and a tactile pill action
 * cluster on the right — in-place Git changes toggle, view-mode split pill
 * (`查看源代码 ⌄` / `预览 ⌄`), in-file find (`📄🔍`), external app split launcher
 * (`[ <IDE> 打开 | ⌄ ]` with auto-detected local editors, terminals, reveal in
 * folder, and path copy), and quick file-tree reveal (`📁`).
 *
 * Self-hides for browser and ask tabs. Preserves hoisted HTML preview security
 * controls and remote-workspace file download tickets.
 */
export function FileWorkspaceHeader() {
  const t = useTranslations("Folder.fileWorkspace")
  const tFileTree = useTranslations("Folder.fileTreeTab")
  const mobileUi = useMobileUi()
  const auxPanel = useOptionalAuxPanelContext()
  const terminalCtx = useOptionalTerminalContext()
  const { activeFileTab, activeFileTabId, previewFileTabIds } =
    useWorkspaceFileTabs()
  const { toggleFileTabPreview } = useWorkspaceActions()
  const preview = useHtmlPreviewControls(activeFileTabId)
  const panelControls = useFilePanelControls(activeFileTabId)

  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const activeAbsPath = activeFileTab?.path ?? null
  const owningFolder = useMemo(
    () => (activeAbsPath ? findOwningFolder(activeAbsPath, allFolders) : null),
    [activeAbsPath, allFolders]
  )
  const fileIo = useMemo(
    () => (activeAbsPath ? splitAbsPath(activeAbsPath) : null),
    [activeAbsPath]
  )
  const downloadTarget = useMemo(() => {
    if (!activeAbsPath) return null
    if (owningFolder) {
      return { rootPath: owningFolder.rootPath, path: owningFolder.relPath }
    }
    return fileIo ? { rootPath: fileIo.rootPath, path: fileIo.ioPath } : null
  }, [activeAbsPath, fileIo, owningFolder])

  const fileViewers = useFileTabViewers(activeFileTab)

  const remoteDesktop =
    typeof isRemoteDesktopWindow === "function"
      ? isRemoteDesktopWindow()
      : false
  const localDesktop =
    typeof isLocalDesktop === "function" ? isLocalDesktop() : false
  const canLaunchHostApps =
    Boolean(activeAbsPath) && !mobileUi && !remoteDesktop

  const {
    apps: detectedApps,
    preferredAppId,
    retryIfNeeded,
  } = useExternalOpenApps(canLaunchHostApps)

  const detectedEditors = useMemo(
    () => detectedApps.filter((app) => app.kind === "editor"),
    [detectedApps]
  )
  const detectedTerminals = useMemo(
    () => detectedApps.filter((app) => app.kind === "terminal"),
    [detectedApps]
  )

  const canOpenDefaultApp =
    localDesktop && activeFileTab?.kind === "file" && Boolean(activeAbsPath)

  const primaryOpenTarget = useMemo<PrimaryOpenTarget | null>(() => {
    if (!canLaunchHostApps) return null
    if (preferredAppId) {
      const matchedEditor = detectedEditors.find(
        (app) => app.id === preferredAppId
      )
      if (matchedEditor) {
        return {
          id: matchedEditor.id,
          label: matchedEditor.label,
          supportsLine: matchedEditor.supportsLine,
        }
      }
      if (preferredAppId === DEFAULT_APP_TARGET_ID && canOpenDefaultApp) {
        return {
          id: DEFAULT_APP_TARGET_ID,
          label: t("defaultApp"),
          supportsLine: false,
        }
      }
    }
    if (detectedEditors.length > 0) {
      const first = detectedEditors[0]
      return {
        id: first.id,
        label: first.label,
        supportsLine: first.supportsLine,
      }
    }
    if (canOpenDefaultApp) {
      return {
        id: DEFAULT_APP_TARGET_ID,
        label: t("defaultApp"),
        supportsLine: false,
      }
    }
    return null
  }, [canLaunchHostApps, canOpenDefaultApp, detectedEditors, preferredAppId, t])

  const cursorLine = panelControls?.cursorLine ?? null

  const handleLaunchExternalTarget = useCallback(
    (targetId: string, rememberPreference: boolean) => {
      if (!activeAbsPath) return
      if (rememberPreference) {
        setPreferredExternalOpenAppId(targetId)
      }
      if (targetId === DEFAULT_APP_TARGET_ID) {
        void openLocalFile(activeAbsPath).catch((error) => {
          toast.error(t("openExternalFailed"), {
            description: toErrorMessage(error),
          })
        })
        return
      }
      const appMeta = detectedApps.find((app) => app.id === targetId)
      const lineArg =
        appMeta?.supportsLine && cursorLine && cursorLine > 1
          ? cursorLine
          : undefined
      void openInExternalApp(targetId, activeAbsPath, lineArg).catch(
        (error) => {
          toast.error(t("openExternalFailed"), {
            description: toErrorMessage(error),
          })
        }
      )
    },
    [activeAbsPath, cursorLine, detectedApps, t]
  )

  const workingDirectoryForTerminal =
    fileIo?.rootPath ?? owningFolder?.rootPath ?? null

  const handleOpenBuiltinTerminal = useCallback(() => {
    if (!terminalCtx || !workingDirectoryForTerminal) return
    const label = activeFileTab?.title ?? ""
    void terminalCtx
      .createTerminalInDirectory(
        workingDirectoryForTerminal,
        label || undefined
      )
      .then((id) => {
        if (!id) {
          toast.error(tFileTree("toasts.openBuiltinTerminalFailed"))
        }
      })
  }, [
    activeFileTab?.title,
    tFileTree,
    terminalCtx,
    workingDirectoryForTerminal,
  ])

  const handleToggleOrRevealFileTree = useCallback(() => {
    if (!auxPanel) return
    if (auxPanel.isOpen && auxPanel.activeTab === "file_tree") {
      auxPanel.setOpen(false)
      return
    }
    if (owningFolder) {
      const rel = owningFolder.relPath.replace(/\\/g, "/")
      const lastSlash = rel.lastIndexOf("/")
      if (lastSlash > 0) {
        auxPanel.revealInFileTree(rel.slice(0, lastSlash))
        return
      }
    }
    auxPanel.openTab("file_tree")
  }, [auxPanel, owningFolder])

  if (
    !activeFileTab ||
    activeFileTab.kind === "browser" ||
    activeFileTab.kind === "ask"
  ) {
    return null
  }

  const displayTitle = activeFileTab.title
  const isDiff =
    activeFileTab.kind === "diff" || activeFileTab.kind === "rich-diff"
  const isDirty =
    activeFileTab.kind === "file" && Boolean(activeFileTab.isDirty)
  const canPreview =
    activeFileTab.kind === "file" &&
    (activeFileTab.language === "markdown" ||
      isHtmlPreviewable(activeFileTab.path))
  const canOpenInBrowser =
    localDesktop &&
    activeFileTab.kind === "file" &&
    isHtmlPreviewable(activeFileTab.path)
  const isPreviewActive =
    canPreview && activeFileTabId
      ? previewFileTabIds.has(activeFileTabId)
      : false
  const isInPlaceDiff = Boolean(panelControls?.changesToggle?.active && !isDiff)
  const effectivePreviewShown = isPreviewActive && !isInPlaceDiff

  const path = activeFileTab.path
  const canOpenBuiltinTerminal = Boolean(
    terminalCtx && workingDirectoryForTerminal
  )
  const canRevealInFolder = localDesktop && Boolean(path)

  const hasMenu = Boolean(
    path ||
    preview?.reload ||
    preview?.switchEngine ||
    canOpenInBrowser ||
    detectedEditors.length > 0 ||
    detectedTerminals.length > 0 ||
    canOpenDefaultApp ||
    canOpenBuiltinTerminal
  )

  const canDownload =
    activeFileTab.kind === "file" &&
    downloadTarget !== null &&
    isWorkspaceFileApiAvailable()

  const handleDownload = () => {
    if (!downloadTarget) return
    const name = activeFileTab.title
    void (async () => {
      try {
        const result = await downloadWorkspaceFile(
          downloadTarget.rootPath,
          downloadTarget.path,
          name
        )
        if (result.status === "started") return
        if (result.status === WORKSPACE_DOWNLOAD_CANCELLED) return
        if (result.savedPath) {
          toast.success(tFileTree("toasts.downloadSaved", { name }), {
            description: result.savedPath,
          })
        }
      } catch (error) {
        toast.error(tFileTree("toasts.downloadFailed", { name }), {
          description: toErrorMessage(error),
        })
      }
    })()
  }

  const switchToPreviewMode = (wantPreview: boolean) => {
    if (!activeFileTabId) return
    if (isInPlaceDiff) {
      setInPlaceDiffActive(activeFileTabId, false)
    }
    if (isPreviewActive !== wantPreview) {
      toggleFileTabPreview(activeFileTabId)
    }
  }

  const handlePrimaryViewToggle = () => {
    if (!activeFileTabId) return
    if (isInPlaceDiff) {
      setInPlaceDiffActive(activeFileTabId, false)
      return
    }
    toggleFileTabPreview(activeFileTabId)
  }

  const fileTreeActive = Boolean(
    auxPanel?.isOpen && auxPanel.activeTab === "file_tree"
  )
  const showFileTreePill = Boolean(auxPanel && !mobileUi)

  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/50 px-3">
      <div className="flex min-w-0 shrink grow basis-32 items-center gap-2 text-sm">
        {isDiff || !activeFileTab.path ? (
          <span
            className="truncate text-foreground/90"
            title={activeFileTab.description ?? displayTitle}
          >
            {displayTitle}
            {isDirty ? " *" : ""}
          </span>
        ) : (
          <FilePathBreadcrumb
            path={activeFileTab.path}
            fileName={activeFileTab.title}
            isDirty={isDirty}
          />
        )}
        {!isDiff && panelControls?.gitDiffStats && (
          <span
            className="hidden shrink-0 items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 font-mono text-2xs tabular-nums sm:inline-flex"
            title={t("uncommittedChangesStat", {
              additions: panelControls.gitDiffStats.additions,
              deletions: panelControls.gitDiffStats.deletions,
            })}
          >
            <span className="text-emerald-600 dark:text-emerald-400">
              +{panelControls.gitDiffStats.additions}
            </span>
            <span className="text-red-600 dark:text-red-400">
              -{panelControls.gitDiffStats.deletions}
            </span>
          </span>
        )}
      </div>

      <div className="flex min-w-0 shrink items-center gap-1.5">
        {preview?.note && (
          <span
            className="mr-0.5 max-w-40 truncate text-2xs text-muted-foreground"
            title={preview.note}
          >
            {preview.note}
          </span>
        )}

        {preview && (
          <button
            type="button"
            onClick={preview.scripts.toggle}
            aria-pressed={preview.scripts.on}
            disabled={preview.scripts.disabled}
            title={preview.scripts.hint}
            className={cn(
              pillBtn,
              preview.scripts.on
                ? "border-amber-500/40 bg-amber-500/10 text-amber-600 hover:bg-amber-500/16 dark:text-amber-400"
                : "text-muted-foreground"
            )}
          >
            {preview.scripts.on ? (
              <ShieldOff className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="truncate">{preview.scripts.label}</span>
          </button>
        )}

        {/* Pill 1: [ ± 显示更改 ] / [ ± 隐藏更改 ] */}
        {panelControls?.changesToggle && (
          <button
            type="button"
            onClick={panelControls.changesToggle.toggle}
            aria-pressed={panelControls.changesToggle.active}
            disabled={
              !panelControls.changesToggle.available &&
              !panelControls.changesToggle.active
            }
            aria-label={
              panelControls.changesToggle.active
                ? t("hideChanges")
                : t("showChanges")
            }
            title={
              !panelControls.changesToggle.available &&
              !panelControls.changesToggle.active
                ? t("noChanges")
                : panelControls.changesToggle.active
                  ? t("hideChanges")
                  : t("showChanges")
            }
            className={cn(
              pillBtn,
              mobileUi && "w-7 justify-center px-0",
              panelControls.changesToggle.active && pillBtnActive
            )}
          >
            <FileDiff className="h-3.5 w-3.5 shrink-0" />
            {!mobileUi && (
              <span>
                {panelControls.changesToggle.active
                  ? t("hideChanges")
                  : t("showChanges")}
              </span>
            )}
          </button>
        )}

        {activeFileTabId && (
          <ExtensionFileViewerSwitch
            tabId={activeFileTabId}
            viewers={fileViewers}
            className={iconPillBtn}
          />
        )}

        {/* Pill 2: [ 查看源代码 | ⌄ ] / [ 预览 | ⌄ ] Split Pill */}
        {canPreview && activeFileTabId && !fileViewers.chosen && (
          <>
            <button
              type="button"
              onClick={handlePrimaryViewToggle}
              aria-label={
                effectivePreviewShown ? t("editSource") : t("preview")
              }
              title={effectivePreviewShown ? t("editSource") : t("preview")}
              className={cn(
                pillBtn,
                !mobileUi && "rounded-r-none border-r-0 pr-2"
              )}
            >
              {effectivePreviewShown ? (
                <Code className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Eye className="h-3.5 w-3.5 shrink-0" />
              )}
              {!mobileUi && (
                <span>
                  {effectivePreviewShown ? t("viewSource") : t("preview")}
                </span>
              )}
            </button>
            {!mobileUi && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("viewModeMenu")}
                    title={t("viewModeMenu")}
                    className="-ml-1.5 inline-flex h-7 shrink-0 items-center justify-center rounded-r-full border border-border/75 border-l-border/55 bg-muted/45 px-1.5 text-muted-foreground transition-colors hover:border-border hover:bg-muted/85 hover:text-foreground"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="min-w-44 rounded-2xl p-1.5"
                >
                  <DropdownMenuItem onSelect={() => switchToPreviewMode(true)}>
                    <Eye className="h-4 w-4" />
                    <span>{t("renderedPreview")}</span>
                    {effectivePreviewShown && (
                      <Check className="ml-auto h-3.5 w-3.5 text-primary" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => switchToPreviewMode(false)}>
                    <Code className="h-4 w-4" />
                    <span>{t("viewSource")}</span>
                    {!isPreviewActive && !isInPlaceDiff && (
                      <Check className="ml-auto h-3.5 w-3.5 text-primary" />
                    )}
                  </DropdownMenuItem>
                  {panelControls?.wordWrap && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={panelControls.wordWrap.toggle}
                      >
                        <WrapText className="h-4 w-4" />
                        <span>{t("wordWrap")}</span>
                        {panelControls.wordWrap.on && (
                          <Check className="ml-auto h-3.5 w-3.5 text-primary" />
                        )}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        )}

        {/* Pill 3: [ 📄🔍 ] In-File Find */}
        {panelControls?.find && (
          <button
            type="button"
            onClick={panelControls.find.trigger}
            aria-pressed={panelControls.find.active}
            aria-label={t("findInFile")}
            title={t("findInFile")}
            className={cn(
              iconPillBtn,
              panelControls.find.active && pillBtnActive
            )}
          >
            <FileSearch className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Remote / Server Download Ticket Button */}
        {canDownload && (
          <button
            type="button"
            onClick={handleDownload}
            className={iconPillBtn}
            aria-label={tFileTree("download")}
            title={tFileTree("download")}
          >
            <Download className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Pill 4: [ <AppIcon> 打开 | ⌄ ] Split Pill (or standalone menu button) */}
        {primaryOpenTarget && hasMenu && (
          <button
            type="button"
            onClick={() =>
              handleLaunchExternalTarget(primaryOpenTarget.id, false)
            }
            aria-label={t("openWithApp", { app: primaryOpenTarget.label })}
            title={t("openWithApp", { app: primaryOpenTarget.label })}
            className={cn(pillBtn, "rounded-r-none border-r-0 pr-2")}
          >
            <ExternalAppIcon
              appId={primaryOpenTarget.id}
              className="h-3.5 w-3.5"
            />
            <span>{t("open")}</span>
          </button>
        )}
        {hasMenu && (
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) retryIfNeeded()
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("more")}
                title={t("more")}
                className={
                  primaryOpenTarget
                    ? "-ml-1.5 inline-flex h-7 shrink-0 items-center justify-center rounded-r-full border border-border/75 border-l-border/55 bg-muted/45 px-1.5 text-muted-foreground transition-colors hover:border-border hover:bg-muted/85 hover:text-foreground"
                    : iconPillBtn
                }
              >
                {primaryOpenTarget ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <EllipsisVertical className="h-3.5 w-3.5" />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-auto min-w-52 rounded-2xl p-1.5"
            >
              {canLaunchHostApps &&
                detectedEditors.map((app) => (
                  <DropdownMenuItem
                    key={app.id}
                    onSelect={() => handleLaunchExternalTarget(app.id, true)}
                  >
                    <ExternalAppIcon appId={app.id} />
                    <span>{app.label}</span>
                    {primaryOpenTarget?.id === app.id && (
                      <Check className="ml-auto h-3.5 w-3.5 text-primary" />
                    )}
                  </DropdownMenuItem>
                ))}

              {canOpenDefaultApp && (
                <DropdownMenuItem
                  onSelect={() =>
                    handleLaunchExternalTarget(DEFAULT_APP_TARGET_ID, true)
                  }
                >
                  <AppWindow className="h-4 w-4" />
                  <span>{t("defaultApp")}</span>
                  {primaryOpenTarget?.id === DEFAULT_APP_TARGET_ID && (
                    <Check className="ml-auto h-3.5 w-3.5 text-primary" />
                  )}
                </DropdownMenuItem>
              )}

              {canLaunchHostApps &&
                detectedTerminals.map((term) => (
                  <DropdownMenuItem
                    key={term.id}
                    onSelect={() => handleLaunchExternalTarget(term.id, false)}
                  >
                    <ExternalAppIcon appId={term.id} />
                    <span>{term.label}</span>
                  </DropdownMenuItem>
                ))}

              {canOpenBuiltinTerminal && (
                <DropdownMenuItem onSelect={handleOpenBuiltinTerminal}>
                  <SquareTerminal className="h-4 w-4" />
                  <span>{t("builtinTerminal")}</span>
                </DropdownMenuItem>
              )}

              {preview?.reload && (
                <DropdownMenuItem onSelect={preview.reload.run}>
                  <RotateCw />
                  {preview.reload.label}
                </DropdownMenuItem>
              )}

              {canOpenInBrowser && path && (
                <DropdownMenuItem
                  onSelect={() => {
                    void openLocalFile(path).catch((error) => {
                      toast.error(t("openExternalFailed"), {
                        description: toErrorMessage(error),
                      })
                    })
                  }}
                >
                  <ExternalLink />
                  {t("openInSystemBrowser")}
                </DropdownMenuItem>
              )}

              {preview?.switchEngine && (
                <DropdownMenuItem onSelect={preview.switchEngine.run}>
                  {preview.switchEngine.to === "guest" ? (
                    <AppWindow />
                  ) : (
                    <Frame />
                  )}
                  {preview.switchEngine.label}
                </DropdownMenuItem>
              )}

              {path && (
                <>
                  {(detectedEditors.length > 0 ||
                    detectedTerminals.length > 0 ||
                    canOpenDefaultApp ||
                    canOpenBuiltinTerminal ||
                    preview?.reload ||
                    preview?.switchEngine ||
                    canOpenInBrowser) && <DropdownMenuSeparator />}

                  {canRevealInFolder && (
                    <DropdownMenuItem
                      onSelect={() => {
                        void revealItemInDir(path).catch((error) => {
                          toast.error(t("openExternalFailed"), {
                            description: toErrorMessage(error),
                          })
                        })
                      }}
                    >
                      <FolderOpen className="h-4 w-4" />
                      <span>{t("revealInFolder")}</span>
                    </DropdownMenuItem>
                  )}

                  <DropdownMenuItem
                    onSelect={() => {
                      void copyTextFromMenu(path).then((ok) => {
                        toast[ok ? "success" : "error"](
                          tFileTree(
                            ok ? "toasts.pathCopied" : "toasts.copyPathFailed"
                          )
                        )
                      })
                    }}
                  >
                    <Copy />
                    {tFileTree("copyPath")}
                  </DropdownMenuItem>

                  {owningFolder && (
                    <DropdownMenuItem
                      onSelect={() => {
                        void copyTextFromMenu(owningFolder.relPath).then(
                          (ok) => {
                            toast[ok ? "success" : "error"](
                              tFileTree(
                                ok
                                  ? "toasts.pathCopied"
                                  : "toasts.copyPathFailed"
                              )
                            )
                          }
                        )
                      }}
                    >
                      <Copy />
                      {t("copyRelativePath")}
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Pill 5: [ 📁 ] Toggle / Reveal in File Tree */}
        {showFileTreePill && (
          <button
            type="button"
            onClick={handleToggleOrRevealFileTree}
            aria-pressed={fileTreeActive}
            aria-label={t("toggleFileTree")}
            title={t("toggleFileTree")}
            className={cn(iconPillBtn, fileTreeActive && pillBtnActive)}
          >
            <Folder className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
