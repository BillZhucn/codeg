import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openProjectBootWindow: vi.fn(() => Promise.resolve()),
  openPetWindow: vi.fn(() => Promise.resolve()),
  openLocalWorkspace: vi.fn(() => Promise.resolve()),
  openRemoteWorkspace: vi.fn(() => Promise.resolve()),
  listRemoteWorkspaceConnections: vi.fn(() => Promise.resolve([])),
  setRoute: vi.fn(),
  openConversations: vi.fn(),
  openBrowserTab: vi.fn(() => "browser:new"),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.invoke }),
}))

vi.mock("@/lib/platform", () => ({
  isDesktop: () => true,
  isRemoteDesktopWindow: () => false,
}))

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

vi.mock("@/lib/api", () => ({
  openProjectBootWindow: mocks.openProjectBootWindow,
}))

vi.mock("@/lib/pet/api", () => ({ openPetWindow: mocks.openPetWindow }))

vi.mock("@/lib/remote-workspace", () => ({
  listRemoteWorkspaceConnections: mocks.listRemoteWorkspaceConnections,
  openLocalWorkspace: mocks.openLocalWorkspace,
  openRemoteWorkspace: mocks.openRemoteWorkspace,
}))

vi.mock("@/contexts/automations-view-context", () => ({
  useAutomationsView: () => ({ unseenFailures: 0 }),
}))

vi.mock("@/contexts/tasks-view-context", () => ({
  useTasksView: () => ({ attentionCount: 0 }),
}))

vi.mock("@/contexts/harness-view-context", () => ({
  useHarnessView: () => ({ updatesCount: 0 }),
}))

vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: "conversations",
    setRoute: mocks.setRoute,
    openConversations: mocks.openConversations,
  }),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => ({
    openBrowserTab: mocks.openBrowserTab,
  }),
}))

vi.mock("@/lib/browser/use-browser-capabilities", () => ({
  useBrowserCapabilities: () => ({ available: true }),
}))

vi.mock("@/components/harness/harness-updates-badge", () => ({
  HarnessUpdatesBadge: () => null,
}))

vi.mock("@/components/extensions/nav-rows", () => ({
  ExtensionQuickActionRows: () => null,
}))

vi.mock("./clone-dialog", () => ({
  CloneDialog: () => null,
}))

vi.mock("./workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: () => null,
}))

vi.mock("./remote-workspace-manage-dialog", () => ({
  RemoteWorkspaceManageDialog: () => null,
}))

vi.mock("@/components/model-fingerprint/model-fingerprint-dialog", () => ({
  ModelFingerprintDialog: () => null,
}))

import enMessages from "@/i18n/messages/en.json"
import { StatusBarQuickActions } from "./status-bar-quick-actions"

describe("StatusBarQuickActions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("opens the quick actions menu without triggering any SRN account calls", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StatusBarQuickActions />
      </NextIntlClientProvider>
    )

    const trigger = screen.getByRole("button", { name: "Quick actions" })
    expect(trigger).toHaveAttribute("data-compact", "false")
    expect(mocks.invoke).not.toHaveBeenCalled()

    await user.click(trigger)

    expect(
      await screen.findByRole("menuitem", { name: "Personal agent" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("menuitem", { name: "Open project" })
    ).toBeInTheDocument()
    expect(screen.queryByText(/SpaceRing/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Sign in/i)).not.toBeInTheDocument()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
