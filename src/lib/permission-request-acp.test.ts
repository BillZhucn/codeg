import { describe, expect, it } from "vitest"
import { parseQuoteBlocks } from "./message-quote"

import {
  buildPermissionRejectionMessage,
  parsePermissionOptionChanges,
  parsePermissionToolCall,
  suggestAntigravityPermissionRule,
  suggestAntigravityPermissionRules,
  summarizePermissionRequestForQuote,
} from "./permission-request-acp"

function metaWith(changes: unknown[]): Record<string, unknown> {
  return { permission: { version: 1, changes } }
}

describe("parsePermissionOptionChanges", () => {
  it("keeps the agent's description and normalizes every lifetime shape", () => {
    // The six shapes the two adapters emit. claude-agent-acp ≥0.64.1 (#930)
    // spans all of them; codex-acp only ever sends `{scope: "session"}`.
    const changes = parsePermissionOptionChanges(
      metaWith([
        { description: "session", lifetime: { scope: "session" } },
        {
          description: "process",
          lifetime: { scope: "process", storage: "cli_argument" },
        },
        {
          description: "user",
          lifetime: { scope: "persistent", storage: "user" },
        },
        {
          description: "project",
          lifetime: { scope: "persistent", storage: "project" },
        },
        {
          description: "local",
          lifetime: { scope: "persistent", storage: "project_local" },
        },
        // Persistent with a storage this build has never seen: the destination
        // is unknown but "outlives the session" must still reach the user.
        {
          description: "future",
          lifetime: { scope: "persistent", storage: "enterprise_policy" },
        },
      ])
    )
    expect(changes).toEqual([
      { description: "session", scope: "session" },
      { description: "process", scope: "process" },
      { description: "user", scope: "user" },
      { description: "project", scope: "project" },
      { description: "local", scope: "project_local" },
      { description: "future", scope: "persistent" },
    ])
  })

  it("reports no scope when the lifetime is absent, unknown, or malformed", () => {
    const changes = parsePermissionOptionChanges(
      metaWith([
        { description: "no lifetime at all" },
        { description: "explicitly unknown", lifetime: { scope: "unknown" } },
        { description: "scope from the future", lifetime: { scope: "orbit" } },
        { description: "lifetime is not an object", lifetime: 42 },
        { description: "empty lifetime", lifetime: {} },
      ])
    )
    expect(changes.map((c) => c.scope)).toEqual([null, null, null, null, null])
    // The sentence itself still renders — only the duration is withheld.
    expect(changes.map((c) => c.description)).toHaveLength(5)
  })

  it("drops changes without a description but keeps the rest", () => {
    const changes = parsePermissionOptionChanges(
      metaWith([
        { lifetime: { scope: "session" } },
        { description: "   ", lifetime: { scope: "session" } },
        { description: "kept", lifetime: { scope: "session" } },
      ])
    )
    expect(changes).toEqual([{ description: "kept", scope: "session" }])
  })

  it("caps the list and the per-description length", () => {
    const changes = parsePermissionOptionChanges(
      metaWith(
        Array.from({ length: 9 }, (_, i) => ({
          description: `x`.repeat(250) + i,
          lifetime: { scope: "session" },
        }))
      )
    )
    expect(changes).toHaveLength(6)
    expect(changes[0].description).toHaveLength(200)
  })

  it("returns nothing for metadata it does not understand", () => {
    // A future revision may reshape `changes`; showing it half-understood is
    // worse than showing nothing.
    expect(
      parsePermissionOptionChanges({
        permission: { version: 2, changes: [{ description: "nope" }] },
      })
    ).toEqual([])
    expect(
      parsePermissionOptionChanges({ permission: { version: 1, changes: {} } })
    ).toEqual([])
    expect(parsePermissionOptionChanges({ somethingElse: true })).toEqual([])
    expect(parsePermissionOptionChanges(null)).toEqual([])
    expect(parsePermissionOptionChanges(undefined)).toEqual([])
  })

  it("reads codex-acp ≥1.7.0's flat description as one scope-less change", () => {
    // 1.7.0 dropped `changes[]`; MCP elicitation approvals now carry the
    // explanation directly. No lifetime is sent, so no duration is claimed.
    expect(
      parsePermissionOptionChanges({
        permission: {
          version: 1,
          description:
            "Run the tool and remember this choice for this session.",
        },
      })
    ).toEqual([
      {
        description: "Run the tool and remember this choice for this session.",
        scope: null,
      },
    ])
    // `changes[]` still wins where an adapter sends it (claude ≥0.64.1).
    expect(
      parsePermissionOptionChanges({
        permission: {
          version: 1,
          description: "ignored",
          changes: [{ description: "kept", lifetime: { scope: "session" } }],
        },
      })
    ).toEqual([{ description: "kept", scope: "session" }])
    // Same version gate as the structured form.
    expect(
      parsePermissionOptionChanges({
        permission: { version: 2, description: "nope" },
      })
    ).toEqual([])
  })
})

