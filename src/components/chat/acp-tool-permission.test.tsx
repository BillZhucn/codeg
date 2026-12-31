import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  acpAntigravityAddPermissionRule: vi.fn(),
  acpAntigravityInspectPermissionRules: vi.fn(),
}))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))
vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    copyTextToClipboard: vi.fn().mockResolvedValue(true),
  }
})

import { toast } from "sonner"
import {
  acpAntigravityAddPermissionRule,
  acpAntigravityInspectPermissionRules,
} from "@/lib/api"
import {
  recordManualAntigravityApproval,
  resetAntigravityRuleFrequencyForTests,
} from "@/lib/antigravity-rule-frequency"
import { PermissionAnswerRefusedError } from "@/lib/extensions/acp-compat"
import { copyTextToClipboard } from "@/lib/utils"
import {
  AcpToolPermission as PermissionDialog,
  type PendingPermission,
} from "./acp-tool-permission"
import enMessages from "@/i18n/messages/en.json"

// MessageResponse (Streamdown) pulls in async Shiki highlighting + the
// link-safety hook — too heavy for this unit test, and its Markdown correctness
// is covered elsewhere. Stub it to a sentinel that echoes its source so we can
// assert the agent's content text is routed THROUGH the Markdown renderer
// rather than dumped as raw JSON.
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-testid="markdown-response">{children}</div>
  ),
}))

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

const baseOptions = [
  { option_id: "allow", name: "Allow once", kind: "allow_once" },
  { option_id: "reject", name: "Reject", kind: "reject_once" },
]

