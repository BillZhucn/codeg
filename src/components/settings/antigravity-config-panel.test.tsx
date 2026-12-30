import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

vi.mock("@/lib/api", () => ({
  acpAntigravityGetPolicy: vi.fn(),
  acpAntigravityUpdatePolicy: vi.fn(),
  acpListAgents: vi.fn(),
  acpUpdateAgentConfig: vi.fn(),
  listFolders: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
import { toast } from "sonner"

import {
  acpAntigravityGetPolicy,
  acpAntigravityUpdatePolicy,
  acpListAgents,
  acpUpdateAgentConfig,
  listFolders,
} from "@/lib/api"
import {
  AntigravityConfigPanel,
  antigravitySettingsFromAgent,
  appendUniqueRules,
  mergeWorkspacePolicyChanges,
  normalizeWorkspaceCompareKey,
} from "./antigravity-config-panel"
import { discardTexts } from "./agents/page/text-drafts"
import type { AgentWrites } from "./agents/page/use-agents"
import type { AcpAgentInfo, AntigravitySettings } from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"

describe("AntigravityConfigPanel", () => {
  const m = {
    ...enMessages.AcpAgentSettings.antigravity,
    save: enMessages.AcpAgentSettings.saves.save,
  }
  type PanelOverrides = {
    env?: Record<string, string>
    antigravitySettings?: AntigravitySettings | null
    onAffectedSessions?: Mock
  }
  function agentOf(options?: PanelOverrides): AcpAgentInfo {
    return {
      agent_type: "antigravity",
      enabled: true,
      env: options?.env ?? {},
      config_json: null,
      antigravity_settings: options?.antigravitySettings ?? null,
    } as unknown as AcpAgentInfo
  }
  function renderPanel(options?: PanelOverrides) {
    let current = agentOf(options)
    // Simulate the real writer's read at the head of its queue, followed by
    // its local snapshot update and affected-session notice.
    const write: AgentWrites["write"] = async (kind, work, known) => {
      const agent =
        (await acpListAgents()).find((a) => a.agent_type === kind) ?? current
      const count = await work(agent)
      if (typeof count === "number") options?.onAffectedSessions?.(count)
      current = { ...agent, ...known?.(agent) }
      view.rerender(tree())
    }
    const tree = () => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AntigravityConfigPanel agent={current} write={write} />
      </NextIntlClientProvider>
    )
    const view = render(tree())
    return {
      unmount: view.unmount,
      rerender: (next: PanelOverrides) => {
        current = agentOf({ ...options, ...next })
        view.rerender(tree())
      },
    }
  }
  beforeEach(() => {
    vi.clearAllMocks()
    discardTexts()
    vi.mocked(acpListAgents).mockResolvedValue([])
    vi.mocked(acpUpdateAgentConfig).mockResolvedValue(0)
    vi.mocked(acpAntigravityGetPolicy).mockResolvedValue({
      high_risk_guard: true,
      workspaces: [],
    })
    vi.mocked(acpAntigravityUpdatePolicy).mockResolvedValue({
      high_risk_guard: true,
      workspaces: [],
    })
    vi.mocked(listFolders).mockResolvedValue([])
  })
  describe("structured permission rules", () => {
    it("parses settings from antigravity_settings and falls back to config_json", () => {
      expect(
        antigravitySettingsFromAgent({
          antigravity_settings: null,
          config_json:
            '\uFEFF{"permissions":{"allow":[" command(git status) "],"ask":[],"deny":["command(rm -rf)"]},"allowNonWorkspaceAccess":true}',
        })
      ).toEqual({
        permissions_allow: ["command(git status)"],
        permissions_ask: [],
        permissions_deny: ["command(rm -rf)"],
        tool_permission: null,
        allow_non_workspace_access: true,
      })

      expect(
        appendUniqueRules(
          ["command(git status)", "  "],
          ["command(git status)", "mcp(codeg-mcp/*)"]
        )
      ).toEqual(["command(git status)", "mcp(codeg-mcp/*)"])
    })

    it("seeds rules, applies quick presets without duplicates, and persists on Save", async () => {
      const onAffectedSessions = vi.fn()
      vi.mocked(acpUpdateAgentConfig).mockResolvedValue(2)

      renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: ["command(rm -rf)"],
          tool_permission: null,
          allow_non_workspace_access: false,
        },
        onAffectedSessions,
      })

      expect(
        screen.getByDisplayValue("command(git status)")
      ).toBeInTheDocument()
      expect(screen.getByDisplayValue("command(rm -rf)")).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: m.presetCodegMcp }))
      fireEvent.click(screen.getByRole("button", { name: m.presetSafeDev }))
      fireEvent.click(
        screen.getByRole("button", { name: m.presetGuardDestructive })
      )
      fireEvent.click(
        screen.getByRole("switch", { name: m.allowNonWorkspaceLabel })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
      expect(acpUpdateAgentConfig).toHaveBeenCalledWith("antigravity", {
        antigravity_structured: {
          permissionsAllow: [
            "command(git status)",
            "mcp(codeg-mcp/*)",
            "command(git diff)",
            "command(git log)",
            "command(pnpm test)",
            "command(cargo check)",
            "command(cargo test)",
          ],
          permissionsAsk: ["command(git push)"],
          // The delete rule was already present. Leave that bucket untouched.
          allowNonWorkspaceAccess: true,
        },
      })
      expect(onAffectedSessions).toHaveBeenCalledWith(2)
    })

    it("preserves an unsaved edit when changing tabs, including the base for merging concurrent changes", async () => {
      const view = renderPanel()
      fireEvent.click(screen.getByRole("button", { name: m.presetCodegMcp }))
      view.unmount()
      renderPanel({
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: null,
          allow_non_workspace_access: false,
        },
      })
      expect(screen.getByDisplayValue("mcp(codeg-mcp/*)")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: m.save }))
      await waitFor(() =>
        expect(acpUpdateAgentConfig).toHaveBeenCalledWith("antigravity", {
          antigravity_structured: {
            permissionsAllow: ["command(git status)", "mcp(codeg-mcp/*)"],
          },
        })
      )
    })
    it("leaves a draft available for retry on native failure and never writes the policy", async () => {
      vi.mocked(acpUpdateAgentConfig).mockRejectedValueOnce(
        new Error("native settings read only")
      )
      renderPanel()
      await waitFor(() =>
        expect(
          screen.getByRole("switch", { name: m.highRiskGuardLabel })
        ).toBeEnabled()
      )
      fireEvent.click(screen.getByRole("button", { name: m.presetCodegMcp }))
      fireEvent.click(
        screen.getByRole("switch", { name: m.highRiskGuardLabel })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(acpAntigravityUpdatePolicy).not.toHaveBeenCalled()
      expect(screen.getByDisplayValue("mcp(codeg-mcp/*)")).toBeInTheDocument()
      expect(screen.getByRole("button", { name: m.save })).toBeEnabled()
    })
    describe("unreadable stored policy", () => {
      const storedPolicy = {
        high_risk_guard: true,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)"],
            ask: [],
            deny: [],
          },
        ],
      }

      it("shows the read error with Retry instead of an empty editor", async () => {
        vi.mocked(acpAntigravityGetPolicy)
          .mockRejectedValueOnce(new Error("invalid policy JSON"))
          .mockResolvedValueOnce(storedPolicy)
        renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })

        expect(
          await screen.findByText(/invalid policy JSON/)
        ).toBeInTheDocument()
        // Nothing to edit (and later save) on top of rules that never loaded.
        expect(
          screen.queryByRole("switch", { name: m.highRiskGuardLabel })
        ).toBeNull()
        expect(
          screen.queryByPlaceholderText(m.customWorkspacePlaceholder)
        ).toBeNull()

        fireEvent.click(screen.getByRole("button", { name: m.policyRetry }))
        await waitFor(() =>
          expect(screen.getByText("C:/work/demo-repo")).toBeInTheDocument()
        )
        expect(screen.queryByText(/invalid policy JSON/)).toBeNull()
      })

      it("replaces the stored policy only after the reset is confirmed", async () => {
        vi.mocked(acpAntigravityGetPolicy).mockRejectedValueOnce(
          new Error("invalid policy JSON")
        )
        vi.mocked(acpAntigravityUpdatePolicy).mockResolvedValueOnce({
          high_risk_guard: true,
          workspaces: [],
        })
        renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })
        await screen.findByText(/invalid policy JSON/)

        fireEvent.click(screen.getByRole("button", { name: m.policyReset }))
        expect(acpAntigravityUpdatePolicy).not.toHaveBeenCalled()
        fireEvent.click(
          await screen.findByRole("button", {
            name: m.policyResetConfirmAction,
          })
        )

        await waitFor(() =>
          expect(acpAntigravityUpdatePolicy).toHaveBeenCalledWith({
            high_risk_guard: true,
            workspaces: [],
            replace: true,
          })
        )
        await waitFor(() =>
          expect(
            screen.getByRole("switch", { name: m.highRiskGuardLabel })
          ).toBeInTheDocument()
        )
      })

      it("aborts a save when the stored policy cannot be re-read", async () => {
        vi.mocked(acpAntigravityGetPolicy)
          .mockResolvedValueOnce(storedPolicy)
          .mockRejectedValueOnce(new Error("database is locked"))
        renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })
        await waitFor(() =>
          expect(screen.getByText("C:/work/demo-repo")).toBeInTheDocument()
        )

        fireEvent.click(
          screen.getByRole("switch", { name: m.highRiskGuardLabel })
        )
        fireEvent.change(
          screen.getByPlaceholderText(m.customWorkspacePlaceholder),
          { target: { value: "C:/work/custom-repo" } }
        )
        fireEvent.click(
          screen.getByRole("button", { name: m.addWorkspaceOverride })
        )
        fireEvent.click(screen.getByRole("button", { name: m.save }))

        await waitFor(() => expect(toast.error).toHaveBeenCalled())
        // No partial workspace list may reach the backend.
        expect(acpAntigravityUpdatePolicy).not.toHaveBeenCalled()
      })
    })

    it("loads and persists highRiskGuard, toolPermission, and workspace overrides", async () => {
      const initialPolicy = {
        high_risk_guard: true,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)"],
            ask: [],
            deny: [],
          },
        ],
      }
      vi.mocked(acpAntigravityGetPolicy)
        .mockResolvedValueOnce(initialPolicy)
        .mockResolvedValueOnce(initialPolicy)
      vi.mocked(listFolders).mockResolvedValueOnce([
        {
          path: "C:/work/other-repo",
          name: "other",
          agent_types: ["antigravity"],
          conversation_count: 2,
        },
      ])
      vi.mocked(acpAntigravityUpdatePolicy).mockResolvedValueOnce({
        high_risk_guard: false,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/custom-repo",
            allow: [],
            ask: [],
            deny: [],
          },
        ],
      })

      renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: [],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      await waitFor(() =>
        expect(screen.getByText("C:/work/demo-repo")).toBeInTheDocument()
      )
      expect(screen.getByDisplayValue("command(pnpm test)")).toBeInTheDocument()

      fireEvent.click(
        screen.getByRole("switch", { name: m.highRiskGuardLabel })
      )

      const customInput = screen.getByPlaceholderText(
        m.customWorkspacePlaceholder
      )
      fireEvent.change(customInput, {
        target: { value: "C:/work/custom-repo" },
      })
      fireEvent.click(
        screen.getByRole("button", { name: m.addWorkspaceOverride })
      )
      expect(screen.getByText("C:/work/custom-repo")).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() =>
        expect(acpAntigravityUpdatePolicy).toHaveBeenCalledTimes(1)
      )
      expect(acpAntigravityUpdatePolicy).toHaveBeenCalledWith({
        high_risk_guard: false,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/custom-repo",
            allow: [],
            ask: [],
            deny: [],
          },
        ],
      })
    })

    it("persists toolPermission changes only when modified and supports clearing to unset", async () => {
      vi.mocked(acpUpdateAgentConfig).mockResolvedValue(0)

      renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      fireEvent.click(screen.getByLabelText(m.toolPermissionLabel))
      fireEvent.click(
        screen.getByRole("option", {
          name: m.toolPermissionProceedInSandbox,
        })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
      expect(acpUpdateAgentConfig).toHaveBeenLastCalledWith("antigravity", {
        antigravity_structured: {
          toolPermission: "proceed-in-sandbox",
        },
      })

      fireEvent.click(screen.getByLabelText(m.toolPermissionLabel))
      fireEvent.click(
        screen.getByRole("option", {
          name: m.toolPermissionUnset,
        })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(2))
      expect(acpUpdateAgentConfig).toHaveBeenLastCalledWith("antigravity", {
        antigravity_structured: {
          toolPermission: "",
        },
      })
    })

    it("merges concurrent workspace policy changes without dropping rules added elsewhere", () => {
      const merged = mergeWorkspacePolicyChanges(
        [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(git status)", "command(old rule)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/removed-without-concurrent",
            allow: ["command(ls)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/removed-with-concurrent",
            allow: ["command(ls)"],
            ask: [],
            deny: [],
          },
        ],
        [
          {
            workspace: "c:/work/demo-repo",
            allow: [
              "command(git status)",
              "command(old rule)",
              "command(cargo test)",
            ],
            ask: ["command(git push)"],
            deny: [],
          },
          {
            workspace: "C:/work/concurrent-ws",
            allow: ["mcp(codeg-mcp/*)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/removed-without-concurrent",
            allow: ["command(ls)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/removed-with-concurrent",
            allow: ["command(ls)", "command(concurrent allow)"],
            ask: [],
            deny: [],
          },
        ],
        [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(git status)", "command(pnpm lint)"],
            ask: [],
            deny: ["command(rm -rf)"],
          },
        ]
      )

      expect(merged).toEqual([
        {
          workspace: "C:/work/demo-repo",
          allow: [
            "command(git status)",
            "command(cargo test)",
            "command(pnpm lint)",
          ],
          ask: ["command(git push)"],
          deny: ["command(rm -rf)"],
        },
        {
          workspace: "C:/work/concurrent-ws",
          allow: ["mcp(codeg-mcp/*)"],
          ask: [],
          deny: [],
        },
        {
          workspace: "C:/work/removed-with-concurrent",
          allow: ["command(concurrent allow)"],
          ask: [],
          deny: [],
        },
      ])
    })

    it("omits workspaces when only toggling highRiskGuard and reflects backend concurrent rules", async () => {
      vi.mocked(acpAntigravityGetPolicy).mockResolvedValueOnce({
        high_risk_guard: true,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)"],
            ask: [],
            deny: [],
          },
        ],
      })
      vi.mocked(acpAntigravityUpdatePolicy).mockResolvedValueOnce({
        high_risk_guard: false,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: ["command(pnpm test)", "command(cargo test)"],
            ask: [],
            deny: [],
          },
        ],
      })

      renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })

      await waitFor(() =>
        expect(
          screen.getByDisplayValue("command(pnpm test)")
        ).toBeInTheDocument()
      )

      fireEvent.click(
        screen.getByRole("switch", { name: m.highRiskGuardLabel })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() =>
        expect(acpAntigravityUpdatePolicy).toHaveBeenCalledTimes(1)
      )
      expect(acpAntigravityUpdatePolicy).toHaveBeenCalledWith({
        high_risk_guard: false,
      })
      await waitFor(() =>
        expect(
          screen.getByDisplayValue("command(cargo test)")
        ).toBeInTheDocument()
      )
    })

    it("merges concurrent workspace additions when saving workspace edits and omits high_risk_guard", async () => {
      vi.mocked(acpAntigravityGetPolicy)
        .mockResolvedValueOnce({
          high_risk_guard: true,
          workspaces: [
            {
              workspace: "C:/work/demo-repo",
              allow: ["command(pnpm test)"],
              ask: [],
              deny: [],
            },
          ],
        })
        .mockResolvedValueOnce({
          high_risk_guard: false,
          workspaces: [
            {
              workspace: "C:/work/demo-repo",
              allow: ["command(pnpm test)", "command(cargo test)"],
              ask: [],
              deny: [],
            },
            {
              workspace: "C:/work/other-repo",
              allow: ["mcp(codeg-mcp/*)"],
              ask: [],
              deny: [],
            },
          ],
        })
      vi.mocked(acpAntigravityUpdatePolicy).mockResolvedValueOnce({
        high_risk_guard: false,
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: [
              "command(pnpm test)",
              "command(cargo test)",
              "command(git status)",
            ],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/other-repo",
            allow: ["mcp(codeg-mcp/*)"],
            ask: [],
            deny: [],
          },
        ],
      })

      renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })

      await waitFor(() =>
        expect(
          screen.getByDisplayValue("command(pnpm test)")
        ).toBeInTheDocument()
      )

      fireEvent.click(
        screen.getAllByRole("button", { name: m.addAllowRule })[1]
      )
      const ruleInputs = screen.getAllByPlaceholderText(m.allowRulesPlaceholder)
      fireEvent.change(ruleInputs[ruleInputs.length - 1], {
        target: { value: "command(git status)" },
      })
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() =>
        expect(acpAntigravityUpdatePolicy).toHaveBeenCalledTimes(1)
      )
      expect(acpAntigravityUpdatePolicy).toHaveBeenCalledWith({
        workspaces: [
          {
            workspace: "C:/work/demo-repo",
            allow: [
              "command(pnpm test)",
              "command(cargo test)",
              "command(git status)",
            ],
            ask: [],
            deny: [],
          },
          {
            workspace: "C:/work/other-repo",
            allow: ["mcp(codeg-mcp/*)"],
            ask: [],
            deny: [],
          },
        ],
      })
    })

    it("preserves case-sensitive POSIX workspaces during policy merges", () => {
      expect(normalizeWorkspaceCompareKey("/repo/App/")).toBe("/repo/App")
      expect(normalizeWorkspaceCompareKey("/repo/app/")).toBe("/repo/app")
      expect(normalizeWorkspaceCompareKey("/repo/allowed\\outside/")).toBe(
        "/repo/allowed\\outside"
      )
      expect(normalizeWorkspaceCompareKey("/")).toBe("/")
      expect(normalizeWorkspaceCompareKey("\\\\?\\C:\\work\\demo-repo\\")).toBe(
        "c:/work/demo-repo"
      )
      expect(normalizeWorkspaceCompareKey("c:/work/demo-repo")).toBe(
        "c:/work/demo-repo"
      )
      expect(normalizeWorkspaceCompareKey("C:\\")).toBe("c:/")

      const merged = mergeWorkspacePolicyChanges(
        [
          {
            workspace: "/repo/App",
            allow: ["command(git status)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "/repo/app",
            allow: [],
            ask: [],
            deny: ["write_file(/repo/app/.env)"],
          },
        ],
        [
          {
            workspace: "/repo/App",
            allow: ["command(git status)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "/repo/app",
            allow: [],
            ask: [],
            deny: ["write_file(/repo/app/.env)"],
          },
        ],
        [
          {
            workspace: "/repo/App",
            allow: ["command(git status)", "command(pnpm test)"],
            ask: [],
            deny: [],
          },
          {
            workspace: "/repo/app",
            allow: [],
            ask: [],
            deny: ["write_file(/repo/app/.env)"],
          },
        ]
      )

      expect(merged).toEqual([
        {
          workspace: "/repo/App",
          allow: ["command(git status)", "command(pnpm test)"],
          ask: [],
          deny: [],
        },
        {
          workspace: "/repo/app",
          allow: [],
          ask: [],
          deny: ["write_file(/repo/app/.env)"],
        },
      ])
    })

    it("omits untouched native buckets and merges concurrently added allow rules on save", async () => {
      vi.mocked(acpListAgents).mockResolvedValueOnce([
        agentOf({
          env: { AGY_AUTH_METHOD: "oauth-personal" },
          antigravitySettings: {
            permissions_allow: [
              "command(git status)",
              "command(concurrent allow)",
            ],
            permissions_ask: [],
            permissions_deny: ["command(rm -rf)"],
            tool_permission: "request-review",
            allow_non_workspace_access: false,
          },
        }),
      ])

      renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: ["command(rm -rf)"],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      fireEvent.click(screen.getByRole("button", { name: m.presetCodegMcp }))
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
      expect(acpUpdateAgentConfig).toHaveBeenCalledWith("antigravity", {
        antigravity_structured: {
          permissionsAllow: [
            "command(git status)",
            "command(concurrent allow)",
            "mcp(codeg-mcp/*)",
          ],
        },
      })
      await waitFor(() =>
        expect(
          screen.getByDisplayValue("command(concurrent allow)")
        ).toBeInTheDocument()
      )
    })

    it("syncs clean native rule buckets on refresh and omits rules when toggling allowNonWorkspaceAccess", async () => {
      const view = renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      fireEvent.click(
        screen.getByRole("switch", { name: m.allowNonWorkspaceLabel })
      )

      view.rerender({
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: ["command(rm -rf)"],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      await waitFor(() =>
        expect(screen.getByDisplayValue("command(rm -rf)")).toBeInTheDocument()
      )

      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
      expect(acpUpdateAgentConfig).toHaveBeenCalledWith("antigravity", {
        antigravity_structured: {
          allowNonWorkspaceAccess: true,
        },
      })
    })

    it("clears dirty state only after save so a future external change is shown", async () => {
      const view = renderPanel()
      fireEvent.click(
        screen.getByRole("switch", { name: m.allowNonWorkspaceLabel })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))
      await waitFor(() =>
        expect(screen.getByRole("button", { name: m.save })).toBeDisabled()
      )
      view.rerender({
        antigravitySettings: {
          permissions_allow: [],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: null,
          allow_non_workspace_access: false,
        },
      })
      expect(
        screen.getByRole("switch", { name: m.allowNonWorkspaceLabel })
      ).toHaveAttribute("aria-checked", "false")
    })
    it("disables policy guard toggle while initial policy load is pending", async () => {
      let resolvePolicy!: (value: {
        high_risk_guard: boolean
        workspaces: []
      }) => void
      vi.mocked(acpAntigravityGetPolicy).mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePolicy = res
          })
      )

      renderPanel({ env: { AGY_AUTH_METHOD: "oauth-personal" } })
      const guardSwitch = screen.getByRole("switch", {
        name: m.highRiskGuardLabel,
      })
      expect(guardSwitch).toBeDisabled()

      resolvePolicy({ high_risk_guard: false, workspaces: [] })
      await waitFor(() => expect(guardSwitch).not.toBeDisabled())
      expect(guardSwitch).toHaveAttribute("aria-checked", "false")
    })

    it("rolls back structured settings when policy update fails", async () => {
      vi.mocked(acpAntigravityGetPolicy).mockResolvedValueOnce({
        high_risk_guard: true,
        workspaces: [],
      })
      vi.mocked(acpAntigravityUpdatePolicy).mockRejectedValueOnce(
        new Error("policy write failed")
      )

      renderPanel({
        env: { AGY_AUTH_METHOD: "oauth-personal" },
        antigravitySettings: {
          permissions_allow: ["command(git status)"],
          permissions_ask: [],
          permissions_deny: [],
          tool_permission: "request-review",
          allow_non_workspace_access: false,
        },
      })

      await waitFor(() =>
        expect(
          screen.getByRole("switch", { name: m.highRiskGuardLabel })
        ).not.toBeDisabled()
      )

      fireEvent.click(
        screen.getByRole("switch", { name: m.allowNonWorkspaceLabel })
      )
      fireEvent.click(
        screen.getByRole("switch", { name: m.highRiskGuardLabel })
      )
      fireEvent.click(screen.getByRole("button", { name: m.save }))

      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      // First call saved allowNonWorkspaceAccess=true; second call rolled it back to false.
      expect(acpUpdateAgentConfig).toHaveBeenNthCalledWith(1, "antigravity", {
        antigravity_structured: { allowNonWorkspaceAccess: true },
      })
      expect(acpUpdateAgentConfig).toHaveBeenNthCalledWith(2, "antigravity", {
        antigravity_structured: { allowNonWorkspaceAccess: false },
      })
    })
  })
})