describe("parsePermissionToolCall — request-level _meta.permission", () => {
  it("surfaces the codex reason and prefers its title over the generic one", () => {
    // codex-acp ≥1.7.0, after the backend hoists the request meta onto the
    // card. Before 1.7.0 this sentence WAS `toolCall.title`, so dropping it
    // would be a straight regression on upgrade.
    const parsed = parsePermissionToolCall({
      toolCallId: "command-7",
      kind: "execute",
      status: "pending",
      title: "Run command",
      rawInput: { command: "npm test", cwd: "/workspace" },
      _meta: {
        permission: {
          version: 1,
          title: "Run command?",
          description:
            "The test suite needs to run outside the current sandbox.",
        },
      },
    })
    expect(parsed.reason).toBe(
      "The test suite needs to run outside the current sandbox."
    )
    expect(parsed.description).toBe("Run command?")
    // The standard fields stay authoritative for the action itself.
    expect(parsed.command).toBe("npm test")
    expect(parsed.title).toBe("Run command")
  })

  it("keeps claude's action title ahead of the permission title", () => {
    // `_meta.claudeCode.title` names the ACTION and has always been the
    // heading; the permission block only fills a gap claude does not leave.
    const parsed = parsePermissionToolCall({
      toolCallId: "t1",
      title: "npm test",
      _meta: {
        claudeCode: { title: "Run the test suite" },
        permission: { version: 1, title: "Run command?", description: "why" },
      },
    })
    expect(parsed.description).toBe("Run the test suite")
    expect(parsed.reason).toBe("why")
  })

  it("reports no reason for agents that send none, or a version it cannot read", () => {
    expect(parsePermissionToolCall({ toolCallId: "t1" }).reason).toBeNull()
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        _meta: { permission: { version: 1, title: "Make edits?" } },
      }).reason
    ).toBeNull()
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        _meta: { permission: { version: 2, description: "unreadable" } },
      }).reason
    ).toBeNull()
  })

  it("reads claude's defaultToNo hint under the same version gate", () => {
    // claude-agent-acp ≥0.77.0 forwards the CLI's "must not be approvable by
    // a stray keystroke" hint on the request-level block.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        _meta: {
          permission: { version: 1, title: "Run command?", defaultToNo: true },
        },
      }).defaultToNo
    ).toBe(true)
  })

  it("treats anything but a real defaultToNo:true as absent", () => {
    // This flag only ever makes the card SAFER, so an unreadable shape has to
    // fall back to the ordinary presentation — never claim a hint it did not
    // understand, and never let a missing hint read as "dangerous".
    const cases: unknown[] = [
      { toolCallId: "t1" },
      { toolCallId: "t1", _meta: { permission: { version: 1 } } },
      // Truthy but not boolean.
      {
        toolCallId: "t1",
        _meta: { permission: { version: 1, defaultToNo: "true" } },
      },
      // A revision this build cannot read.
      {
        toolCallId: "t1",
        _meta: { permission: { version: 2, defaultToNo: true } },
      },
    ]
    for (const toolCall of cases) {
      expect(parsePermissionToolCall(toolCall).defaultToNo).toBe(false)
    }
  })
})

describe("parsePermissionToolCall — a sandbox network request", () => {
  it("reads the host only when the request names SandboxNetworkAccess", () => {
    expect(
      parsePermissionToolCall({
        toolCallId: "n1",
        title: "example.com",
        rawInput: { host: " example.com " },
        _meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
      }).networkHost
    ).toBe("example.com")
    const others = [
      // The bare request, before the live call lent it a name.
      { toolCallId: "n1", title: "example.com", rawInput: { host: "x.dev" } },
      // Another tool that takes a host.
      {
        toolCallId: "n2",
        rawInput: { host: "x.dev" },
        _meta: { claudeCode: { toolName: "mcp__net__ping" } },
      },
      // The right tool with no host to name.
      {
        toolCallId: "n3",
        rawInput: { host: "  " },
        _meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
      },
    ]
    for (const toolCall of others) {
      expect(parsePermissionToolCall(toolCall).networkHost).toBeNull()
    }
  })
})

