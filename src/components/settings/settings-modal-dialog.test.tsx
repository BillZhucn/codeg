import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const runtime = vi.hoisted(() => ({
  desktop: false,
  mobile: false,
  remoteAccessUi: true,
  relayEmbedded: false,
  routerPush: vi.fn(),
  shellCall: vi.fn(async () => undefined),
  transportCall: vi.fn(async () => ({ path: "/settings/appearance" })),
}))

vi.mock("@/lib/transport", () => ({
  isDesktop: () => runtime.desktop,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
  getShellTransport: () => ({ call: runtime.shellCall }),
  getTransport: () => ({ call: runtime.transportCall }),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => runtime.mobile,
}))

vi.mock("@/lib/remote-access/use-remote-access", () => ({
  hasRemoteAccessUi: () => runtime.remoteAccessUi,
}))

vi.mock("@/lib/relay/embedded", () => ({
  isRelayEmbedded: () => runtime.relayEmbedded,
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: runtime.routerPush }),
  usePathname: () => "/workspace",
}))

vi.mock("./appearance-settings", () => ({
  AppearanceSettings: () => <div>Stub: Appearance</div>,
}))
vi.mock("./general-settings", () => ({
  GeneralSettings: () => <div>Stub: General</div>,
}))
vi.mock("./collaboration-settings", () => ({
  CollaborationSettings: () => <div>Stub: Collaboration</div>,
}))
vi.mock("./agents/page/agent-settings-page", () => ({
  AcpAgentSettings: ({
    requestedAgentType,
    requestedAgentRequestId,
  }: {
    requestedAgentType?: string | null
    requestedAgentRequestId?: number
  }) => (
    <div>
      Stub: Agents ({requestedAgentType ?? "none"} #{requestedAgentRequestId})
    </div>
  ),
}))
vi.mock("./model-provider-settings", () => ({
  ModelProviderSettings: () => <div>Stub: Model Providers</div>,
}))
vi.mock("./quick-messages-settings", () => ({
  QuickMessagesSettings: () => <div>Stub: Quick Messages</div>,
}))
vi.mock("./browser-settings", () => ({
  BrowserSettings: () => <div>Stub: Browser</div>,
}))
vi.mock("./computer-use-settings", () => ({
  ComputerUseSettings: () => <div>Stub: Computer Use</div>,
}))
vi.mock("./shortcut-settings", () => ({
  ShortcutSettings: () => <div>Stub: Shortcuts</div>,
}))
vi.mock("./version-control-settings", () => ({
  VersionControlSettings: () => <div>Stub: Version Control</div>,
}))
vi.mock("./chat-channel-settings", () => ({
  ChatChannelSettings: () => <div>Stub: Chat Channels</div>,
}))
vi.mock("./remote-access/remote-access-settings", async () => {
  const { useSettingsNavigate } =
    await import("./remote-access/settings-navigation")
  return {
    RemoteAccessSettings: () => {
      const navigate = useSettingsNavigate()
      return (
        <div>
          <span>Stub: Remote Access</span>
          <button type="button" onClick={() => navigate("/settings/system")}>
            Go to System
          </button>
        </div>
      )
    },
  }
})
vi.mock("./voice/voice-settings", () => ({
  VoiceSettingsPage: () => <div>Stub: Voice</div>,
}))
vi.mock("./logs-settings", () => ({
  LogsSettings: () => <div>Stub: Logs</div>,
}))
vi.mock("./system-network-settings", () => ({
  SystemNetworkSettings: () => <div>Stub: System</div>,
}))

import { openSettingsWindow } from "@/lib/api"
import { setShortcutRecorderArmed } from "@/lib/keyboard-shortcuts"
import {
  getSettingsModalState,
  hasSettingsModalHost,
  isSettingsModalOpen,
  resetSettingsModalForTests,
} from "@/lib/settings-modal"
import { SETTINGS_MODAL_PAGE_HREFS } from "./settings-modal-dialog"
import { SettingsModalHost } from "./settings-modal-host"
import { settingsNavItemsFor } from "./settings-shell"

const MESSAGES = {
  SettingsShell: {
    title: "Settings",
    preferences: "Preferences",
    nav: {
      general: "General",
      appearance: "Appearance",
      agents: "Agents",
      model_providers: "Model Providers",
      collaboration: "Collaboration",
      browser: "Browser Use",
      computer_use: "Computer Use",
      quick_messages: "Quick Messages",
      voice: "Voice",
      shortcuts: "Shortcuts",
      version_control: "Version Control",
      chat_channels: "Chat Channels",
      remote_access: "Remote access",
      logs: "Runtime Logs",
      system: "System",
    },
  },
  SettingsPages: {
    agentsLoading: "Loading agent settings...",
  },
  Folder: {
    windowControls: {
      close: "Close",
    },
  },
}

function renderHost() {
  return render(
    <NextIntlClientProvider locale="en" messages={MESSAGES}>
      <SettingsModalHost />
    </NextIntlClientProvider>
  )
}

describe("SettingsModalHost and SettingsModalDialog", () => {
  beforeEach(() => {
    runtime.desktop = false
    runtime.mobile = false
    runtime.remoteAccessUi = true
    runtime.relayEmbedded = false
    runtime.routerPush.mockReset()
    runtime.shellCall.mockReset()
    runtime.transportCall.mockReset()
    setShortcutRecorderArmed(false)
    resetSettingsModalForTests()
  })

  afterEach(() => {
    setShortcutRecorderArmed(false)
    resetSettingsModalForTests()
    vi.restoreAllMocks()
  })

  it("registers a page loader for every SettingsShell nav item", () => {
    const hrefSet = new Set<string>(SETTINGS_MODAL_PAGE_HREFS)
    for (const item of settingsNavItemsFor({ remoteAccess: true })) {
      expect(hrefSet.has(item.href)).toBe(true)
    }
  })

  it("does not register a modal host on desktop", () => {
    runtime.desktop = true
    renderHost()
    expect(hasSettingsModalHost()).toBe(false)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("opens, switches sections, forwards agentType, handles internal navigation, and closes on web", async () => {
    renderHost()
    expect(hasSettingsModalHost()).toBe(true)

    await act(async () => {
      await openSettingsWindow("version-control")
    })

    expect(await screen.findByText("Stub: Version Control")).toBeInTheDocument()

    await act(async () => {
      await openSettingsWindow("agents", { agentType: "codex" })
    })

    expect(
      await screen.findByText("Stub: Agents (codex #2)")
    ).toBeInTheDocument()

    // Clicking sidebar switches section and clears agentType.
    fireEvent.click(screen.getByRole("button", { name: "Remote access" }))
    expect(await screen.findByText("Stub: Remote Access")).toBeInTheDocument()
    expect(getSettingsModalState().agentType).toBeNull()

    // In-page navigation via useSettingsNavigate stays inside the modal.
    fireEvent.click(screen.getByRole("button", { name: "Go to System" }))
    expect(await screen.findByText("Stub: System")).toBeInTheDocument()
    expect(runtime.routerPush).not.toHaveBeenCalled()

    // Close button closes the modal.
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    await waitFor(() => {
      expect(isSettingsModalOpen()).toBe(false)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })
  })

  it("dismisses mobile inline nav on first Escape, then closes modal on second Escape", async () => {
    runtime.mobile = true
    renderHost()

    await act(async () => {
      await openSettingsWindow("appearance")
    })

    expect(await screen.findByText("Stub: Appearance")).toBeInTheDocument()

    const menuButton = screen.getByRole("button", { name: "Preferences" })
    fireEvent.click(menuButton)
    expect(menuButton).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("button", { name: "General" })).toBeInTheDocument()

    // First Escape closes only the inline mobile nav sheet.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => {
      expect(menuButton).toHaveAttribute("aria-expanded", "false")
    })
    expect(isSettingsModalOpen()).toBe(true)

    // Second Escape closes the Settings modal itself.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => {
      expect(isSettingsModalOpen()).toBe(false)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })
  })

  it("blocks Escape from closing the modal while shortcut recorder is armed", async () => {
    renderHost()

    await act(async () => {
      await openSettingsWindow("shortcuts")
    })

    expect(await screen.findByText("Stub: Shortcuts")).toBeInTheDocument()

    setShortcutRecorderArmed(true)
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })

    expect(isSettingsModalOpen()).toBe(true)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })
})