describe("PermissionDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAntigravityRuleFrequencyForTests()
    vi.mocked(copyTextToClipboard).mockResolvedValue(true)
    vi.mocked(acpAntigravityInspectPermissionRules).mockResolvedValue(
      undefined as never
    )
  })
  // `deepseek-acp` hardcodes its approval buttons in Simplified Chinese and has
  // no locale switch, so the dialog re-labels them from the option ids.
  it("localises an agent's hardcoded approval labels, keeping the ids it answers with", () => {
    const onRespond = vi.fn()
    const permission: PendingPermission = {
      request_id: "req-ds",
      tool_call: { title: "ls", kind: "execute" },
      options: [
        { option_id: "allow-once", name: "允许本次", kind: "allow_once" },
        { option_id: "reject-once", name: "拒绝", kind: "reject_once" },
      ],
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={onRespond}
        agentType="deepseek"
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
    expect(screen.queryByText("允许本次")).not.toBeInTheDocument()
    expect(onRespond).toHaveBeenCalledWith("req-ds", "allow-once")
  })

  it("leaves another agent's option labels verbatim", () => {
    const permission: PendingPermission = {
      request_id: "req-cx",
      tool_call: { title: "ls", kind: "execute" },
      options: [
        { option_id: "allow-once", name: "允许本次", kind: "allow_once" },
      ],
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="codex"
      />
    )
    expect(screen.getByRole("button", { name: "允许本次" })).toBeInTheDocument()
  })

  // `bg-primary` is what the `default` Button variant contributes and the
  // `outline` one does not, so it reads as "this is the emphasised button".
  const isEmphasised = (name: string) =>
    screen.getByRole("button", { name }).className.includes("bg-primary")

  it("emphasises the approval on an ordinary ask", () => {
    const permission: PendingPermission = {
      request_id: "req-plain",
      tool_call: { title: "ls", kind: "execute" },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(isEmphasised("Allow once")).toBe(true)
    expect(isEmphasised("Reject")).toBe(false)
  })

  it("emphasises the decline when claude marks the ask defaultToNo", () => {
    // claude-agent-acp ≥0.77.0: "must not be approvable by a stray keystroke".
    // codeg pre-selects nothing and binds no key, so the only thing left to
    // give the decline is the accent colour the approve normally holds.
    const permission: PendingPermission = {
      request_id: "req-danger",
      tool_call: {
        title: "rm -rf build",
        kind: "execute",
        _meta: {
          permission: {
            version: 1,
            title: "Run command?",
            defaultToNo: true,
          },
        },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(isEmphasised("Reject")).toBe(true)
    expect(isEmphasised("Allow once")).toBe(false)
  })

  it("returns nothing when permission is null", () => {
    const { container } = renderWithIntl(
      <PermissionDialog permission={null} onRespond={() => {}} />
    )
    expect(container.firstChild).toBeNull()
  })

  it("renders the parsed title and the english subtitle copy", () => {
    const permission: PendingPermission = {
      request_id: "req-1",
      tool_call: { title: "Run unit tests", kind: "shell" },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(screen.getByText("Run unit tests")).toBeInTheDocument()
    expect(
      screen.getByText("Agent requests permission to continue this turn.")
    ).toBeInTheDocument()
  })

  it("shows the agent's own reason in place of the boilerplate subtitle", () => {
    // codex-acp ≥1.7.0 keeps the reason ONLY in the request-level
    // `_meta.permission` the backend hoists onto the card; `title` degraded to
    // a fixed string. The subtitle is boilerplate, so the reason replaces it.
    const permission: PendingPermission = {
      request_id: "req-1",
      tool_call: {
        title: "Edit files",
        kind: "edit",
        _meta: {
          permission: {
            version: 1,
            title: "Make edits?",
            description: "The migration renames a column used by two callers.",
          },
        },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(
      screen.getByText("The migration renames a column used by two callers.")
    ).toBeInTheDocument()
    expect(
      screen.queryByText("Agent requests permission to continue this turn.")
    ).not.toBeInTheDocument()
    // The permission title beats the generic tool-call one as the heading.
    expect(screen.getByText("Make edits?")).toBeInTheDocument()
  })

  it("shows how many approvals are queued behind this card, and hides the badge at zero", () => {
    // Approvals are surfaced one at a time (backend FIFO, #442). Without this
    // count the remaining ones read as the agent having stopped responding.
    const permission: PendingPermission = {
      request_id: "req-1",
      tool_call: { title: "Run unit tests", kind: "shell" },
      options: baseOptions,
      queued: 3,
    }
    const { unmount } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(screen.getByText("+3 waiting")).toBeInTheDocument()
    unmount()

    // A lone approval must not be decorated with a "+0 waiting" badge; neither
    // must an older event/snapshot that carries no count at all.
    for (const queued of [0, undefined]) {
      const { unmount: cleanup } = renderWithIntl(
        <PermissionDialog
          permission={{ ...permission, queued }}
          onRespond={() => {}}
        />
      )
      expect(screen.queryByText(/waiting/)).not.toBeInTheDocument()
      cleanup()
    }
  })

  it("prefers the _meta.claudeCode.title description over the command title (≥0.63)", () => {
    // claude-agent-acp ≥0.63 eager permission tool_call: ACP `title` is the
    // shell command, `_meta.claudeCode.title` the human description. The
    // header shows the description; the command still renders in its block.
    const permission: PendingPermission = {
      request_id: "req-desc",
      tool_call: {
        title: "git diff",
        kind: "execute",
        rawInput: { command: "git diff", description: "Show current diff" },
        _meta: { claudeCode: { toolName: "Bash", title: "Show current diff" } },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(screen.getByText("Show current diff")).toBeInTheDocument()
    // The command surfaces in the CodeBlock, not as the header.
    expect(screen.queryByText("git diff")).toBeInTheDocument()
  })

  it("renders every option as a button", () => {
    const permission: PendingPermission = {
      request_id: "req-2",
      tool_call: null,
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(
      screen.getByRole("button", { name: "Allow once" })
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
  })

  it("invokes onRespond with the request_id + chosen option_id when clicked", () => {
    const onRespond = vi.fn()
    const permission: PendingPermission = {
      request_id: "req-abc",
      tool_call: null,
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={onRespond} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    expect(onRespond).toHaveBeenCalledWith("req-abc", "allow")
  })

  it("lists an unrecognized tool's parameters one by one, line breaks kept", () => {
    // #1390: an MCP tool's call (Antigravity's shape: its arguments under
    // `arguments`, its own sentence in `_meta.prompt`) reads field by field,
    // not as escaped JSON — and nothing is unwrapped away.
    const permission: PendingPermission = {
      request_id: "req-mcp",
      tool_call: {
        title: "codeg-mcp_bot_message",
        kind: "other",
        rawInput: {
          arguments: {
            to: "Dev",
            text: 'First line\nSecond "quoted" line',
            wants_reply: true,
          },
        },
        _meta: { prompt: "Writing to Dev" },
      },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    const list = container.querySelector("dl")!
    const rows = Array.from(list.querySelectorAll("dt")).map((dt) => [
      dt.textContent,
      dt.nextElementSibling?.textContent,
    ])
    expect(rows).toEqual([
      ["arguments›to", "Dev"],
      ["arguments›text", 'First line\nSecond "quoted" line'],
      ["arguments›wants_reply", "true"],
    ])
    expect(screen.getByText("Writing to Dev")).toBeInTheDocument()
    // The whole request stays at hand, folded away below the list.
    const pre = container.querySelector("details pre")
    expect(pre?.textContent).toContain("codeg-mcp_bot_message")
    expect(container.querySelectorAll("pre")).toHaveLength(1)
  })

  it("redraws the field list for the next request, a dotted name apart from a nested one", () => {
    const request = (id: string, rawInput: unknown): PendingPermission => ({
      request_id: id,
      tool_call: { title: "some_tool", kind: "other", rawInput },
      options: baseOptions,
    })
    const fields = (container: HTMLElement) =>
      Array.from(container.querySelectorAll("dl dt")).map((dt) => [
        dt.textContent,
        dt.nextElementSibling?.textContent,
      ])
    const { container, rerender } = renderWithIntl(
      <PermissionDialog
        permission={request("r1", {
          "target.name": "a",
          target: { name: "b" },
        })}
        onRespond={() => {}}
      />
    )
    expect(fields(container)).toEqual([
      ["target.name", "a"],
      ["target›name", "b"],
    ])
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={request("r2", { target: { name: "c" } })}
          onRespond={() => {}}
        />
      </NextIntlClientProvider>
    )
    expect(fields(container)).toEqual([["target›name", "c"]])
  })

  it("falls back to a JSON preview when the input is not an object of fields", () => {
    // Tool calls with no command / file changes / plan / web / etc. and no
    // input object to list should hit the `jsonPreview` branch so the user
    // still sees raw input.
    const permission: PendingPermission = {
      request_id: "req-3",
      tool_call: { kind: "unknown_tool", payload: {}, note: "hello world" },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    const pre = container.querySelector("pre")
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toContain("hello")
    expect(pre?.textContent).toContain("world")
  })

  it("frames a Claude Code sandbox network request by its host, not as raw JSON", () => {
    // claude-agent-acp 0.98.0's request, recorded, with the tool name the
    // connection store copies over from the live call it is about.
    const permission: PendingPermission = {
      request_id: "req-net",
      tool_call: {
        toolCallId: "344c0506-799d-474e-bc8a-3ad269fa228a",
        title: "example.com",
        rawInput: { host: "example.com" },
        _meta: {
          permission: { version: 1, title: "example.com" },
          claudeCode: { toolName: "SandboxNetworkAccess" },
        },
        kind: "other",
      },
      options: [
        { option_id: "allow-once", name: "Yes", kind: "allow_once" },
        { option_id: "reject", name: "No", kind: "reject_once" },
      ],
    }
    const { container } = renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="claude_code"
      />
    )
    expect(
      screen.getByText("Network request outside the sandbox")
    ).toBeInTheDocument()
    expect(screen.getByText("Allow this connection?")).toBeInTheDocument()
    expect(screen.getByText("Host")).toBeInTheDocument()
    expect(screen.getByText("example.com")).toBeInTheDocument()
    expect(screen.getByText("network")).toBeInTheDocument()
    // Not the request's internals.
    expect(container.querySelector("pre")).toBeNull()
    expect(container.textContent).not.toContain("toolCallId")
  })

  it("keeps a host-only request from anything else on the JSON preview", () => {
    const permission: PendingPermission = {
      request_id: "req-host",
      tool_call: {
        toolCallId: "t1",
        title: "ping",
        rawInput: { host: "example.com" },
      },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(
      screen.queryByText("Network request outside the sandbox")
    ).not.toBeInTheDocument()
    expect(container.querySelector("pre")?.textContent).toContain("example.com")
  })

  it("renders the agent description from ACP content text instead of raw JSON", () => {
    // Kimi Code carries the request description in the ACP `content` array
    // (`{ type: "content", content: { type: "text", text } }`) and populates
    // nothing in rawInput. The dialog should surface that text via the Markdown
    // renderer rather than dumping the whole tool_call as raw JSON.
    const permission: PendingPermission = {
      request_id: "req-kimi",
      tool_call: {
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Requesting approval to Running: mkdir -p app/todo-test",
            },
          },
        ],
        title: "Bash",
        toolCallId: "0:Bash_8",
        kind: "execute",
      },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    const markdown = screen.getByTestId("markdown-response")
    expect(markdown).toHaveTextContent(
      "Requesting approval to Running: mkdir -p app/todo-test"
    )
    expect(container.querySelector("pre")).toBeNull()
  })

  it("lists what each option grants from _meta.permission.changes (codex ≥1.1.8)", () => {
    // codex-acp #342 hangs a structured, already-humanized change list on each
    // permission option. The card must show those sentences so "Allow for
    // Session" stops being an opaque button. codex states the duration inside
    // its own sentences AND in `lifetime`, so the suffix repeats it here —
    // uniform rendering beats string-sniffing whether it is already spelled out.
    const permission: PendingPermission = {
      request_id: "req-changes",
      tool_call: { title: "Need extra access", kind: "other" },
      options: [
        {
          option_id: "allow_permissions_session",
          name: "Allow for Session",
          kind: "allow_always",
          meta: {
            permission: {
              version: 1,
              changes: [
                {
                  type: "grant",
                  operation: "grant",
                  description: "Allow network access for this session",
                  lifetime: { scope: "session" },
                },
                {
                  type: "grant",
                  operation: "grant",
                  description:
                    "Allow write access to /repo/tmp for this session",
                  lifetime: { scope: "session" },
                },
              ],
            },
          },
        },
        { option_id: "reject", name: "Reject", kind: "reject_once" },
      ],
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(
      screen.getByText(/Allow network access for this session/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Allow write access to \/repo\/tmp for this session/)
    ).toBeInTheDocument()
    // The grant list names its option, and the button itself keeps its label.
    expect(screen.getAllByText("Allow for Session")).toHaveLength(2)
    expect(screen.getAllByText("This session")).toHaveLength(2)
  })

  it("spells out how long each change lasts (claude ≥0.64.1)", () => {
    // claude-agent-acp #930 speaks the same contract, but its descriptions
    // NEVER state the duration — that lives only in `lifetime`. Unread, this
    // card would pair "Always Allow" with "Allow all Bash calls" and never
    // reveal that the rule is about to be written into settings the repo
    // commits. Only the always-allow option carries metadata, as claude sends it.
    const permission: PendingPermission = {
      request_id: "req-claude-changes",
      tool_call: { title: "Bash", kind: "execute" },
      options: [
        { option_id: "reject", name: "Deny", kind: "reject_once" },
        { option_id: "allow", name: "Allow Once", kind: "allow_once" },
        {
          option_id: "allow_always",
          name: "Always Allow",
          kind: "allow_always",
          meta: {
            permission: {
              version: 1,
              changes: [
                {
                  type: "policy_rule",
                  operation: "add",
                  ruleBehavior: "allow",
                  description: "Allow Bash calls matching npm test:*",
                  lifetime: { scope: "persistent", storage: "project" },
                  targets: [{ type: "tool", toolName: "Bash" }],
                },
                {
                  type: "permission_mode",
                  operation: "set",
                  description: "Set Claude Code permission mode to acceptEdits",
                  lifetime: { scope: "unknown" },
                },
              ],
            },
          },
        },
      ],
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(
      screen.getByText(/Allow Bash calls matching npm test:\*/)
    ).toBeInTheDocument()
    expect(screen.getByText("Saved to project settings")).toBeInTheDocument()
    // An unknown scope says nothing about duration rather than guessing.
    expect(
      screen.getByText(/Set Claude Code permission mode to acceptEdits/)
    ).toBeInTheDocument()
    expect(screen.queryByText("Saved permanently")).toBeNull()
    // Options without metadata are named by their button alone — the grant
    // list only lists the one option that carries metadata.
    expect(screen.getByText("Allow Once")).toBeInTheDocument()
    expect(screen.getAllByText("Always Allow")).toHaveLength(2)
    expect(screen.getByText("What each option grants")).toBeInTheDocument()
  })

  it("ignores option metadata that is absent or of an unknown version", () => {
    const permission: PendingPermission = {
      request_id: "req-nochanges",
      tool_call: { title: "Run unit tests", kind: "shell" },
      options: [
        {
          option_id: "allow",
          name: "Allow once",
          kind: "allow_once",
          // A future revision codeg does not understand must render nothing
          // rather than a half-read list.
          meta: {
            permission: {
              version: 2,
              changes: [{ description: "Something new" }],
            },
          },
        },
        { option_id: "reject", name: "Reject", kind: "reject_once" },
      ],
    }
    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    expect(screen.queryByText(/Something new/)).toBeNull()
    expect(screen.getByText("Allow once")).toBeInTheDocument()
  })

  it("renders _meta.antigravity.autoReview with trigger and generic fallback", () => {
    const withTrigger: PendingPermission = {
      request_id: "req-agy-1",
      tool_call: {
        title: "git push",
        kind: "execute",
        rawInput: { CommandLine: "git push" },
        _meta: {
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: "unsandboxed_command",
            },
          },
        },
      },
      options: baseOptions,
    }
    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={withTrigger}
        onRespond={() => {}}
        agentType="antigravity"
      />
    )
    expect(
      screen.getByText("Escalated from Auto mode: unsandboxed command")
    ).toBeInTheDocument()

    const withoutTrigger: PendingPermission = {
      request_id: "req-agy-2",
      tool_call: {
        title: "File .env",
        kind: "edit",
        _meta: {
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "accept-edits",
            },
          },
        },
      },
      options: baseOptions,
    }
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={withoutTrigger}
          onRespond={() => {}}
          agentType="antigravity"
        />
      </NextIntlClientProvider>
    )
    expect(
      screen.getByText("Escalated from Accept Edits mode for manual review.")
    ).toBeInTheDocument()

    const approved: PendingPermission = {
      request_id: "req-agy-3",
      tool_call: {
        title: "git status",
        kind: "execute",
        _meta: {
          antigravity: {
            autoReview: {
              decision: "approved",
              mode: "auto",
            },
          },
        },
      },
      options: baseOptions,
    }
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={approved}
          onRespond={() => {}}
          agentType="antigravity"
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByText(/Escalated from/)).toBeNull()
  })

  it("shows Save rule only for Antigravity and promotes edited rules via Save & Allow", async () => {
    vi.mocked(acpAntigravityAddPermissionRule).mockResolvedValue({
      added: true,
      rule: "command(git)",
      bucket: "allow",
      settings_path: "/home/u/.gemini/antigravity-cli/settings.json",
      affected_sessions: 1,
    })

    const permission: PendingPermission = {
      request_id: "req-agy-save",
      tool_call: {
        title: "git status -sb",
        kind: "execute",
        rawInput: { CommandLine: "git status -sb" },
      },
      options: baseOptions,
    }

    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="codex"
      />
    )
    expect(screen.queryByRole("button", { name: "Save rule" })).toBeNull()

    const onRespond = vi.fn()
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={permission}
          onRespond={onRespond}
          agentType="antigravity"
        />
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    const input = screen.getByLabelText(
      "e.g. command(git status) or mcp(codeg-mcp/*)"
    ) as HTMLInputElement
    expect(input.value).toBe("command(git status)")

    fireEvent.change(input, { target: { value: "command(git)" } })
    fireEvent.click(screen.getByRole("button", { name: "Save & Allow" }))

    await waitFor(() => {
      expect(acpAntigravityAddPermissionRule).toHaveBeenCalledWith(
        "allow",
        "command(git)"
      )
    })
    expect(onRespond).toHaveBeenCalledWith("req-agy-save", "allow")
    expect(toast.success).toHaveBeenCalledWith(
      "Rule saved to Antigravity settings.json (restart 1 active session(s) to apply)"
    )
  })

  it("keeps drawer open and does not respond when saving a rule fails", async () => {
    vi.mocked(acpAntigravityAddPermissionRule).mockRejectedValue(
      new Error("disk full")
    )
    const onRespond = vi.fn()
    const permission: PendingPermission = {
      request_id: "req-agy-err",
      tool_call: {
        title: "Run mcp_codeg-mcp_check_user_feedback",
        kind: "other",
        rawInput: {},
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={onRespond}
        agentType="antigravity"
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    expect(
      (
        screen.getByLabelText(
          "e.g. command(git status) or mcp(codeg-mcp/*)"
        ) as HTMLInputElement
      ).value
    ).toBe("mcp(codeg-mcp/check_user_feedback)")

    fireEvent.click(screen.getByRole("button", { name: "Save & Allow" }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
    expect(onRespond).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Save & Allow" })).toBeVisible()
  })

  it("renders high-risk guard banner, emphasizes Reject, and hides quick session/project allow buttons", () => {
    const permission: PendingPermission = {
      request_id: "req-agy-hr",
      tool_call: {
        title: "rm -rf /tmp/build",
        kind: "execute",
        rawInput: { CommandLine: "rm -rf /tmp/build" },
        _meta: {
          codeg: {
            highRiskGuard: {
              code: "destructive_delete",
              reason:
                "Recursive forced `rm` deletion requires manual confirmation.",
            },
          },
        },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
        connectionId="conn-1"
        workspacePath="C:/work/demo-repo"
      />
    )
    expect(
      screen.getByText("High-risk operation requires manual confirmation")
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        "Recursive forced `rm` deletion requires manual confirmation."
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Allow for session" })
    ).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Allow for project" })
    ).toBeNull()
    expect(
      screen.getByRole("button", { name: "Reject" }).className
    ).not.toContain("border-input")
  })

  it("supports one-click Allow for session and Allow for project and multi-granularity chips", async () => {
    vi.mocked(acpAntigravityAddPermissionRule).mockResolvedValue({
      added: true,
      rule: "command(git status)",
      bucket: "allow",
      scope: "session",
      settings_path: "",
      affected_sessions: 0,
    })
    const onRespond = vi.fn()
    const permission: PendingPermission = {
      request_id: "req-agy-quick",
      tool_call: {
        title: "git status -sb",
        kind: "execute",
        rawInput: { CommandLine: "git status -sb" },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={onRespond}
        agentType="antigravity"
        connectionId="conn-9"
        workspacePath="C:/work/demo-repo"
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Allow for session" }))
    await waitFor(() => {
      expect(acpAntigravityAddPermissionRule).toHaveBeenCalledWith(
        "allow",
        "command(git status)",
        {
          scope: "session",
          connectionId: "conn-9",
          workspace: "C:/work/demo-repo",
        }
      )
    })
    expect(onRespond).toHaveBeenCalledWith("req-agy-quick", "allow")

    fireEvent.click(screen.getByRole("button", { name: "Allow for project" }))
    await waitFor(() => {
      expect(acpAntigravityAddPermissionRule).toHaveBeenCalledWith(
        "allow",
        "command(git status)",
        {
          scope: "project",
          connectionId: "conn-9",
          workspace: "C:/work/demo-repo",
        }
      )
    })

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    fireEvent.click(screen.getByRole("button", { name: "command(git)" }))
    const input = screen.getByLabelText(
      "e.g. command(git status) or mcp(codeg-mcp/*)"
    ) as HTMLInputElement
    expect(input.value).toBe("command(git)")
  })

  it("lets parent containers own outer margins and fills container width", () => {
    const permission: PendingPermission = {
      request_id: "req-layout",
      tool_call: { title: "ls", kind: "execute" },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )
    const root = container.firstElementChild as HTMLElement
    expect(root).toHaveClass("w-full", "min-w-0")
    expect(root).not.toHaveClass("mx-4", "mb-3")
  })

  it("shows Antigravity run_command toolSummary, _meta.prompt, extra flags, and collapsible JSON", () => {
    const command =
      'gh release download v0.54.7 --repo BillZhucn/codeg -p "codeg_0.54.7_x64-setup.exe"'
    const makePermission = (requestId: string): PendingPermission => ({
      request_id: requestId,
      tool_call: {
        toolCallId: `call-${requestId}`,
        kind: "execute",
        title: command,
        rawInput: {
          CommandLine: command,
          BypassSandbox: true,
          WaitMsBeforeAsync: 5000,
          NotificationTimeoutSeconds: 60,
          toolSummary: "Download release installer",
        },
        _meta: {
          prompt: "Download Windows installer and checksums",
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
            },
          },
        },
      },
      options: baseOptions,
    })

    const { container, rerender } = renderWithIntl(
      <PermissionDialog
        permission={makePermission("req-agy-extra-1")}
        onRespond={() => {}}
        agentType="antigravity"
      />
    )

    expect(screen.getByText("Download release installer")).toBeInTheDocument()
    expect(
      screen.getByText("Download Windows installer and checksums")
    ).toBeInTheDocument()
    expect(screen.getByText(command)).toBeInTheDocument()

    const list = container.querySelector("dl")!
    const rows = Array.from(list.querySelectorAll("dt")).map((dt) => [
      dt.textContent,
      dt.nextElementSibling?.textContent,
    ])
    expect(rows).toEqual([
      ["BypassSandbox", "true"],
      ["WaitMsBeforeAsync", "5000"],
      ["NotificationTimeoutSeconds", "60"],
    ])

    const jsonButton = screen.getByRole("button", { name: "JSON" })
    expect(jsonButton).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("permission-json-preview")).toBeNull()

    fireEvent.click(jsonButton)
    expect(jsonButton).toHaveAttribute("aria-expanded", "true")
    const jsonPre = screen.getByTestId("permission-json-preview")
    expect(jsonPre.textContent).toContain("autoReview")
    expect(jsonPre.textContent).toContain("BypassSandbox")

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={makePermission("req-agy-extra-2")}
          onRespond={() => {}}
          agentType="antigravity"
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: "JSON" })).toHaveAttribute(
      "aria-expanded",
      "false"
    )
    expect(screen.queryByTestId("permission-json-preview")).toBeNull()
  })

  it("renders non-duplicate contentText alongside a command and suppresses duplicates", () => {
    const distinctPermission: PendingPermission = {
      request_id: "req-content-distinct",
      tool_call: {
        kind: "execute",
        title: "git push",
        rawInput: {
          command: "git push",
          description: "Push branch",
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Uploads local commits to origin/main",
            },
          },
        ],
      },
      options: baseOptions,
    }
    const { rerender } = renderWithIntl(
      <PermissionDialog permission={distinctPermission} onRespond={() => {}} />
    )
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "Uploads local commits to origin/main"
    )

    const duplicatePermission: PendingPermission = {
      request_id: "req-content-dup",
      tool_call: {
        kind: "execute",
        title: "git push",
        rawInput: {
          command: "git push",
          description: "Push branch",
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Push branch",
            },
          },
        ],
      },
      options: baseOptions,
    }
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={duplicatePermission}
          onRespond={() => {}}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByTestId("markdown-response")).toBeNull()
  })

  it("renders file paths and extra range fields when a file request has no diff", () => {
    const permission: PendingPermission = {
      request_id: "req-read-env",
      tool_call: {
        kind: "read",
        title: "Read .env",
        locations: [{ path: "C:\\work\\demo-repo\\.env" }],
        rawInput: {
          Path: "C:\\work\\demo-repo\\.env",
          StartLine: 1,
          EndLine: 25,
        },
      },
      options: baseOptions,
    }
    const { container } = renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
      />
    )
    expect(screen.getByText("Files: 1")).toBeInTheDocument()
    expect(screen.getByText("C:\\work\\demo-repo\\.env")).toBeInTheDocument()
    const list = container.querySelector("dl")!
    const rows = Array.from(list.querySelectorAll("dt")).map((dt) => [
      dt.textContent,
      dt.nextElementSibling?.textContent,
    ])
    expect(rows).toEqual([
      ["StartLine", "1"],
      ["EndLine", "25"],
    ])
  })

  it("does not repeat the command as subtitle when _meta.prompt equals the command", () => {
    const permission: PendingPermission = {
      request_id: "req-prompt-eq-cmd",
      tool_call: {
        kind: "execute",
        title: "git status",
        rawInput: {
          CommandLine: "git status",
          toolSummary: "Check repository status",
        },
        _meta: {
          prompt: "git status",
        },
      },
      options: baseOptions,
    }
    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
      />
    )
    expect(screen.getByText("Check repository status")).toBeInTheDocument()
    expect(
      screen.getByText("Agent requests permission to continue this turn.")
    ).toBeInTheDocument()
    expect(screen.getAllByText("git status")).toHaveLength(1)
  })

  it("disables primary option buttons while saving a rule and drops stale responses if request_id changes", async () => {
    let resolveSave!: (value: {
      added: boolean
      rule: string
      bucket: "allow"
      scope: "session"
      settings_path: string
      affected_sessions: number
    }) => void
    vi.mocked(acpAntigravityAddPermissionRule).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSave = res
        })
    )
    const onRespond = vi.fn()
    const first: PendingPermission = {
      request_id: "req-1",
      tool_call: {
        title: "ls",
        kind: "execute",
        rawInput: { CommandLine: "ls" },
      },
      options: baseOptions,
    }
    const second: PendingPermission = {
      request_id: "req-2",
      tool_call: {
        title: "pwd",
        kind: "execute",
        rawInput: { CommandLine: "pwd" },
      },
      options: baseOptions,
    }

    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={first}
        onRespond={onRespond}
        agentType="antigravity"
        connectionId="conn-1"
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Allow for session" }))
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={second}
          onRespond={onRespond}
          agentType="antigravity"
          connectionId="conn-1"
        />
      </NextIntlClientProvider>
    )

    resolveSave({
      added: true,
      rule: "command(ls)",
      bucket: "allow",
      scope: "session",
      settings_path: "/tmp/settings.json",
      affected_sessions: 0,
    })

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Allow once" })
      ).not.toBeDisabled()
    )
    expect(onRespond).not.toHaveBeenCalled()
  })

  it("wraps long commands without horizontal scroll area and wraps long header titles", () => {
    const command =
      '& "D:\\work\\sample-app\\SampleApp-0.90.1-pc\\lib\\py-windows-x86_64\\python.exe" "D:\\work\\sample-app\\qa_verify.py" --mode full'
    const title =
      "Re-run sample build qa_verify after formatter rescue and verify all generated script lines"
    const permission: PendingPermission = {
      request_id: "req-long-cmd",
      tool_call: {
        kind: "execute",
        title,
        rawInput: {
          CommandLine: command,
          BypassSandbox: true,
          NotificationTimeoutSeconds: 120,
          WaitMsBeforeAsync: 10000,
        },
      },
      options: baseOptions,
    }

    const { container } = renderWithIntl(
      <PermissionDialog permission={permission} onRespond={() => {}} />
    )

    const heading = screen.getByText(title)
    expect(heading).toHaveClass("[overflow-wrap:anywhere]")
    expect(heading).not.toHaveClass("truncate")

    const pre = container.querySelector("pre")!
    expect(pre).toHaveTextContent(command)
    expect(pre).toHaveClass(
      "whitespace-pre-wrap",
      "[overflow-wrap:anywhere]",
      "text-xs",
      "leading-relaxed"
    )
    expect(pre).toHaveAttribute("dir", "ltr")
    expect(pre.closest("[data-overlayscrollbars]")).toBeNull()

    const code = pre.querySelector("code")!
    expect(code).not.toHaveClass("text-sm")
  })

  it("copies the full command and resets copied state when switching requests", async () => {
    const firstCommand =
      '& "D:\\work\\sample-app\\python.exe" "D:\\work\\sample-app\\qa_verify.py"'
    const secondCommand = "git status -sb"
    const makePermission = (
      requestId: string,
      command: string
    ): PendingPermission => ({
      request_id: requestId,
      tool_call: {
        kind: "execute",
        title: "Run command",
        rawInput: { CommandLine: command },
      },
      options: baseOptions,
    })

    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={makePermission("req-copy-1", firstCommand)}
        onRespond={() => {}}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }))
    await waitFor(() =>
      expect(copyTextToClipboard).toHaveBeenCalledWith(firstCommand)
    )
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={makePermission("req-copy-2", secondCommand)}
          onRespond={() => {}}
        />
      </NextIntlClientProvider>
    )

    expect(
      screen.getByRole("button", { name: "Copy command" })
    ).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull()
  })

  it("contains and clamps long permission option labels without horizontal overflow", () => {
    const onRespond = vi.fn()
    const longLabel =
      "Yes, and don't ask again for commands that start with `& $env:LOCALAPPDATA\\Microsoft\\WindowsApps\\pwsh.exe -NoLogo -NoProfile -NonInteractive -Command { ... }`"
    const permission: PendingPermission = {
      request_id: "req-long-option",
      tool_call: { title: "Run command", kind: "execute" },
      options: [
        { option_id: "allow-once", name: "Yes, proceed", kind: "allow_once" },
        {
          option_id: "allow-prefix",
          name: longLabel,
          kind: "allow_always",
        },
        {
          option_id: "reject",
          name: "No, and tell Codex what to do differently",
          kind: "reject_once",
        },
      ],
    }

    renderWithIntl(
      <PermissionDialog permission={permission} onRespond={onRespond} />
    )

    const button = screen.getByRole("button", { name: longLabel })
    expect(button).toHaveClass(
      "max-w-full",
      "min-w-0",
      "shrink",
      "rounded-2xl",
      "whitespace-normal",
      "[overflow-wrap:anywhere]"
    )
    expect(button).not.toHaveClass("shrink-0", "whitespace-nowrap")
    expect(button).toHaveAttribute("title", longLabel)

    const labelSpan = button.querySelector("span")!
    expect(labelSpan).toHaveClass("min-w-0", "line-clamp-3")

    fireEvent.click(button)
    expect(onRespond).toHaveBeenCalledWith("req-long-option", "allow-prefix")
  })

  it("supports reject with note for non-Antigravity agents and attaches request context by default", async () => {
    const onRejectWithNote = vi.fn().mockResolvedValue(undefined)
    const permission: PendingPermission = {
      request_id: "req-reject-note",
      tool_call: {
        title: "Run command",
        kind: "execute",
        rawInput: { command: "git status | cat", cwd: "D:/work/demo-repo" },
      },
      options: baseOptions,
    }

    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        onRejectWithNote={onRejectWithNote}
        agentType="claude_code"
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Reject with note" }))
    const textarea = screen.getByPlaceholderText(
      "Explain why you rejected this or tell the agent what to do instead…"
    )
    const checkbox = screen.getByRole("checkbox", {
      name: "Include this request",
    })
    expect(checkbox).toBeChecked()

    fireEvent.change(textarea, {
      target: { value: "Skip the pipe and run git status alone." },
    })
    // Shift+Enter and IME composition must not submit.
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true })
    expect(onRejectWithNote).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: "Enter" })
    await waitFor(() => {
      expect(onRejectWithNote).toHaveBeenCalledWith(
        "req-reject-note",
        "reject",
        "> [Rejected permission request] Run command (bash)\n> git status | cat\n> cwd: D:/work/demo-repo\n\nSkip the pipe and run git status alone."
      )
    })
  })

  it("omits reject with note when callback or reject option is absent", () => {
    const permission: PendingPermission = {
      request_id: "req-no-reject",
      tool_call: { title: "ls", kind: "execute" },
      options: [{ option_id: "allow", name: "Allow once", kind: "allow_once" }],
    }

    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        onRejectWithNote={vi.fn()}
      />
    )
    expect(
      screen.queryByRole("button", { name: "Reject with note" })
    ).toBeNull()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={{ ...permission, options: baseOptions }}
          onRespond={() => {}}
        />
      </NextIntlClientProvider>
    )
    expect(
      screen.queryByRole("button", { name: "Reject with note" })
    ).toBeNull()
  })

  it("allows omitting request context, preserves draft on failure, and resets on request change", async () => {
    const onRejectWithNote = vi
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValueOnce(undefined)
    const permission: PendingPermission = {
      request_id: "req-1",
      tool_call: {
        title: "Run command",
        kind: "execute",
        rawInput: { command: "echo hi" },
      },
      options: baseOptions,
    }

    const { rerender } = renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        onRejectWithNote={onRejectWithNote}
        agentType="antigravity"
      />
    )

    // Opening reject-with-note closes the rule drawer.
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    expect(screen.getByPlaceholderText(/command\(git status\)/)).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Reject with note" }))
    expect(
      screen.queryByPlaceholderText(/command\(git status\)/)
    ).not.toBeInTheDocument()

    const checkbox = screen.getByRole("checkbox", {
      name: "Include this request",
    })
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()

    const textarea = screen.getByPlaceholderText(
      "Explain why you rejected this or tell the agent what to do instead…"
    )
    fireEvent.change(textarea, { target: { value: "Try another approach" } })
    fireEvent.click(screen.getByRole("button", { name: "Reject & Send" }))

    await waitFor(() => {
      expect(onRejectWithNote).toHaveBeenCalledWith(
        "req-1",
        "reject",
        "Try another approach"
      )
    })
    expect(await screen.findByRole("alert")).toHaveTextContent(
      enMessages.Folder.chat.permissionDialog.respondFailed
    )
    expect(screen.getByRole("button", { name: "Reject & Send" })).toBeEnabled()
    expect(textarea).toHaveValue("Try another approach")

    // Switching to another queued permission resets the drawer.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PermissionDialog
          permission={{ ...permission, request_id: "req-2" }}
          onRespond={() => {}}
          onRejectWithNote={onRejectWithNote}
          agentType="antigravity"
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(
      screen.queryByPlaceholderText(
        "Explain why you rejected this or tell the agent what to do instead…"
      )
    ).toBeNull()
  })

  it("keeps a refused note for retry without duplicating a host warning", async () => {
    const onRejectWithNote = vi
      .fn()
      .mockRejectedValueOnce(
        new PermissionAnswerRefusedError("handled by host")
      )
      .mockResolvedValueOnce(undefined)
    renderWithIntl(
      <PermissionDialog
        permission={{
          request_id: "req-retry",
          tool_call: {
            kind: "execute",
            title: "Run command",
            rawInput: { command: "echo hi" },
          },
          options: baseOptions,
        }}
        onRespond={() => {}}
        onRejectWithNote={onRejectWithNote}
        agentType="codex"
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Reject with note" }))
    const textarea = screen.getByPlaceholderText(
      "Explain why you rejected this or tell the agent what to do instead…"
    )
    fireEvent.change(textarea, { target: { value: "Try a dry run first" } })
    const send = screen.getByRole("button", { name: "Reject & Send" })
    fireEvent.click(send)
    await waitFor(() => expect(send).toBeEnabled())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(textarea).toHaveValue("Try a dry run first")
    fireEvent.click(send)
    await waitFor(() => expect(textarea).not.toBeInTheDocument())
    expect(onRejectWithNote).toHaveBeenCalledTimes(2)
    expect(onRejectWithNote.mock.calls[1]).toEqual(
      onRejectWithNote.mock.calls[0]
    )
  })

  it("renders backend suggestions, scope explanation, live validation, and broad-rule warning", async () => {
    vi.mocked(acpAntigravityInspectPermissionRules).mockImplementation(
      async ({ draftRule }) => ({
        suggestions: [
          {
            rule: "command(git diff)",
            label_kind: "subcommand",
            risk_level: "safe",
            explanation_kind: "command_subcommand_strict",
            explanation_arg: "git diff",
          },
        ],
        unavailable_reason: null,
        validation: draftRule
          ? {
              syntax_valid: true,
              matches_current: false,
              mismatch_reason: "pattern_mismatch",
              broad_warning: "broad_executable",
              explanation_kind: "command_whole_strict",
              explanation_arg: "pwsh",
            }
          : null,
        completion_context: {
          command_tokens: ["git", "diff"],
          file_paths: [],
          mcp_server: null,
          mcp_tool: null,
          url_host: null,
        },
      })
    )

    const permission: PendingPermission = {
      request_id: "req-inspect",
      tool_call: {
        title: "Run command",
        kind: "execute",
        rawInput: { CommandLine: "git diff --stat" },
      },
      options: baseOptions,
    }

    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
        connectionId="conn-1"
        workspacePath="/repo"
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    await waitFor(() => {
      expect(
        screen.getByText(/Single command starting with git diff/)
      ).toBeInTheDocument()
    })

    const input = screen.getByPlaceholderText(/command\(git status\)/)
    fireEvent.change(input, { target: { value: "command(pwsh)" } })

    await waitFor(() => {
      expect(
        screen.getByText(/Will not match this request:/)
      ).toBeInTheDocument()
    })
    expect(screen.getByText(/Broad rule warning/)).toBeInTheDocument()
    expect(
      screen.getByText(/allows an entire shell, interpreter, or launcher/)
    ).toBeInTheDocument()
  })

  it("shows unavailable reason for compound commands and lets users switch to Deny", async () => {
    recordManualAntigravityApproval("/repo", "command(git push)")
    recordManualAntigravityApproval("/repo", "command(git push)")
    vi.mocked(acpAntigravityInspectPermissionRules).mockImplementation(
      async ({ bucket }) => {
        if (bucket === "deny") {
          return {
            suggestions: [
              {
                rule: "command(git push)",
                label_kind: "subcommand",
                risk_level: "safe",
                explanation_kind: "command_broad_segment",
                explanation_arg: "git push",
              },
            ],
            unavailable_reason: null,
            validation: null,
            completion_context: {
              command_tokens: ["git", "push"],
              file_paths: [],
              mcp_server: null,
              mcp_tool: null,
              url_host: null,
            },
          }
        }
        return {
          suggestions: [],
          unavailable_reason: "compound_or_metachar_command",
          validation: null,
          completion_context: {
            command_tokens: ["cd", "/repo"],
            file_paths: [],
            mcp_server: null,
            mcp_tool: null,
            url_host: null,
          },
        }
      }
    )

    const permission: PendingPermission = {
      request_id: "req-compound",
      tool_call: {
        title: "Run command",
        kind: "execute",
        rawInput: { CommandLine: "cd /repo && git push --force" },
      },
      options: baseOptions,
    }

    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
        connectionId="conn-1"
        workspacePath="/repo"
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Switch to Deny" })
      ).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole("button", { name: "Switch to Deny" }))
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "command(git push)" })
      ).toBeInTheDocument()
    })
    // Deny-bucket suggestions must never leak into Allow shortcuts or proactive promotion.
    expect(
      screen.queryByRole("button", { name: "Allow for session" })
    ).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Allow for project" })
    ).toBeNull()
    expect(screen.queryByText(/Allowed \d+ times manually/)).toBeNull()
  })

  it("offers controlled autocomplete suggestions and proactive promotion after repeated approvals", async () => {
    recordManualAntigravityApproval("/repo", "command(git status)")
    recordManualAntigravityApproval("/repo", "command(git status)")

    vi.mocked(acpAntigravityInspectPermissionRules).mockResolvedValue({
      suggestions: [
        {
          rule: "command(git status)",
          label_kind: "subcommand",
          risk_level: "safe",
          explanation_kind: "command_subcommand_strict",
          explanation_arg: "git status",
        },
      ],
      unavailable_reason: null,
      validation: null,
      completion_context: {
        command_tokens: ["git", "status"],
        file_paths: [],
        mcp_server: "codeg-mcp",
        mcp_tool: "browser_snapshot",
        url_host: null,
      },
    })

    const permission: PendingPermission = {
      request_id: "req-proactive",
      tool_call: {
        title: "git status",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      },
      options: baseOptions,
    }

    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
        connectionId="conn-1"
        workspacePath="/repo"
      />
    )

    await waitFor(() => {
      expect(
        screen.getByText(/Allowed 2 times manually: command\(git status\)/)
      ).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole("button", { name: "Not now" }))
    expect(
      screen.queryByText(/Allowed 2 times manually: command\(git status\)/)
    ).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    const input = screen.getByPlaceholderText(/command\(git status\)/)
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: "mcp(" } })
    const option = await screen.findByRole("option", {
      name: "mcp(codeg-mcp/browser_snapshot)",
    })
    fireEvent.mouseDown(option)
    expect(input).toHaveValue("mcp(codeg-mcp/browser_snapshot)")
  })

  it("gives the rule input a full-width mobile row and blurs cleanly on Enter or drawer close", async () => {
    const permission: PendingPermission = {
      request_id: "req-mobile-rule",
      tool_call: {
        title: "Push PR branch",
        kind: "execute",
        rawInput: {
          CommandLine:
            "node scripts/fork-pr-workflow.mjs push --dir D:/work/codeg-wt/topic",
        },
      },
      options: baseOptions,
    }

    renderWithIntl(
      <PermissionDialog
        permission={permission}
        onRespond={() => {}}
        agentType="antigravity"
        connectionId="conn-1"
        workspacePath="/repo"
      />
    )
    await waitFor(() => {
      expect(acpAntigravityInspectPermissionRules).toHaveBeenCalled()
    })

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    const input = screen.getByPlaceholderText(
      /command\(git status\)/
    ) as HTMLInputElement
    expect(input).toHaveClass("max-sm:h-9", "max-sm:text-base")
    expect(input.parentElement).toHaveClass("max-sm:basis-full")

    // Pressing Done/Enter when no completion list is open dismisses focus cleanly.
    act(() => {
      input.focus()
    })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: "Enter" })
    expect(document.activeElement).not.toBe(input)

    // Closing the rule drawer blurs a focused input before unmounting it.
    act(() => {
      input.focus()
    })
    const blurSpy = vi.spyOn(input, "blur")
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }))
    expect(blurSpy).toHaveBeenCalled()
  })
})
