import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { UpdateContextValue } from "@/components/providers/update-provider"
import type { AppUpdateState } from "@/lib/updater"

// Drive the component straight off the context value: the provider's own
// behaviour (checking, scheduling, seq guards) is covered in its test.
let ctx: UpdateContextValue | null = null
vi.mock("@/components/providers/update-provider", () => ({
  useAppUpdate: () => ctx,
}))

const openUrl = vi.fn()
vi.mock("@/lib/platform", () => ({ openUrl: (u: string) => openUrl(u) }))

// The local desktop app (true) or a server (false, the jsdom default).
let tauriUpdater = false
vi.mock("@/lib/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/updater")>()),
  usesTauriUpdater: () => tauriUpdater,
}))

// The popover pulls the markdown stack in lazily; keep the test off the ESM
// markdown pipeline (its rendering is the settings page's concern).
vi.mock("@/components/settings/release-notes", () => ({
  ReleaseNotes: ({
    notes,
    emptyLabel,
  }: {
    notes: string
    emptyLabel: string
  }) => <div data-testid="notes">{notes || emptyLabel}</div>,
}))

import { StatusBarUpdate } from "./status-bar-update"
import enMessages from "@/i18n/messages/en.json"

const startUpdate = vi.fn(async () => {})
const restart = vi.fn(async () => {})
const dismissAvailable = vi.fn()
const dismissUpstreamAvailable = vi.fn()

function makeCtx(overrides: Partial<UpdateContextValue>): UpdateContextValue {
  const state: AppUpdateState = overrides.state ?? { seq: 1, status: "idle" }
  return {
    state,
    isUpdating: state.status === "downloading" || state.status === "installing",
    restartCountdown: null,
    isRollingBack: false,
    isRestarting: false,
    hydrated: true,
    isBusy: false,
    available: null,
    currentVersion: "0.21.7",
    checking: false,
    checkError: null,
    lastCheckedAt: new Date("2026-07-24T10:00:00Z"),
    selfUpdateSupported: false,
    liveProgress: false,
    runtime: undefined,
    rollbackAvailable: false,
    rollbackBlocked: false,
    selfUpdateBlocker: null,
    canInstallInPlace: true,
    dismissedVersion: null,
    upstreamAvailable: null,
    dismissedUpstreamVersion: null,
    announcement: null,
    checkNow: vi.fn(async () => {}),
    dismissAvailable,
    dismissUpstreamAvailable,
    refreshLocalStatus: vi.fn(async () => {}),
    startUpdate,
    restart,
    rollback: vi.fn(async () => {}),
    ...overrides,
  }
}

function tree(autoOpen = false) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StatusBarUpdate autoOpen={autoOpen} />
    </NextIntlClientProvider>
  )
}

function renderWith(overrides: Partial<UpdateContextValue>, autoOpen = false) {
  ctx = makeCtx(overrides)
  return render(tree(autoOpen))
}

const RELEASE = { version: "0.21.9", body: "## Fixes", date: "2026-07-24" }

// What the server reports for an install directory it can't write.
const UNWRITABLE_BIN = {
  code: "permission_denied",
  message: "Update target is not writable: /usr/local/bin",
  detail: "Permission denied (os error 13)",
  i18n_key: "SystemSettings.updateErrors.permissionDenied",
  i18n_params: { path: "/usr/local/bin" },
}

beforeEach(() => {
  localStorage.clear()
  tauriUpdater = false
  startUpdate.mockClear()
  restart.mockClear()
  dismissAvailable.mockClear()
  dismissUpstreamAvailable.mockClear()
  openUrl.mockClear()
})