describe("parsePermissionToolCall — a heading must not restate the command", () => {
  // The exact frame claude-agent-acp 0.79.0 (#1070) sends for a shell
  // approval: `toolCall.title` and `_meta.permission.title` are both the raw
  // command, and the model's label is left in `rawInput.description`.
  const shellApproval = (input: Record<string, unknown>, command: string) => ({
    toolCallId: "toolu_01",
    kind: "execute",
    status: "pending",
    title: command,
    rawInput: input,
    content: [
      {
        type: "content",
        content: { type: "text", text: input.description ?? "" },
      },
    ],
    _meta: {
      permission: { version: 1, title: command, description: "Reason: policy" },
    },
  })

  it("shows a command block for shell that opens with a brace or a bracket", () => {
    // These are ordinary shell, not JSON envelopes, and PowerShell is full of
    // the third one. Discarding them left `command` null, so the card rendered
    // NO command block and the only place the command appeared was the
    // truncated single-line heading — the precise failure claude-agent-acp
    // 0.79.0 (#1070) set out to make impossible from the adapter's side.
    for (const command of [
      "[ -f package.json ] && pnpm test",
      "{ npm test; }",
      "[System.Environment]::OSVersion",
    ]) {
      const parsed = parsePermissionToolCall(
        shellApproval({ command, description: "Check the project" }, command)
      )
      expect(parsed.command).toBe(command)
      expect(parsed.description).toBe("Check the project")
    }
  })

  it("shows a command block for a command that writes a patch", () => {
    // `looksLikeDiffPayload` is there to stop the broad outer walk from reading
    // a stringified patch as a command; under `rawInput.command` a heredoc that
    // writes one is still just a command.
    const command =
      "cat <<'EOF' > fix.patch\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\nEOF"
    const parsed = parsePermissionToolCall(
      shellApproval({ command, description: "Write the patch file" }, command)
    )
    expect(parsed.command).toBe(command)
    expect(parsed.description).toBe("Write the patch file")
  })

  it("still unwraps a genuinely stringified argv envelope", () => {
    // The behaviour the brace/bracket check was added for, unchanged: only a
    // string that fails to parse falls through as shell.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: { argv: '["bash","-lc","ls -la"]' },
      }).command
    ).toBe("bash -lc ls -la")
  })

  it("shows the script of codex-acp 2.16.1's wrapped command, not the wrapper", () => {
    // 2.16.1 (#821) sends the command Codex runs, as its live start and the
    // approval measured: `/bin/zsh -lc '<script>'`.
    const codex = (command: string) =>
      parsePermissionToolCall({
        toolCallId: "call_1",
        title: "touch /tmp/x",
        rawInput: { command, cwd: "/w" },
      }).command
    expect(codex("/bin/zsh -lc 'cat first.test; cat second.test'")).toBe(
      "cat first.test; cat second.test"
    )
    // A script holding `'` comes double-quoted, `\` escaped (codex-acp's own
    // approval fixture).
    expect(
      codex(
        `/private/var/run/current-system/sw/bin/zsh -lc "printf '%s\\\\n' 'codex-acp approval display test'"`
      )
    ).toBe(`printf '%s\\n' 'codex-acp approval display test'`)
    // Anything but exactly one quoted word stays as it runs.
    expect(codex("/bin/zsh -lc 'a' && rm -rf /tmp/b")).toBe(
      "/bin/zsh -lc 'a' && rm -rf /tmp/b"
    )
    expect(codex(`/bin/bash -lc "echo $HOME"`)).toBe(
      `/bin/bash -lc "echo $HOME"`
    )
    expect(codex("bash -lc 'ls'")).toBe("bash -lc 'ls'")
    // Nothing may hide in front of the shell's path.
    expect(codex("/bin/date;/bin/sh -c 'pwd'")).toBe(
      "/bin/date;/bin/sh -c 'pwd'"
    )
    // An argv joined into one line has lost its quoting: shown as joined.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: { argv: ["/bin/sh", "-c", "'echo hello'"] },
      }).command
    ).toBe("/bin/sh -c 'echo hello'")
  })

  it("previews a change of leading or trailing whitespace only", () => {
    // claude-agent-acp 0.118.1 (#1857) sends a Write's old text in its
    // approval: dropping a leading tab column is a real change.
    const parsed = parsePermissionToolCall({
      toolCallId: "t1",
      kind: "edit",
      rawInput: { file_path: "/w/a.tsv", content: "value\n" },
      content: [
        {
          type: "diff",
          path: "/w/a.tsv",
          oldText: "\tvalue\n",
          newText: "value\n",
        },
      ],
    })
    expect(parsed.diffPreview).not.toBeNull()
    expect(parsed.additions + parsed.deletions).toBeGreaterThan(0)
    // A tab added at a line's end stays in the preview.
    const added = parsePermissionToolCall({
      toolCallId: "t1",
      kind: "edit",
      content: [
        {
          type: "diff",
          path: "/w/a.tsv",
          oldText: "value\t\n",
          newText: "value\t\t\n",
        },
      ],
    })
    expect(added.diffPreview?.split("\n")).toContain("+value\t\t")
  })

  it("keeps the description of a command whose title is it, wrapper and all", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "t1",
      kind: "execute",
      title: "/bin/bash -lc 'npm test'",
      rawInput: {
        command: "/bin/bash -lc 'npm test'",
        description: "Run tests",
      },
      _meta: { permission: { title: "/bin/bash -lc 'npm test'" } },
    })
    expect(parsed.command).toBe("npm test")
    expect(parsed.description).toBe("Run tests")
  })

  it("keeps an unreadable outer payload out of the command block", () => {
    // Nothing named this a command, so the conservative reading stands.
    expect(
      parsePermissionToolCall({ toolCallId: "t1", rawInput: "{not json" })
        .command
    ).toBeNull()
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: { input: "*** Begin Patch\n*** Update File: x.ts\n" },
      }).command
    ).toBeNull()
  })

  it("does not let a command key launder a generic payload into a command", () => {
    // `args` names a command on some agents and is a plain MCP argument bag on
    // others, so the leaf under it only counts when `args` itself IS the
    // string. A false command here would also suppress the card's description
    // block, trading a useful sentence for a tool argument dressed as shell.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: { args: { payload: '{"query":"hello"}' } },
      }).command
    ).toBeNull()
    // Directly under the key, but a well-formed envelope carrying no command.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: { args: '{"a":1}' },
      }).command
    ).toBeNull()
    // The diff guard likewise stops at the first wrapper hop.
    expect(
      parsePermissionToolCall({
        toolCallId: "t1",
        rawInput: {
          command: { input: "*** Begin Patch\n*** Update File: x\n" },
        },
      }).command
    ).toBeNull()
  })

  it("takes the model's label back when the meta heading IS the command", () => {
    const parsed = parsePermissionToolCall(
      shellApproval(
        { command: "pnpm test", description: "Run the test suite" },
        "pnpm test"
      )
    )
    // Without this the heading and the command block below it both read
    // "pnpm test", and "Run the test suite" never appears on the card at all.
    expect(parsed.description).toBe("Run the test suite")
    expect(parsed.command).toBe("pnpm test")
    expect(parsed.title).toBe("pnpm test")
    expect(parsed.reason).toBe("Reason: policy")
  })

  it("holds for a multi-line command, which is where a squashed heading is worst", () => {
    const command = 'set -e\nfor f in *.ts; do\n  echo "$f"\ndone'
    const parsed = parsePermissionToolCall(
      shellApproval(
        { command, description: "List the TypeScript files" },
        command
      )
    )
    expect(parsed.description).toBe("List the TypeScript files")
    expect(parsed.command).toBe(command)
  })

  it("keeps the command as the heading when the model supplied no label", () => {
    // Nothing better exists, and a heading is still better than none.
    const parsed = parsePermissionToolCall(
      shellApproval({ command: "ls -la" }, "ls -la")
    )
    expect(parsed.description).toBe("ls -la")
  })

  it("does not promote a label that merely repeats the command", () => {
    const parsed = parsePermissionToolCall(
      shellApproval({ command: "ls -la", description: "ls -la" }, "ls -la")
    )
    expect(parsed.description).toBe("ls -la")
  })

  it("bounds an agent-authored label before it becomes a heading", () => {
    const parsed = parsePermissionToolCall(
      shellApproval({ command: "ls", description: "x".repeat(5_000) }, "ls")
    )
    expect(parsed.description).toHaveLength(200)
  })

  it("leaves every heading that says something the command block does not", () => {
    // codex-acp ≥1.7.0: four fixed titles, none of them the command.
    expect(
      parsePermissionToolCall({
        toolCallId: "command-7",
        title: "Run command",
        rawInput: { command: "npm test", description: "ignored here" },
        _meta: { permission: { version: 1, title: "Run command?" } },
      }).description
    ).toBe("Run command?")
    // claude ≤0.78.0, whose `_meta.permission.title` already WAS the label.
    expect(
      parsePermissionToolCall({
        toolCallId: "toolu_01",
        title: "Run the test suite",
        rawInput: { command: "pnpm test", description: "Run the test suite" },
        _meta: { permission: { version: 1, title: "Run the test suite" } },
      }).description
    ).toBe("Run the test suite")
    // A non-command card is untouched: no command, nothing to collide with.
    expect(
      parsePermissionToolCall({
        toolCallId: "toolu_02",
        title: "Write src/a.ts",
        rawInput: { file_path: "src/a.ts", content: "x" },
        _meta: { permission: { version: 1, title: "Write src/a.ts" } },
      }).description
    ).toBe("Write src/a.ts")
  })
})

