import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  shellCall: vi.fn(),
  isDesktop: vi.fn(() => false),
  isRemoteDesktopMode: vi.fn(() => false),
  getActiveRemoteConnectionId: vi.fn<() => string | null>(() => null),
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: mocks.shellCall }),
  isDesktop: mocks.isDesktop,
  isRemoteDesktopMode: mocks.isRemoteDesktopMode,
  getActiveRemoteConnectionId: mocks.getActiveRemoteConnectionId,
  notifyRemoteDesktopUnauthorized: mocks.notifyRemoteDesktopUnauthorized,
}))

import { openSettingsWindow } from "@/lib/api"
import {
  closeSettingsModal,
  DEFAULT_SETTINGS_HREF,
  getSettingsModalState,
  hasSettingsModalHost,
  isSettingsModalOpen,
  navigateSettingsModal,
  normalizeSettingsAgentType,
  openSettingsModal,
  registerSettingsModalHost,
  resetSettingsModalForTests,
  resolveSettingsModalHref,
} from "@/lib/settings-modal"

describe("settings-modal helpers", () => {
  afterEach(() => {
    resetSettingsModalForTests()
    mocks.call.mockReset()
    mocks.shellCall.mockReset()
    mocks.isDesktop.mockReset()
    mocks.isDesktop.mockReturnValue(false)
    mocks.getActiveRemoteConnectionId.mockReset()
    mocks.getActiveRemoteConnectionId.mockReturnValue(null)
    vi.restoreAllMocks()
  })

  it("resolves all canonical sections, href variants, and fallbacks", () => {
    const cases: Array<[string | null | undefined, string]> = [
      [null, DEFAULT_SETTINGS_HREF],
      [undefined, DEFAULT_SETTINGS_HREF],
      ["", DEFAULT_SETTINGS_HREF],
      ["   ", DEFAULT_SETTINGS_HREF],
      ["unknown", DEFAULT_SETTINGS_HREF],
      ["appearance", "/settings/appearance"],
      ["general", "/settings/general"],
      ["collaboration", "/settings/collaboration"],
      ["agents", "/settings/agents"],
      ["model-providers", "/settings/model-providers"],
      ["quick-messages", "/settings/quick-messages"],
      ["browser", "/settings/browser"],
      ["computer-use", "/settings/computer-use"],
      ["shortcuts", "/settings/shortcuts"],
      ["version-control", "/settings/version-control"],
      ["chat-channels", "/settings/chat-channels"],
      ["remote-access", "/settings/remote-access"],
      ["web-service", "/settings/remote-access"],
      ["logs", "/settings/logs"],
      ["system", "/settings/system"],
      ["/settings/agents/?agent=codex#top", "/settings/agents"],
      ["/settings/system/index.html", "/settings/system"],
      ["/settings/shortcuts.html", "/settings/shortcuts"],
      ["/logs/", "/settings/logs"],
    ]

    for (const [input, expected] of cases) {
      expect(resolveSettingsModalHref(input)).toBe(expected)
    }
  })

  it("normalizes agent types strictly like the backend", () => {
    expect(normalizeSettingsAgentType("codex")).toBe("codex")
    expect(normalizeSettingsAgentType("  claude_code_2  ")).toBe(
      "claude_code_2"
    )
    expect(normalizeSettingsAgentType("")).toBeNull()
    expect(normalizeSettingsAgentType("   ")).toBeNull()
    expect(normalizeSettingsAgentType("Codex")).toBeNull()
    expect(normalizeSettingsAgentType("codex-cli")).toBeNull()
    expect(normalizeSettingsAgentType("custom:my-tool")).toBe("custom:my-tool")
    expect(normalizeSettingsAgentType("custom:../foo")).toBeNull()
    expect(normalizeSettingsAgentType("codex?x=1")).toBeNull()
  })

  it("ref-counts host registration and closes modal when last host unmounts", () => {
    const releaseA = registerSettingsModalHost()
    const releaseB = registerSettingsModalHost()
    expect(hasSettingsModalHost()).toBe(true)

    openSettingsModal({ section: "system" })
    expect(isSettingsModalOpen()).toBe(true)

    // StrictMode double-mount cleanup of one host must keep modal open.
    releaseA()
    expect(hasSettingsModalHost()).toBe(true)
    expect(isSettingsModalOpen()).toBe(true)

    // Removing the final host closes the modal.
    releaseB()
    expect(hasSettingsModalHost()).toBe(false)
    expect(isSettingsModalOpen()).toBe(false)
    expect(getSettingsModalState().agentType).toBeNull()
  })

  it("keeps the requested connection with its agent only", () => {
    openSettingsModal({ agentType: "codex", source: "codex@work" })
    expect(getSettingsModalState().source).toBe("codex@work")
    navigateSettingsModal("/settings/agents?agent=codex&source=codex%40home")
    expect(getSettingsModalState()).toMatchObject({
      source: "codex@home",
      requestId: 2,
    })
    navigateSettingsModal(
      "/settings/agents?agent=claude_code&source=codex%40home"
    )
    expect(getSettingsModalState().source).toBeNull()
    openSettingsModal({ agentType: "codex", source: "codex@work" })
    closeSettingsModal()
    expect(getSettingsModalState().source).toBeNull()
  })

  it("tracks open, preserve-on-reopen, agent navigation, and close state", () => {
    openSettingsModal()
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/appearance",
      agentType: null,
      source: null,
      requestId: 1,
    })

    navigateSettingsModal("/settings/version-control")
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/version-control",
      agentType: null,
      source: null,
      requestId: 1,
    })

    // Reopening without arguments preserves current tab and requestId.
    openSettingsModal()
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/version-control",
      agentType: null,
      source: null,
      requestId: 1,
    })

    // Passing agentType without section routes to Agents.
    openSettingsModal({ agentType: "codex" })
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/agents",
      agentType: "codex",
      source: null,
      requestId: 2,
    })

    // Navigating via href with ?agent= updates agentType and requestId.
    navigateSettingsModal("/settings/agents?agent=claude_code")
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/agents",
      agentType: "claude_code",
      source: null,
      requestId: 3,
    })

    // Navigating away clears stale agentType.
    navigateSettingsModal("/settings/system")
    expect(getSettingsModalState()).toEqual({
      open: true,
      href: "/settings/system",
      agentType: null,
      source: null,
      requestId: 3,
    })

    // Closing keeps requestId > 0 so dialog stays mounted for close animation.
    closeSettingsModal()
    expect(getSettingsModalState()).toEqual({
      open: false,
      href: "/settings/system",
      agentType: null,
      source: null,
      requestId: 3,
    })
  })
})