describe("StatusBarUpdate — trigger", () => {
  it("renders nothing when idle with no release on offer", () => {
    const { container } = renderWith({})
    expect(container).toBeEmptyDOMElement()
  })

  it("renders nothing outside a provider", () => {
    ctx = null
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StatusBarUpdate />
      </NextIntlClientProvider>
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("badges a newly available release", () => {
    renderWith({ available: RELEASE })
    expect(screen.getByRole("button", { name: /New v0\.21\.9/ })).toBeVisible()
  })

  it("keeps a dismissed release reachable as a muted, label-less icon", () => {
    // Hiding it outright would leave the settings page as the only way back to
    // a release waved away by mistake. The icon stops asking for attention
    // (no accent colour, no label) but still opens the panel.
    renderWith({ available: RELEASE, dismissedVersion: "0.21.9" })

    const trigger = screen.getByRole("button", { name: /New v0\.21\.9/ })
    expect(trigger).toBeVisible()
    // No visible label, and not accented.
    expect(trigger.textContent).toBe("")
    expect(trigger.className).not.toContain("text-primary")
  })

  it("accents the badge with its label while the release is undismissed", () => {
    renderWith({ available: RELEASE })
    const trigger = screen.getByRole("button", { name: /New v0\.21\.9/ })
    expect(trigger.textContent).toContain("New v0.21.9")
    expect(trigger.className).toContain("text-primary")
  })

  it("still shows a dismissed release once its download is staged", () => {
    // Dismissing hides the invitation, not an update the user then chose to
    // install — that one still needs its restart prompt.
    renderWith({
      available: RELEASE,
      dismissedVersion: "0.21.9",
      state: { seq: 4, status: "ready_to_restart", version: "0.21.9" },
    })
    expect(
      screen.getByRole("button", { name: /Restart to update/ })
    ).toBeVisible()
  })

  it("shows download percent while downloading", () => {
    renderWith({
      state: { seq: 2, status: "downloading", downloaded: 50, total: 200 },
    })
    expect(screen.getByRole("button", { name: /25%/ })).toBeVisible()
  })

  it("shows the restart countdown while relaunching", () => {
    renderWith({
      state: { seq: 6, status: "restarting" },
      restartCountdown: 3,
    })
    expect(
      screen.getByRole("button", { name: /Restarting in 3s/ })
    ).toBeVisible()
  })
})

describe("StatusBarUpdate — popover", () => {
  it("shows the version delta, notes and starts the in-place update", async () => {
    renderWith({ available: RELEASE })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    expect(await screen.findByText("Update available")).toBeVisible()
    expect(screen.getByText("v0.21.7 → v0.21.9")).toBeVisible()
    await waitFor(() =>
      expect(screen.getByTestId("notes").textContent).toBe("## Fixes")
    )

    fireEvent.click(
      screen.getByRole("button", { name: /Upgrade to v0\.21\.9/ })
    )
    expect(startUpdate).toHaveBeenCalledTimes(1)
  })

  it("links to the release page when this client can't install in place", async () => {
    // Older remote server: driving the detached flow against it would hang on
    // its legacy blocking endpoint.
    renderWith({ available: RELEASE, canInstallInPlace: false })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    const link = await screen.findByRole("button", {
      name: /View v0\.21\.9 release/,
    })
    fireEvent.click(link)
    expect(openUrl).toHaveBeenCalledWith(
      "https://github.com/BillZhucn/codeg/releases/latest"
    )
    expect(startUpdate).not.toHaveBeenCalled()
  })

  it("offers direct GitHub download and release link for fork releases", async () => {
    renderWith({
      currentVersion: "0.54.2",
      available: {
        version: "0.54.3",
        body: "## Fork changelog",
        date: "2026-12-12",
        downloadUrl:
          "https://github.com/BillZhucn/codeg/releases/download/v0.54.3/codeg_0.54.3_x64-setup.exe",
        htmlUrl: "https://github.com/BillZhucn/codeg/releases/tag/v0.54.3",
      },
      canInstallInPlace: false,
    })
    fireEvent.click(screen.getByRole("button", { name: /Update v0\.54\.3/ }))

    expect(
      await screen.findByText("Fork update ready to download")
    ).toBeVisible()
    fireEvent.click(
      screen.getByRole("button", { name: /Download v0\.54\.3 from GitHub/ })
    )
    expect(openUrl).toHaveBeenCalledWith(
      "https://github.com/BillZhucn/codeg/releases/download/v0.54.3/codeg_0.54.3_x64-setup.exe"
    )

    fireEvent.click(screen.getByRole("button", { name: "GitHub Release" }))
    expect(openUrl).toHaveBeenCalledWith(
      "https://github.com/BillZhucn/codeg/releases/tag/v0.54.3"
    )
    expect(startUpdate).not.toHaveBeenCalled()
  })

  it("offers one-click in-place upgrade for signed fork releases when canInstallInPlace is true", async () => {
    tauriUpdater = true
    renderWith({
      currentVersion: "0.54.5",
      available: {
        version: "0.54.6",
        body: "## 中文更新说明",
        date: "2026-12-14",
        downloadUrl:
          "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe",
        htmlUrl: "https://github.com/BillZhucn/codeg/releases/tag/v0.54.6",
        inPlaceSupported: true,
      },
      canInstallInPlace: true,
    })
    fireEvent.click(screen.getByRole("button", { name: /Update v0\.54\.6/ }))

    expect(await screen.findByText("Update available")).toBeVisible()
    const upgradeBtn = screen.getByRole("button", {
      name: /Upgrade to v0\.54\.6/,
    })
    expect(upgradeBtn).toBeVisible()
    expect(
      screen.queryByRole("button", { name: /Download v0\.54\.6 from GitHub/ })
    ).toBeNull()

    fireEvent.click(upgradeBtn)
    expect(startUpdate).toHaveBeenCalledTimes(1)
    expect(openUrl).not.toHaveBeenCalled()
  })

  it("renders upstream release notice pill with changelog and dismiss", async () => {
    renderWith({
      upstreamAvailable: {
        version: "0.55.0",
        baseVersion: "0.54.0",
        body: "## Upstream notes",
        date: "2026-12-12",
        htmlUrl: "https://github.com/spacering-net/codeg/releases/tag/v0.55.0",
      },
    })

    const upstreamTrigger = screen.getByRole("button", {
      name: /Upstream v0\.55\.0/,
    })
    expect(upstreamTrigger).toBeVisible()
    fireEvent.click(upstreamTrigger)

    expect(
      await screen.findByText("Upstream Codeg release available")
    ).toBeVisible()
    expect(screen.getByText("v0.54.0 → v0.55.0")).toBeVisible()
    await waitFor(() =>
      expect(screen.getByTestId("notes").textContent).toBe("## Upstream notes")
    )

    fireEvent.click(
      screen.getByRole("button", { name: /View upstream v0\.55\.0/ })
    )
    expect(openUrl).toHaveBeenCalledWith(
      "https://github.com/spacering-net/codeg/releases/tag/v0.55.0"
    )

    fireEvent.click(screen.getByRole("button", { name: "Later" }))
    expect(dismissUpstreamAvailable).toHaveBeenCalledTimes(1)
  })

  it("mutes a dismissed upstream notice while keeping the popover accessible", () => {
    renderWith({
      upstreamAvailable: {
        version: "0.55.0",
        baseVersion: "0.54.0",
        body: "notes",
        date: null,
        htmlUrl: "https://github.com/spacering-net/codeg/releases/tag/v0.55.0",
      },
      dismissedUpstreamVersion: "0.55.0",
    })

    const trigger = screen.getByRole("button", { name: /Upstream v0\.55\.0/ })
    expect(trigger).toBeVisible()
    expect(trigger.textContent).toBe("")
  })

  it("relaunches from the staged-update prompt", async () => {
    renderWith({
      available: RELEASE,
      state: { seq: 4, status: "ready_to_restart", version: "0.21.9" },
    })
    fireEvent.click(screen.getByRole("button", { name: /Restart to update/ }))

    // Trigger and popover action share the label, so wait for the second one
    // to appear and click that.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Restart to update/ })
      ).toHaveLength(2)
    )
    const actions = screen.getAllByRole("button", { name: /Restart to update/ })
    fireEvent.click(actions[actions.length - 1])
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it("waits for a restarting server to come back", async () => {
    renderWith({ state: { seq: 6, status: "restarting" }, restartCountdown: 0 })
    fireEvent.click(screen.getByRole("button", { name: /Restarting/ }))
    expect(
      await screen.findByText("Waiting for the server to come back...")
    ).toBeVisible()
  })

  it("has no server to wait for while the desktop app restarts", async () => {
    // On Windows the installer runs at the restart, so the app spends a few
    // seconds here.
    tauriUpdater = true
    renderWith({ state: { seq: 6, status: "restarting" }, isRestarting: true })
    fireEvent.click(screen.getByRole("button", { name: /Restarting/ }))
    expect(await screen.findAllByText("Restarting...")).toHaveLength(2)
    expect(
      screen.queryByText("Waiting for the server to come back...")
    ).not.toBeInTheDocument()
  })

  it("still offers the upgrade after a dismissal, without the Later button", async () => {
    // The muted icon must not be a dead end: the action survives, only the
    // nagging goes away — and "Later" is pointless once already dismissed.
    renderWith({ available: RELEASE, dismissedVersion: "0.21.9" })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    expect(
      await screen.findByRole("button", { name: /Upgrade to v0\.21\.9/ })
    ).toBeVisible()
    expect(screen.getByText("Update available")).toBeVisible()
    expect(screen.queryByRole("button", { name: "Later" })).toBeNull()
  })

  it("dismisses the release and closes", async () => {
    renderWith({ available: RELEASE })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    fireEvent.click(await screen.findByRole("button", { name: "Later" }))
    expect(dismissAvailable).toHaveBeenCalledTimes(1)
  })

  it("explains a failed install and offers a retry", async () => {
    renderWith({
      available: RELEASE,
      state: {
        seq: 7,
        status: "error",
        error: "error sending request for url",
      },
    })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    expect(await screen.findByText(/Check your network or proxy/)).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(startUpdate).toHaveBeenCalled()
  })

  it("offers the release page, and says why, when the server can't install in place", async () => {
    // A root-owned install run by an unprivileged service: the server reports
    // it up front, so the popover must not offer an upgrade certain to fail.
    renderWith({
      available: RELEASE,
      selfUpdateBlocker: UNWRITABLE_BIN,
      canInstallInPlace: false,
    })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    expect(
      await screen.findByText(
        "Cannot write to /usr/local/bin, so updates can't be installed in place. Update manually with administrator privileges or check installation permissions."
      )
    ).toBeVisible()
    expect(
      screen.getByRole("button", { name: /View v0\.21\.9 release/ })
    ).toBeVisible()
    expect(screen.queryByRole("button", { name: /Upgrade to/ })).toBeNull()
  })

  it("names the directory once when the failed install hit that wall", async () => {
    renderWith({
      available: RELEASE,
      state: {
        seq: 7,
        status: "error",
        error: UNWRITABLE_BIN.message,
        errorInfo: UNWRITABLE_BIN,
      },
      selfUpdateBlocker: UNWRITABLE_BIN,
      canInstallInPlace: false,
    })
    fireEvent.click(screen.getByRole("button", { name: /New v0\.21\.9/ }))

    expect(
      await screen.findByText(
        /^Update error: Cannot write to \/usr\/local\/bin/
      )
    ).toBeVisible()
    // Not repeated as a separate hint, and no retry that would fail again.
    expect(
      screen.getAllByText(/Cannot write to \/usr\/local\/bin/)
    ).toHaveLength(1)
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(
      screen.getByRole("button", { name: /View v0\.21\.9 release/ })
    ).toBeVisible()
  })

  it("reports transferred bytes while downloading", async () => {
    renderWith({
      state: {
        seq: 2,
        status: "downloading",
        downloaded: 1024 * 1024,
        total: 4 * 1024 * 1024,
      },
    })
    fireEvent.click(screen.getByRole("button", { name: /25%/ }))
    expect(await screen.findByText("1.0 MB / 4.0 MB")).toBeVisible()
  })
})

describe("StatusBarUpdate — background announcement", () => {
  const announce = (version: string, seq: number) => ({ version, seq })

  it("pops the popover open when a background check finds a release", async () => {
    const { rerender } = renderWith({ available: RELEASE }, true)
    expect(screen.queryByText("Update available")).toBeNull()

    ctx = makeCtx({ available: RELEASE, announcement: announce("0.21.9", 1) })
    rerender(tree(true))
    expect(await screen.findByText("Update available")).toBeVisible()
    expect(
      screen.getByRole("button", { name: /Upgrade to v0\.21\.9/ })
    ).toBeVisible()
    // Shown, so no later poll, reload or sibling window pops it again.
    expect(localStorage.getItem("codeg.updateCheck.announcedVersion")).toBe(
      "0.21.9"
    )
  })

  it("leaves focus where it was when it pops open", async () => {
    ctx = makeCtx({ available: RELEASE })
    const { rerender } = render(
      <>
        <input aria-label="composer" />
        {tree(true)}
      </>
    )
    const composer = screen.getByRole("textbox", { name: "composer" })
    composer.focus()

    ctx = makeCtx({ available: RELEASE, announcement: announce("0.21.9", 1) })
    rerender(
      <>
        <input aria-label="composer" />
        {tree(true)}
      </>
    )
    expect(await screen.findByText("Update available")).toBeVisible()
    expect(composer).toHaveFocus()
  })

  it("doesn't re-pop an announcement made before it mounted", () => {
    // A status bar remounting (switching views) must not replay it.
    renderWith(
      { available: RELEASE, announcement: announce("0.21.9", 1) },
      true
    )
    expect(screen.queryByText("Update available")).toBeNull()
  })

  it("stays closed without autoOpen (the mobile settings tab)", () => {
    const { rerender } = renderWith({ available: RELEASE })
    ctx = makeCtx({ available: RELEASE, announcement: announce("0.21.9", 1) })
    rerender(tree(false))
    expect(screen.queryByText("Update available")).toBeNull()
    // Not shown, so a workspace status bar still gets to announce it.
    expect(
      localStorage.getItem("codeg.updateCheck.announcedVersion")
    ).toBeNull()
  })

  it("stays closed for a release the user already dismissed", () => {
    const { rerender } = renderWith(
      { available: RELEASE, dismissedVersion: "0.21.9" },
      true
    )
    ctx = makeCtx({
      available: RELEASE,
      dismissedVersion: "0.21.9",
      announcement: announce("0.21.9", 1),
    })
    rerender(tree(true))
    expect(screen.queryByText("Update available")).toBeNull()
  })
})