describe("parsePermissionToolCall — the generic list of input fields", () => {
  it("lists every field, a nested object's under its key, and keeps a wrapper's siblings", () => {
    // A tool whose own parameter is named `arguments`, beside an exact copy
    // of it: nothing is unwrapped away, so nothing goes unseen.
    const parsed = parsePermissionToolCall({
      title: "codeg-mcp_bot_message",
      kind: "other",
      rawInput: {
        arguments: { x: 1 },
        x: 1,
        text: "one\ntwo",
        tags: ["a", "b"],
        empty: {},
      },
      _meta: { prompt: "Writing to Dev", is_mcp_tool_call: true },
    })
    expect(parsed.inputFields).toEqual([
      { path: ["arguments", "x"], value: "1", multiline: false },
      { path: ["x"], value: "1", multiline: false },
      { path: ["text"], value: "one\ntwo", multiline: true },
      { path: ["tags"], value: '[\n  "a",\n  "b"\n]', multiline: true },
      { path: ["empty"], value: "{}", multiline: false },
    ])
    expect(parsed.inputNote).toBe("Writing to Dev")
  })

  it("keeps a field named with a dot apart from a nested field", () => {
    const parsed = parsePermissionToolCall({
      rawInput: { "target.name": "a", target: { name: "b" } },
    })
    expect(parsed.inputFields.map((f) => f.path)).toEqual([
      ["target.name"],
      ["target", "name"],
    ])
  })

  it("lists nothing for an input that is not an object, or too large to list", () => {
    expect(parsePermissionToolCall({ rawInput: "ls" }).inputFields).toEqual([])
    expect(parsePermissionToolCall({ rawInput: {} }).inputFields).toEqual([])
    const many: Record<string, number> = {}
    for (let i = 0; i < 41; i += 1) many[`k${i}`] = i
    expect(parsePermissionToolCall({ rawInput: many }).inputFields).toEqual([])
  })
})

