import { describe, expect, it } from "vitest"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import {
  extractCodexExternalSessionsFromText,
  extractCodexExternalSessionsFromToolCall,
  parseCodexExternalSessionsFromMeta,
  resolveCodexExternalSessions,
} from "./codex-external-session"

const ID_A = "01a299f4-bb52-7801-b252-7b98e76ee8aa"
const ID_A_UPPER = "01A299F4-BB52-7801-B252-7B98E76EE8AA"
const ID_B = "01a29aa1-f0e5-7873-9f67-6af5057b4b20"

describe("parseCodexExternalSessionsFromMeta", () => {
  it("reads single and multiple entries, normalizes case, and dedupes preferring companion", () => {
    expect(
      parseCodexExternalSessionsFromMeta({
        codexExternalSession: {
          childSessionId: ID_A_UPPER,
          origin: "companion",
        },
      })
    ).toEqual([{ sessionId: ID_A, origin: "companion" }])

    expect(
      parseCodexExternalSessionsFromMeta({
        codexExternalSession: { childSessionId: ID_B, origin: "exec" },
        codexExternalSessions: [
          { childSessionId: ID_B, origin: "exec" },
          { childSessionId: ID_B, origin: "companion" },
          { childSessionId: "not-a-uuid", origin: "exec" },
          { childSessionId: ID_A, origin: "exec" },
        ],
      })
    ).toEqual([
      { sessionId: ID_B, origin: "companion" },
      { sessionId: ID_A, origin: "exec" },
    ])
  })
})

describe("extractCodexExternalSessionsFromText", () => {
  it("extracts companion banners and gated json/resume markers", () => {
    expect(
      extractCodexExternalSessionsFromText(
        null,
        `[codex] Thread ready (${ID_A_UPPER}).\n[codex] Resumed thread (${ID_B}).`,
        false
      )
    ).toEqual([
      { sessionId: ID_A, origin: "companion" },
      { sessionId: ID_B, origin: "companion" },
    ])

    expect(
      extractCodexExternalSessionsFromText(
        "cat state.json",
        `{"threadId":"${ID_A}"}`,
        false
      )
    ).toEqual([])

    expect(
      extractCodexExternalSessionsFromText(
        "node scripts/codex-companion.mjs task --json",
        `{"threadId":"${ID_A}"}`,
        false
      )
    ).toEqual([{ sessionId: ID_A, origin: "companion" }])
  })

  it("rejects unrelated session id lines without codex exec command or banner", () => {
    expect(
      extractCodexExternalSessionsFromText(
        'node -e "console.log(1)"',
        `session id: ${ID_B}\n`,
        false
      )
    ).toEqual([])

    expect(
      extractCodexExternalSessionsFromText(
        "codex -a never exec -s read-only",
        `session id: ${ID_B}\n`,
        false
      )
    ).toEqual([{ sessionId: ID_B, origin: "exec" }])

    expect(
      extractCodexExternalSessionsFromText(
        null,
        `OpenAI Codex v0.179.0\nsession id: ${ID_B}\n`,
        false
      )
    ).toEqual([{ sessionId: ID_B, origin: "exec" }])
  })
})

