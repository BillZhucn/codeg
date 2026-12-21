/**
 * Local Claude Code CLI reuse & auto-update card inside Claude Code's
 * Environment Variables group.
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpDetectAgentLocalVersion,
  acpGetAgentStatus,
  acpInspectClaudeLocalCli,
  acpListAgents,
  acpPreflight,
  acpUpdateAgentEnv,
  acpUpdateClaudeLocalCli,
  listModelProviders,
} from "@/lib/api"
import type { AcpAgentInfo, ClaudeLocalCliStatus } from "@/lib/types"

import {
  AcpAgentSettings,
  buildAcpAdapterCheck,
  claudeLocalCliEnabled,
  claudeLocalCliPath,
  setClaudeLocalCliExecutable,
} from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("next/navigation", () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  subscribe: vi.fn(async () => () => {}),
}))
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}))

const DETECTED_PATH = "C:\\Users\\alice\\.local\\bin\\claude.exe"

function claudeAgent(overrides: Partial<AcpAgentInfo> = {}): AcpAgentInfo {
  return {
    agent_type: "claude_code",
    skills_capable: true,
    registry_id: "claude-acp",
    registry_version: "0.118.1",
    supports_custom_version: true,
    name: "Claude Code",
    description: "ACP wrapper for Anthropic's Claude",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: true,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: "0.119.0",
    host_tools_agent_mode: false,
    env: {},
    config_json: "{}",
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
    ...overrides,
  }
}

function cliStatus(
  overrides: Partial<ClaudeLocalCliStatus> = {}
): ClaudeLocalCliStatus {
  return {
    detectedPath: DETECTED_PATH,
    configuredPath: null,
    configOrigin: "none",
    effectivePath: DETECTED_PATH,
    source: "detected",
    installedVersion: "2.1.353",
    latestVersion: "2.1.354",
    updateAvailable: true,
    minSupportedVersion: "2.1.327",
    meetsMinVersion: true,
    installKind: "native",
    ...overrides,
  }
}

async function openClaudePanel(agent: AcpAgentInfo = claudeAgent()) {
  vi.mocked(acpListAgents).mockResolvedValue([agent])
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByText("Use local Claude Code CLI")
}

describe("Claude local CLI env helpers", () => {
  it("reads CLAUDE_CODE_EXECUTABLE case-insensitively", () => {
    expect(claudeLocalCliPath("")).toBe("")
    expect(claudeLocalCliEnabled("FOO=bar")).toBe(false)
    expect(claudeLocalCliPath(`claude_code_executable=${DETECTED_PATH}`)).toBe(
      DETECTED_PATH
    )
    expect(
      claudeLocalCliEnabled(`CLAUDE_CODE_EXECUTABLE= ${DETECTED_PATH} `)
    ).toBe(true)
  })

  it("sets canonical key, removes case-variant duplicates, and keeps unrelated lines", () => {
    const raw = [
      "# user comment",
      "FOO=bar",
      "claude_code_executable=C:\\old\\claude.exe",
      "CLAUDE_CODE_THINKING_DISPLAY=summarized",
      "",
    ].join("\n")

    const updated = setClaudeLocalCliExecutable(raw, DETECTED_PATH)
    expect(updated).toBe(
      [
        "# user comment",
        "FOO=bar",
        "CLAUDE_CODE_THINKING_DISPLAY=summarized",
        `CLAUDE_CODE_EXECUTABLE=${DETECTED_PATH}`,
        "",
      ].join("\n")
    )

    const cleared = setClaudeLocalCliExecutable(updated, undefined)
    expect(cleared).toBe(
      [
        "# user comment",
        "FOO=bar",
        "CLAUDE_CODE_THINKING_DISPLAY=summarized",
        "",
      ].join("\n")
    )
  })
})

describe("buildAcpAdapterCheck with local Claude CLI", () => {
  it("explains forwarding when local Claude CLI override is active", () => {
    const check = buildAcpAdapterCheck(
      {
        adapter_package: "@agentclientprotocol/claude-agent-acp@0.118.1",
        adapter_cmd: "claude-agent-acp",
        adapter_installed: true,
        native_cmd: "claude",
        native_label: "Claude Code CLI",
        native_path: DETECTED_PATH,
        native_required: false,
        shared_config_dir: "~/.claude",
        docs_url: "https://docs.codeg.app",
      },
      { usesLocalCli: true, localCliPath: DETECTED_PATH }
    )
    expect(check?.status).toBe("pass")
    expect(check?.message).toContain("forwards to your local claude")
    expect(check?.message).toContain(DETECTED_PATH)
  })
})

describe("AcpAgentSettings — local Claude Code CLI reuse & updates", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(listModelProviders).mockResolvedValue([])
    vi.mocked(acpUpdateAgentEnv).mockResolvedValue(0)
    vi.mocked(acpInspectClaudeLocalCli).mockResolvedValue(cliStatus())
    vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue("0.119.0")
    vi.mocked(acpGetAgentStatus).mockResolvedValue({
      agent_type: "claude_code",
      available: true,
      enabled: true,
      installed_version: "0.119.0",
      is_acp_adapter: true,
    })
    vi.mocked(acpPreflight).mockResolvedValue({
      agent_type: "claude_code",
      agent_name: "Claude Code",
      passed: true,
      checks: [],
      adapter: {
        adapter_package: "@agentclientprotocol/claude-agent-acp@0.118.1",
        adapter_cmd: "claude-agent-acp",
        adapter_installed: true,
        native_cmd: "claude",
        native_label: "Claude Code CLI",
        native_path: DETECTED_PATH,
        native_required: false,
        shared_config_dir: "~/.claude",
        docs_url: "https://docs.codeg.app",
      },
    })
  })

  it("auto-inspects local CLI once on visit and toggles CLAUDE_CODE_EXECUTABLE in env draft", async () => {
    const user = userEvent.setup()
    await openClaudePanel()

    await waitFor(() =>
      expect(acpInspectClaudeLocalCli).toHaveBeenCalledWith(true)
    )
    expect(acpInspectClaudeLocalCli).toHaveBeenCalledTimes(1)
    expect(await screen.findByText("Local CLI v2.1.353")).toBeVisible()
    expect(screen.getByText("Update available: v2.1.354")).toBeVisible()

    const toggle = screen.getByRole("switch", {
      name: "Use local Claude Code CLI",
    })
    expect(toggle).not.toBeChecked()

    await user.click(toggle)
    expect(toggle).toBeChecked()
    const pathInput = screen.getByLabelText(
      "Executable path (CLAUDE_CODE_EXECUTABLE)"
    )
    expect(pathInput).toHaveValue(DETECTED_PATH)

    // Clearing the path keeps the input mounted and typing spaces is preserved.
    const spacedPath = "C:\\Program Files\\Claude Code\\claude.exe"
    await user.clear(pathInput)
    expect(pathInput).toBeVisible()
    expect(pathInput).toHaveValue("")
    await user.type(pathInput, spacedPath)
    expect(pathInput).toHaveValue(spacedPath)

    await user.click(
      screen.getByRole("button", { name: "Save environment variables" })
    )
    await waitFor(() =>
      expect(acpUpdateAgentEnv).toHaveBeenCalledWith("claude_code", {
        enabled: true,
        env: expect.objectContaining({
          CLAUDE_CODE_EXECUTABLE: spacedPath,
        }),
        binding: null,
      })
    )
    await waitFor(() =>
      expect(acpInspectClaudeLocalCli).toHaveBeenCalledTimes(2)
    )

    await user.click(toggle)
    expect(toggle).not.toBeChecked()
    await user.click(
      screen.getByRole("button", { name: "Save environment variables" })
    )
    await waitFor(() =>
      expect(acpUpdateAgentEnv).toHaveBeenLastCalledWith("claude_code", {
        enabled: true,
        env: expect.not.objectContaining({
          CLAUDE_CODE_EXECUTABLE: expect.anything(),
        }),
        binding: null,
      })
    )
    await waitFor(() =>
      expect(acpInspectClaudeLocalCli).toHaveBeenCalledTimes(3)
    )
  })

  it("surfaces minimum version warning, up-to-date state, refresh, and update actions", async () => {
    const user = userEvent.setup()
    vi.mocked(acpInspectClaudeLocalCli).mockResolvedValueOnce(
      cliStatus({
        installedVersion: "2.1.320",
        meetsMinVersion: false,
        latestVersion: "2.1.354",
        updateAvailable: true,
      })
    )
    vi.mocked(acpUpdateClaudeLocalCli).mockResolvedValueOnce(
      cliStatus({
        installedVersion: "2.1.354",
        meetsMinVersion: true,
        latestVersion: "2.1.354",
        updateAvailable: false,
      })
    )

    await openClaudePanel(
      claudeAgent({
        env: { CLAUDE_CODE_EXECUTABLE: DETECTED_PATH },
      })
    )

    expect(
      await screen.findByText(/Requires Claude Code v2\.1\.327 or newer/)
    ).toBeVisible()

    await user.click(
      screen.getByRole("button", { name: "Update local CLI (v2.1.354)" })
    )
    await waitFor(() =>
      expect(acpUpdateClaudeLocalCli).toHaveBeenCalledTimes(1)
    )
    expect(await screen.findByText("Local CLI v2.1.354")).toBeVisible()
    expect(screen.getByText("Up to date (v2.1.354)")).toBeVisible()

    vi.mocked(acpInspectClaudeLocalCli).mockResolvedValueOnce(
      cliStatus({
        installedVersion: "2.1.354",
        latestVersion: "2.1.355",
        updateAvailable: true,
      })
    )
    const checkButton = screen.getByRole("button", { name: "Check updates" })
    await waitFor(() => expect(checkButton).toBeEnabled())
    await user.click(checkButton)
    await waitFor(() =>
      expect(acpInspectClaudeLocalCli).toHaveBeenCalledTimes(2)
    )
    expect(await screen.findByText("Update available: v2.1.355")).toBeVisible()
  })
})