describe("parsePermissionToolCall — several diff blocks for one file", () => {
  it("joins them as hunks of one edit instead of keeping the first", () => {
    // agy 1.5.22 previews a multi-site `edit_file` one block per edit.
    const parsed = parsePermissionToolCall({
      toolCallId: "x",
      kind: "edit",
      title: "File new.txt",
      rawInput: {
        Path: "/w/new.txt",
        Edits: [
          { Target: "alpha", Replacement: "ALPHA" },
          { Target: "epsilon", Replacement: "EPSILON" },
        ],
      },
      locations: [{ path: "/w/new.txt" }],
      content: [
        {
          type: "diff",
          path: "/w/new.txt",
          oldText: "alpha",
          newText: "ALPHA",
        },
        {
          type: "diff",
          path: "/w/new.txt",
          oldText: "epsilon",
          newText: "EPSILON",
        },
      ],
    })
    expect(parsed.fileChanges).toHaveLength(1)
    expect(parsed.fileChanges[0].oldText).toBe("alpha\n⋯\nepsilon")
    expect(parsed.fileChanges[0].newText).toBe("ALPHA\n⋯\nEPSILON")
    expect(parsed.diffPreview).toContain("-epsilon")
    expect(parsed.diffPreview).toContain("+EPSILON")
    // One hunk per block: the separator is not shown as a change.
    expect(parsed.diffPreview).not.toContain("⋯")
    expect(parsed.diffPreview?.match(/^@@ /gm)).toHaveLength(2)
    expect(parsed.additions).toBe(2)
    expect(parsed.deletions).toBe(2)
  })
})

describe("parsePermissionToolCall — Antigravity autoReview and CommandLine", () => {
  it("extracts _meta.antigravity.autoReview and PascalCase CommandLine/Cwd", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "agy-1",
      kind: "execute",
      title: "git push origin HEAD",
      rawInput: {
        CommandLine: "git push origin HEAD",
        Cwd: "C:\\work\\demo-repo",
      },
      _meta: {
        antigravity: {
          autoReview: {
            decision: "escalated",
            mode: "auto",
            trigger: "unsandboxed_command",
          },
        },
      },
    })
    expect(parsed.command).toBe("git push origin HEAD")
    expect(parsed.cwd).toBe("C:\\work\\demo-repo")
    expect(parsed.autoReview).toEqual({
      decision: "escalated",
      mode: "auto",
      trigger: "unsandboxed_command",
    })
  })

  it("falls back to reason inside autoReview and returns null when absent", () => {
    expect(
      parsePermissionToolCall({ toolCallId: "plain" }).autoReview
    ).toBeNull()
    expect(
      parsePermissionToolCall({
        toolCallId: "r",
        _meta: {
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "accept-edits",
              reason: "x".repeat(250),
            },
          },
        },
      }).autoReview
    ).toEqual({
      decision: "escalated",
      mode: "accept-edits",
      trigger: "x".repeat(200),
    })
  })
})