describe("extractCodexExternalSessionsFromToolCall / resolveCodexExternalSessions", () => {
  it("falls back to inner agent tool calls and output when meta is absent", () => {
    const part: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "agent-1",
      toolName: "Agent",
      input: JSON.stringify({
        subagent_type: "codex:codex-rescue",
        description: "rescue build",
      }),
      state: "output-available",
      output: `[codex] Thread ready (${ID_A}).`,
      agentStats: {
        tool_calls: [
          {
            tool_name: "Bash",
            input_preview: JSON.stringify({
              command: "node scripts/codex-companion.mjs task",
            }),
            output_preview: `{"threadId":"${ID_B}"}`,
            is_error: false,
          },
        ],
      },
    }
    expect(extractCodexExternalSessionsFromToolCall(part)).toEqual([
      { sessionId: ID_B, origin: "companion" },
      { sessionId: ID_A, origin: "companion" },
    ])

    // Non-shell or non-codex inner tool calls quoting banners must not match.
    const noisyExplore: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "agent-noisy",
      toolName: "Agent",
      input: JSON.stringify({
        subagent_type: "Explore",
        description: "search logs",
      }),
      state: "output-available",
      output: "Checked parser files.",
      agentStats: {
        tool_calls: [
          {
            tool_name: "Read",
            input_preview: JSON.stringify({ file_path: "rollout.log" }),
            output_preview: `[codex] Thread ready (${ID_A}).\nOpenAI Codex\nsession id: ${ID_B}\n`,
            is_error: false,
          },
          {
            tool_name: "Bash",
            input_preview: JSON.stringify({ command: "git diff" }),
            output_preview: `[codex] Thread ready (${ID_A}).\nOpenAI Codex\nsession id: ${ID_B}\n`,
            is_error: false,
          },
        ],
      },
    }
    expect(extractCodexExternalSessionsFromToolCall(noisyExplore)).toEqual([])
  })

  it("strictly requires codex command line on shell tool calls", () => {
    const nonCodex: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-1",
      toolName: "run_command",
      input: JSON.stringify({ CommandLine: "echo test" }),
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(nonCodex)).toEqual([])

    const codexExec: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-2",
      toolName: "run_command",
      input: JSON.stringify({
        CommandLine: 'codex -a never exec -s read-only "check"',
      }),
      state: "output-available",
      output: `session id: ${ID_B}\n`,
    }
    expect(resolveCodexExternalSessions(null, codexExec)).toEqual([
      { sessionId: ID_B, origin: "exec" },
    ])

    // Codex history parser stores `exec_command.input_preview` as a bare cmd string.
    const bareExecCommand: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-bare-1",
      toolName: "exec_command",
      input: 'codex -a never exec -s read-only "audit"',
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(bareExecCommand)).toEqual([
      { sessionId: ID_B, origin: "exec" },
    ])

    const nonCodexBareCommand: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-bare-2",
      toolName: "exec_command",
      input: "git diff",
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(
      extractCodexExternalSessionsFromToolCall(nonCodexBareCommand)
    ).toEqual([])

    const jsonWithoutCommand: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-json-nocmd",
      toolName: "exec_command",
      input: JSON.stringify({ description: "codex exec mentioned in note" }),
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(
      extractCodexExternalSessionsFromToolCall(jsonWithoutCommand)
    ).toEqual([])

    const unixPathCodex: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-unix-path",
      toolName: "Bash",
      input: JSON.stringify({
        command: '/usr/local/bin/codex exec -s read-only "audit"',
      }),
      state: "output-available",
      output: `session id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(unixPathCodex)).toEqual([
      { sessionId: ID_B, origin: "exec" },
    ])

    const winPathCodex: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-win-path",
      toolName: "run_command",
      input: JSON.stringify({
        CommandLine: '& "C:\\tools\\codex.exe" exec "audit"',
      }),
      state: "output-available",
      output: `session id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(winPathCodex)).toEqual([
      { sessionId: ID_B, origin: "exec" },
    ])

    const codexFileMention: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-file-mention",
      toolName: "Bash",
      input: JSON.stringify({
        command: "git diff src/parsers/codex.rs && echo exec",
      }),
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(codexFileMention)).toEqual(
      []
    )

    const shellArrayCodex: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-shell-array",
      toolName: "shell",
      input: JSON.stringify({
        command: ["bash", "-lc", "codex exec audit"],
      }),
      state: "output-available",
      output: `session id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(shellArrayCodex)).toEqual([
      { sessionId: ID_B, origin: "exec" },
    ])

    const shellArrayPlain: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-shell-array-plain",
      toolName: "shell",
      input: JSON.stringify({
        command: ["bash", "-lc", "git diff"],
      }),
      state: "output-available",
      output: `OpenAI Codex\nsession id: ${ID_B}\n`,
    }
    expect(extractCodexExternalSessionsFromToolCall(shellArrayPlain)).toEqual(
      []
    )
  })

  it("prefers stamped meta over live fallback", () => {
    const part: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "cmd-3",
      toolName: "Bash",
      input: JSON.stringify({ command: "codex exec hi" }),
      state: "output-available",
      output: `session id: ${ID_B}\n`,
      meta: {
        codexExternalSession: {
          childSessionId: ID_A,
          origin: "companion",
        },
      },
    }
    expect(resolveCodexExternalSessions(part.meta, part)).toEqual([
      { sessionId: ID_A, origin: "companion" },
    ])
  })
})