describe("openSettingsWindow integration", () => {
  beforeEach(() => {
    resetSettingsModalForTests()
    mocks.call.mockReset()
    mocks.shellCall.mockReset()
    mocks.isDesktop.mockReturnValue(false)
    mocks.getActiveRemoteConnectionId.mockReturnValue(null)
  })

  afterEach(() => {
    resetSettingsModalForTests()
    vi.restoreAllMocks()
  })

  it("opens the in-workspace modal on web when a host is registered", async () => {
    const release = registerSettingsModalHost()
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null)

    try {
      await openSettingsWindow("agents", { agentType: "codex" })
      expect(getSettingsModalState()).toEqual({
        open: true,
        href: "/settings/agents",
        agentType: "codex",
        source: null,
        requestId: 1,
      })
      expect(windowOpen).not.toHaveBeenCalled()
      expect(mocks.call).not.toHaveBeenCalled()
      expect(mocks.shellCall).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it("keeps desktop shell transport when isDesktop is true even with a host registered", async () => {
    const release = registerSettingsModalHost()
    mocks.isDesktop.mockReturnValue(true)
    mocks.shellCall.mockResolvedValue(undefined)

    try {
      await openSettingsWindow("appearance")
      expect(mocks.shellCall).toHaveBeenCalledWith(
        "open_settings_window",
        expect.objectContaining({ section: "appearance" })
      )
      expect(isSettingsModalOpen()).toBe(false)
    } finally {
      release()
    }
  })

  it("falls back to the web popup path when no modal host is registered", async () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null)

    await expect(openSettingsWindow("appearance")).rejects.toThrow(/Popup/)
    expect(windowOpen).toHaveBeenCalledWith("", "settings-appearance")
    expect(isSettingsModalOpen()).toBe(false)
  })
})