describe("suggestAntigravityPermissionRule", () => {
  it("suggests command rules with subcommand for developer CLIs and binary for others", () => {
    expect(
      suggestAntigravityPermissionRule({
        kind: "execute",
        rawInput: { CommandLine: "git status -sb" },
      })
    ).toBe("command(git status)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "execute",
        rawInput: { command: "cargo test -p codeg-acp" },
      })
    ).toBe("command(cargo test)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "execute",
        rawInput: { CommandLine: 'pwsh -NoLogo -Command "git diff"' },
      })
    ).toBe("command(git diff)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "execute",
        rawInput: {
          command: '"C:\\Program Files\\Git\\cmd\\git.exe" -C /repo log',
        },
      })
      // Allow rules compare the executable word itself, so a path-qualified
      // binary keeps its path (a bare `git` rule would never match it).
    ).toBe('command("C:/Program Files/Git/cmd/git.exe" -C /repo log)')
  })

  it("puts the most specific rule first and never suggests a whole shell or interpreter", () => {
    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "python3 -c \"import os; os.remove('x')\"" },
      })
      // The exact rule would contain `)`, which rule syntax cannot hold, and
      // `command(python3)` would allow any script: nothing is suggested.
    ).toEqual([])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "python3 scripts/build.py --fast" },
      })
    ).toEqual([
      { rule: "command(python3 scripts/build.py --fast)", labelKind: "exact" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "pwsh -NoProfile -File build.ps1" },
      })
    ).toEqual([
      { rule: "command(pwsh -NoProfile -File build.ps1)", labelKind: "exact" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: {
          CommandLine: "wsl -d Ubuntu -- my-test-runner C:/work/demo-repo all",
        },
      })
    ).toEqual([
      {
        rule: "command(wsl -d Ubuntu -- my-test-runner C:/work/demo-repo all)",
        labelKind: "exact",
      },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "bash" },
      })
    ).toEqual([])

    // A non-interpreter tool still offers the whole-command rule, last.
    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "rg --files src" },
      })
    ).toEqual([
      { rule: "command(rg --files src)", labelKind: "exact" },
      { rule: "command(rg)", labelKind: "command" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "./git status" },
      })
    ).toEqual([
      { rule: "command(./git status)", labelKind: "subcommand" },
      { rule: "command(./git)", labelKind: "command" },
    ])
  })

  it("keeps code-running CLIs and malformed words out of broad rules", () => {
    const rules = (CommandLine: string) =>
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine },
      }).map((s) => s.rule)

    // python has no sub-commands: only the exact command.
    expect(rules("python3 build.py --fast")).toEqual([
      "command(python3 build.py --fast)",
    ])
    // Launchers and agent CLIs are never allowed whole.
    expect(rules("timeout 30 git status")).toEqual([
      "command(timeout 30 git status)",
    ])
    expect(rules("agy -p hello")).toEqual(["command(agy -p hello)"])
    // `uv run` runs anything: no `command(uv run)` or `command(uv)`.
    expect(rules("uv run pytest -q")).toEqual(["command(uv run pytest -q)"])
    expect(rules("uv sync --frozen")).toEqual([
      "command(uv sync)",
      "command(uv sync --frozen)",
    ])
    expect(rules("docker run --rm alpine")).toEqual([
      "command(docker run --rm alpine)",
    ])
    // Unclosed quotes and quoted bare names never become rules.
    expect(rules('foo"bar baz')).toEqual([])
    expect(rules("git log --format='%h")).toEqual([])
  })

  it("suggests nothing for a command with typographic quotes", () => {
    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: {
          CommandLine: 'git status "a\u201c; Remove-Item C:\\x; \u201c"',
        },
      })
    ).toEqual([])
  })

  it("suggests mcp rules for lazy call_mcp_tool, eager agy mcp_* and colon/hyphen shapes", () => {
    expect(
      suggestAntigravityPermissionRule({
        kind: "execute",
        title: "MCP Tool check_user_feedback",
        rawInput: { ServerName: "codeg-mcp", ToolName: "check_user_feedback" },
      })
    ).toBe("mcp(codeg-mcp/check_user_feedback)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "other",
        title: "Run mcp_codeg-mcp_delegate_to_agent",
        rawInput: { task: "analyze" },
      })
    ).toBe("mcp(codeg-mcp/delegate_to_agent)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "other",
        title: "mcp_codeg-mcp_check_user_feedback",
        rawInput: {},
      })
    ).toBe("mcp(codeg-mcp/check_user_feedback)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "other",
        title: "context7: query-docs",
        rawInput: { query: "react" },
      })
    ).toBe("mcp(context7/query-docs)")
  })

  it("suggests normalized file and url rules and null when unsupported", () => {
    expect(
      suggestAntigravityPermissionRule({
        kind: "read",
        rawInput: { Path: "C:\\work\\demo-repo\\.env" },
      })
    ).toBe("read_file(C:/work/demo-repo/.env)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "edit",
        locations: [{ path: "C:\\work\\demo-repo\\src\\app.ts" }],
      })
    ).toBe("write_file(C:/work/demo-repo/src/app.ts)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "fetch",
        rawInput: { url: "https://antigravity.google/docs/permissions.md" },
      })
    ).toBe("read_url(https://antigravity.google/docs/permissions.md)")

    expect(
      suggestAntigravityPermissionRule({
        kind: "switch_mode",
        rawInput: { modeId: "auto" },
      })
    ).toBeNull()
  })

  it("returns multi-granularity chips, refuses chained commands, and parses highRiskGuard", () => {
    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "git status -sb" },
      })
    ).toEqual([
      { rule: "command(git status)", labelKind: "subcommand" },
      { rule: "command(git status -sb)", labelKind: "exact" },
      { rule: "command(git)", labelKind: "command" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine: "git status && rm -rf /tmp/x" },
      })
    ).toEqual([])

    expect(
      suggestAntigravityPermissionRules({
        kind: "other",
        title: "Run mcp_codeg-mcp_overview",
        rawInput: {},
      })
    ).toEqual([
      { rule: "mcp(codeg-mcp/overview)", labelKind: "mcp_tool" },
      { rule: "mcp(codeg-mcp/*)", labelKind: "mcp_server" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "edit",
        locations: [{ path: "C:\\work\\demo-repo\\src\\app.ts" }],
      })
    ).toEqual([
      { rule: "write_file(C:/work/demo-repo/src/app.ts)", labelKind: "file" },
      { rule: "write_file(C:/work/demo-repo/src/)", labelKind: "directory" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "fetch",
        rawInput: { url: "https://antigravity.google/docs/permissions.md" },
      })
    ).toEqual([
      {
        rule: "read_url(https://antigravity.google/docs/permissions.md)",
        labelKind: "url",
      },
      { rule: "read_url(antigravity.google)", labelKind: "url_host" },
    ])

    const parsedGuard = parsePermissionToolCall({
      toolCallId: "hr-1",
      kind: "execute",
      _meta: {
        codeg: {
          highRiskGuard: {
            code: "destructive_git",
            reason: "Force push affects remote history.",
          },
        },
      },
    })
    expect(parsedGuard.highRiskGuard).toEqual({
      code: "destructive_git",
      reason: "Force push affects remote history.",
    })
  })
})

describe("parsePermissionToolCall — extraInputFields and Antigravity toolSummary", () => {
  it("promotes Antigravity toolSummary when title repeats CommandLine and keeps non-duplicate flags", () => {
    const command =
      'gh release download v0.54.7 --repo BillZhucn/codeg -p "codeg_0.54.7_x64-setup.exe" --dir C:\\work\\demo-repo\\dist --clobber'
    const parsed = parsePermissionToolCall({
      toolCallId: "agy-run-1",
      kind: "execute",
      title: command,
      rawInput: {
        CommandLine: command,
        BypassSandbox: true,
        WaitMsBeforeAsync: 5000,
        NotificationTimeoutSeconds: 60,
        toolSummary: "Download release installer",
      },
    })

    expect(parsed.description).toBe("Download release installer")
    expect(parsed.command).toBe(command)
    expect(parsed.extraInputFields).toEqual([
      { path: ["BypassSandbox"], value: "true", multiline: false },
      { path: ["WaitMsBeforeAsync"], value: "5000", multiline: false },
      { path: ["NotificationTimeoutSeconds"], value: "60", multiline: false },
    ])
  })

  it("keeps args when command already supplied the command block", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "cmd-args",
      kind: "execute",
      title: "Run git",
      rawInput: {
        command: "git",
        args: ["push", "origin", "HEAD"],
      },
    })

    expect(parsed.command).toBe("git")
    expect(parsed.extraInputFields).toEqual([
      {
        path: ["args"],
        value: '[\n  "push",\n  "origin",\n  "HEAD"\n]',
        multiline: true,
      },
    ])
  })

  it("deduplicates Path on file reads while keeping StartLine and EndLine", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "agy-read",
      kind: "read",
      title: "Read .env",
      locations: [{ path: "C:\\work\\demo-repo\\.env" }],
      rawInput: {
        Path: "C:\\work\\demo-repo\\.env",
        StartLine: 1,
        EndLine: 40,
      },
    })

    expect(parsed.fileChanges).toHaveLength(1)
    expect(parsed.diffPreview).toBeNull()
    expect(parsed.extraInputFields).toEqual([
      { path: ["StartLine"], value: "1", multiline: false },
      { path: ["EndLine"], value: "40", multiline: false },
    ])
  })

  it("deduplicates rendered diff fields on file edits/writes while keeping extra flags", () => {
    const claudeEdit = parsePermissionToolCall({
      toolCallId: "claude-edit",
      kind: "edit",
      title: "Edit src/a.ts",
      rawInput: {
        file_path: "src/a.ts",
        old_string: "const a = 1",
        new_string: "const a = 2",
        _start_line: 10,
        replace_all: true,
      },
    })
    expect(claudeEdit.diffPreview).toContain("-const a = 1")
    expect(claudeEdit.extraInputFields).toEqual([
      { path: ["replace_all"], value: "true", multiline: false },
    ])

    const agyWrite = parsePermissionToolCall({
      toolCallId: "agy-write",
      kind: "edit",
      title: "Write src/b.ts",
      locations: [{ path: "src/b.ts" }],
      rawInput: {
        Path: "src/b.ts",
        Content: "export const b = 1\n",
        Overwrite: true,
      },
      content: [
        {
          type: "diff",
          path: "src/b.ts",
          oldText: "",
          newText: "export const b = 1\n",
        },
      ],
    })
    expect(agyWrite.diffPreview).toContain("+export const b = 1")
    expect(agyWrite.extraInputFields).toEqual([
      { path: ["Overwrite"], value: "true", multiline: false },
    ])
  })

  it("leaves extraInputFields empty for Claude Bash when only command and heading description exist", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "req-desc",
      kind: "execute",
      title: "git diff",
      rawInput: { command: "git diff", description: "Show current diff" },
      _meta: { claudeCode: { toolName: "Bash", title: "Show current diff" } },
    })

    expect(parsed.description).toBe("Show current diff")
    expect(parsed.extraInputFields).toEqual([])
  })

  it("skips a heading candidate equal to command and promotes later toolSummary", () => {
    const parsed = parsePermissionToolCall({
      toolCallId: "agy-fallback-label",
      kind: "execute",
      title: "ls -la",
      rawInput: {
        CommandLine: "ls -la",
        description: "ls -la",
        toolSummary: "List files",
      },
    })

    expect(parsed.description).toBe("List files")
    expect(parsed.extraInputFields).toEqual([])
  })
})

describe("suggestAntigravityPermissionRules — Rust matcher parity", () => {
  it("refuses unmatchable shell globs, variables, ANSI-C quotes, and trailing backslashes", () => {
    const rules = (CommandLine: string) =>
      suggestAntigravityPermissionRules({
        kind: "execute",
        rawInput: { CommandLine },
      }).map((s) => s.rule)

    expect(rules("ls src/*.ts")).toEqual([])
    expect(rules("ls file?.txt")).toEqual([])
    expect(rules("ls [ab].ts")).toEqual([])
    expect(rules('echo "$HOME"')).toEqual([])
    expect(rules("echo $HOME")).toEqual([])
    expect(rules("echo {a,b}")).toEqual([])
    expect(rules("echo $'hi'")).toEqual([])
    expect(rules("echo foo\\")).toEqual([])
    // Quoted globs remain safe and match Rust strict allow.
    expect(rules('rg "*.ts" src')).toEqual([
      'command(rg "*.ts" src)',
      "command(rg)",
    ])
  })

  it("maps search kind, Antigravity path keys, PascalCase Url, and MCP tools with path args", () => {
    expect(
      suggestAntigravityPermissionRules({
        kind: "search",
        rawInput: { SearchPath: "C:\\work\\demo-repo\\src\\app.ts" },
      })
    ).toEqual([
      { rule: "read_file(C:/work/demo-repo/src/app.ts)", labelKind: "file" },
      { rule: "read_file(C:/work/demo-repo/src/)", labelKind: "directory" },
    ])

    expect(
      suggestAntigravityPermissionRule({
        kind: "read",
        rawInput: { AbsolutePath: "C:\\work\\demo-repo\\README.md" },
      })
    ).toBe("read_file(C:/work/demo-repo/README.md)")

    expect(
      suggestAntigravityPermissionRules({
        kind: "fetch",
        rawInput: { Url: "https://antigravity.google/docs/guide" },
      })
    ).toEqual([
      {
        rule: "read_url(https://antigravity.google/docs/guide)",
        labelKind: "url",
      },
      { rule: "read_url(antigravity.google)", labelKind: "url_host" },
    ])

    expect(
      suggestAntigravityPermissionRules({
        kind: "other",
        title: "Run mcp_github_get_file",
        rawInput: { path: "README.md" },
      })
    ).toEqual([
      { rule: "mcp(github/get_file)", labelKind: "mcp_tool" },
      { rule: "mcp(github/*)", labelKind: "mcp_server" },
    ])
  })
})

describe("summarizePermissionRequestForQuote & buildPermissionRejectionMessage", () => {
  it("formats command and cwd cleanly and produces a parseable blockquote", () => {
    const parsed = parsePermissionToolCall({
      title: "Run command",
      kind: "execute",
      rawInput: {
        command: "git log\n| head -n 20",
        cwd: "D:/work/demo-repo",
      },
    })

    expect(summarizePermissionRequestForQuote(parsed)).toEqual([
      "Run command (bash)",
      "git log | head -n 20",
      "cwd: D:/work/demo-repo",
    ])

    const msg = buildPermissionRejectionMessage(
      parsed,
      "  Use git log -n 20 instead  ",
      { headerLabel: "Rejected permission request" }
    )
    expect(msg).toBe(
      "> [Rejected permission request] Run command (bash)\n> git log | head -n 20\n> cwd: D:/work/demo-repo\n\nUse git log -n 20 instead"
    )

    const blocks = parseQuoteBlocks(msg)
    expect(blocks).toHaveLength(2)
    expect(blocks[0].kind).toBe("quote")
    expect(blocks[1]).toEqual({
      kind: "text",
      text: "Use git log -n 20 instead",
    })
  })

  it("summarizes file changes with truncation past three files", () => {
    const parsed = parsePermissionToolCall({
      title: "Edit files",
      kind: "edit",
      locations: [
        { path: "src/a.ts" },
        { path: "src/b.ts" },
        { path: "src/c.ts" },
        { path: "src/d.ts" },
        { path: "src/e.ts" },
      ],
    })
    expect(summarizePermissionRequestForQuote(parsed)).toEqual([
      "Edit files",
      "src/a.ts, src/b.ts, src/c.ts (+2 more)",
    ])
  })

  it("summarizes networkHost, url/query, modeTarget, and generic inputFields", () => {
    const networkParsed = parsePermissionToolCall({
      title: "Network",
      kind: "fetch",
      _meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
      rawInput: { host: "api.example.com" },
    })
    expect(summarizePermissionRequestForQuote(networkParsed)).toEqual([
      "Network access (webfetch)",
      "host: api.example.com",
    ])

    const webParsed = parsePermissionToolCall({
      title: "Web fetch",
      kind: "fetch",
      rawInput: {
        url: "https://example.com/docs",
        query: "permission rules",
      },
    })
    expect(summarizePermissionRequestForQuote(webParsed)).toEqual([
      "Web fetch (webfetch)",
      "url: https://example.com/docs",
      "query: permission rules",
    ])

    const inputParsed = parsePermissionToolCall({
      title: "mcp_demo_run",
      kind: "other",
      rawInput: { target: "alpha", retry: 2, dryRun: true, extra: "ignored" },
    })
    expect(summarizePermissionRequestForQuote(inputParsed)).toEqual([
      "mcp_demo_run (tool)",
      "target=alpha, retry=2, dryRun=true",
    ])
  })

  it("caps total summary length at 320 chars and supports omitting context", () => {
    const parsed = parsePermissionToolCall({
      title: "Run command",
      kind: "execute",
      rawInput: {
        command: "echo " + "x".repeat(400),
        cwd: "D:/very/long/" + "segment/".repeat(30),
      },
    })
    const summary = summarizePermissionRequestForQuote(parsed)
    expect(summary.join("\n").length).toBeLessThanOrEqual(320)
    expect(
      buildPermissionRejectionMessage(parsed, "  no thanks  ", {
        includeRequestContext: false,
      })
    ).toBe("no thanks")
    expect(buildPermissionRejectionMessage(parsed, "   ")).toBe("")
  })

  it("omits duplicate command line when heading already equals the command", () => {
    const parsed = parsePermissionToolCall({
      title: "git status",
      kind: "execute",
      rawInput: {
        command: "git status",
        cwd: "D:/work/demo-repo",
      },
    })
    expect(summarizePermissionRequestForQuote(parsed)).toEqual([
      "git status (bash)",
      "cwd: D:/work/demo-repo",
    ])
  })
})
