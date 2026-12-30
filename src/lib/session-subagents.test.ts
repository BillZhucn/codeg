import { describe, expect, it } from "vitest"
import { earlierTurnsOf } from "@/lib/adapters/timeline-turns"
import {
  adaptTimelineTurn,
  type AdaptedContentPart,
} from "@/lib/adapters/ai-elements-adapter"
import { COLLAB_OP_KEY } from "@/lib/collab-tool"
import { indexOutlineSubAgents } from "@/components/message/message-nav-entries"
import {
  extractOutlineTurnSubAgents,
  extractPartsSubAgents,
  extractTranscriptSwarmEntries,
  mergeTranscriptSwarmSummaries,
  sameSubAgentItem,
} from "./session-subagents"
import type { MessageTurn } from "@/lib/types"

const CODEX_UUID = "019f07aa-f57b-72a1-9980-4e3a2c11bb44"
const AGY_WF_1 = "fe58ede7-3446-417b-af22-8a80919b2797"
const AGY_WF_2 = "d39954c4-76ef-46a6-9a3f-7151db8b9158"

describe("extractPartsSubAgents", () => {
  it("expands Antigravity run_workflow into one agentSession item per workflow agent", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "wf-1",
        toolName: "run_workflow",
        input: JSON.stringify({
          Description: "Parallel translation of Dawn Chorus",
          Script: "...",
        }),
        state: "output-available",
        output: "Done",
        meta: {
          antigravityWorkflowAgents: [
            {
              childSessionId: AGY_WF_1,
              role: "Translate day0_intro",
              subagentType: "self",
            },
            {
              childSessionId: AGY_WF_2,
              role: "Translate day1_morning",
              subagentType: "self",
            },
          ],
        },
      },
    ]

    const items = extractPartsSubAgents(parts, "antigravity")
    expect(items).toHaveLength(2)
    expect(items).toEqual([
      {
        kind: "agentSession",
        key: `wf-1:wf:${AGY_WF_1}`,
        parentToolUseId: "wf-1",
        agentType: "antigravity",
        sessionId: AGY_WF_1,
        subagentType: "self",
        description: "Translate day0_intro",
        prompt: "Parallel translation of Dawn Chorus",
        status: "completed",
        live: false,
      },
      {
        kind: "agentSession",
        key: `wf-1:wf:${AGY_WF_2}`,
        parentToolUseId: "wf-1",
        agentType: "antigravity",
        sessionId: AGY_WF_2,
        subagentType: "self",
        description: "Translate day1_morning",
        prompt: "Parallel translation of Dawn Chorus",
        status: "completed",
        live: false,
      },
    ])
  })

  it("merges Codex launch capsules with later collab_agent wait status without duplicating", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "spawn-1",
        toolName: "agent",
        input: JSON.stringify({
          __codegCodexSubagentLaunch: true,
          agent_id: CODEX_UUID,
          agent_type: "explorer",
          description: "Inspect auth module",
          prompt: "Find token refresh callers",
        }),
        state: "output-available",
        output: null,
      },
      {
        type: "tool-call",
        toolCallId: "wait-1",
        toolName: "collab_agent",
        input: JSON.stringify({
          [COLLAB_OP_KEY]: "wait",
          prompt: null,
          senderThreadId: "parent",
          receiverThreadIds: [CODEX_UUID],
          status: "completed",
          agentsStates: {
            [CODEX_UUID]: {
              status: "completed",
              message: "Found 3 callers",
            },
          },
        }),
        state: "output-available",
        output: null,
      },
    ]

    const items = extractPartsSubAgents(parts, "codex")
    expect(items).toHaveLength(1)
    const [only] = items
    expect(only?.kind).toBe("agentSession")
    if (only?.kind === "agentSession") {
      expect(only.sessionId).toBe(CODEX_UUID)
      expect(only.subagentType).toBe("explorer")
      expect(only.description).toBe("Inspect auth module")
      expect(only.status).toBe("completed")
    }
  })

  it("falls back to #shortId when Codex spawn_agent carries empty description and prompt", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "spawn-empty-1",
        toolName: "agent",
        input: JSON.stringify({
          __codegCodexSubagentLaunch: true,
          agent_id: CODEX_UUID,
          subagent_type: "worker",
          description: "",
          prompt: "",
        }),
        state: "output-available",
        output: null,
      },
    ]

    const items = extractPartsSubAgents(parts, "codex")
    expect(items).toHaveLength(1)
    const [only] = items
    expect(only?.kind).toBe("agentSession")
    if (only?.kind === "agentSession") {
      expect(only.subagentType).toBe("worker")
      expect(only.description).toBe("#019f07aa")
      expect(only.prompt).toBeNull()
    }
  })

  it("extracts Claude Code inline Agent calls with their tool-call part attached", () => {
    const part: AdaptedContentPart = {
      type: "tool-call",
      toolCallId: "claude-agent-1",
      toolName: "agent",
      input: JSON.stringify({
        subagent_type: "Explore",
        description: "Audit parser modules",
        prompt: "Check all history parsers",
      }),
      state: "output-available",
      output: "All 14 parsers checked.",
    }
    const items = extractPartsSubAgents([part], "claude_code")
    expect(items).toHaveLength(1)
    const [item] = items
    expect(item?.kind).toBe("inlineAgent")
    if (item?.kind === "inlineAgent") {
      expect(item.agentType).toBe("claude_code")
      expect(item.subagentType).toBe("Explore")
      expect(item.description).toBe("Audit parser modules")
      expect(item.status).toBe("completed")
      expect(item.part).toBe(part)
      expect(sameSubAgentItem(item, { ...item })).toBe(true)
      expect(
        sameSubAgentItem(item, {
          ...item,
          part: {
            ...part,
            agentTranscript: [{ type: "text", text: "Streaming step" }],
          },
        })
      ).toBe(false)
    }
  })

  it("excludes codeg-mcp delegate_to_agent, code-mode delegation, and resume_delegation calls", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "del-1",
        toolName: "mcp__codeg-mcp__delegate_to_agent",
        input: JSON.stringify({ agent_type: "codex", task: "audit" }),
        state: "output-available",
        output: JSON.stringify({ task_id: "t-1", status: "running" }),
      },
      {
        type: "tool-call",
        toolCallId: "exec-1",
        toolName: "execute",
        input: JSON.stringify({
          code: 'await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", task: "audit" })',
        }),
        state: "output-available",
        output: null,
      },
      {
        type: "tool-call",
        toolCallId: "res-1",
        toolName: "resume_delegation",
        input: JSON.stringify({ task_id: "task-abc" }),
        state: "output-available",
        output: "Resumed",
      },
    ]
    expect(extractPartsSubAgents(parts, "claude_code")).toEqual([])
  })

  it("extracts Claude Agent stamped with single and multiple codexExternalSessions", () => {
    const secondId = "01a29aa1-f0e5-7873-9f67-6af5057b4b20"
    const single: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "cc-ext-1",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "codex:codex-rescue",
          description: "Rescue build",
          prompt: "Investigate test failure",
        }),
        state: "output-available",
        output: "Done",
        meta: {
          codexExternalSession: {
            childSessionId: CODEX_UUID,
            origin: "companion",
          },
        },
      },
    ]
    const singleItems = extractPartsSubAgents(single, "claude_code")
    expect(singleItems).toHaveLength(1)
    expect(singleItems[0]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: CODEX_UUID,
      subagentType: "codex:codex-rescue",
      description: "Rescue build",
      prompt: "Investigate test failure",
      status: "completed",
    })

    const multi: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "cc-ext-2",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "codex:codex-rescue",
          description: "Two Codex threads",
        }),
        state: "output-available",
        output: "Done",
        meta: {
          codexExternalSession: {
            childSessionId: CODEX_UUID,
            origin: "companion",
          },
          codexExternalSessions: [
            { childSessionId: CODEX_UUID, origin: "companion" },
            { childSessionId: secondId, origin: "exec" },
          ],
        },
      },
    ]
    const multiItems = extractPartsSubAgents(multi, "claude_code")
    expect(multiItems).toHaveLength(2)
    expect(multiItems[0]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: CODEX_UUID,
    })
    expect(multiItems[1]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: secondId,
    })
  })

  it("falls back to live-stream extraction for unstamped Claude Agent and Antigravity run_command", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "cc-live",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "codex:codex-rescue",
          description: "Live rescue",
        }),
        state: "output-available",
        output: `[codex] Thread ready (${CODEX_UUID}).`,
      },
      {
        type: "tool-call",
        toolCallId: "agy-live",
        toolName: "run_command",
        input: JSON.stringify({
          CommandLine: 'codex -a never exec -s read-only "audit"',
          toolSummary: "Read-only Codex audit",
        }),
        state: "output-available",
        output: `session id: 01a29aa1-f0e5-7873-9f67-6af5057b4b20\n`,
      },
    ]
    const items = extractPartsSubAgents(parts, "claude_code")
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: CODEX_UUID,
      subagentType: "codex:codex-rescue",
      description: "Live rescue",
    })
    expect(items[1]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: "01a29aa1-f0e5-7873-9f67-6af5057b4b20",
      subagentType: "codex:exec",
      description: "Read-only Codex audit",
    })
  })

  it("extracts direct Bash and run_command calls stamped with codexExternalSession", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "bash-exec",
        toolName: "Bash",
        input: JSON.stringify({
          command: "codex exec audit",
          description: "Audit diff",
        }),
        state: "output-available",
        output: "ok",
        meta: {
          codexExternalSession: {
            childSessionId: CODEX_UUID,
            origin: "exec",
          },
        },
      },
      {
        type: "tool-call",
        toolCallId: "cmd-comp",
        toolName: "run_command",
        input: JSON.stringify({
          CommandLine: "node scripts/codex-companion.mjs task",
          toolSummary: "Companion task",
        }),
        state: "output-available",
        output: "ok",
        meta: {
          codexExternalSession: {
            childSessionId: "01a29aa1-f0e5-7873-9f67-6af5057b4b20",
            origin: "companion",
          },
        },
      },
    ]
    const items = extractPartsSubAgents(parts, "antigravity")
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: CODEX_UUID,
      subagentType: "codex:exec",
      description: "Audit diff",
    })
    expect(items[1]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: "01a29aa1-f0e5-7873-9f67-6af5057b4b20",
      subagentType: "codex:companion",
      description: "Companion task",
    })
  })
})

describe("extractOutlineTurnSubAgents", () => {
  it("extracts inline and workflow sub-agents from unloaded outline turns", () => {
    const turn: MessageTurn = {
      id: "turn-outline-1",
      role: "assistant",
      timestamp: "2026-12-01T00:00:00Z",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "tu-claude",
          tool_name: "Agent",
          input_preview: JSON.stringify({
            subagent_type: "Plan",
            description: "Draft migration plan",
          }),
        },
        {
          type: "tool_use",
          tool_use_id: "tu-wf",
          tool_name: "run_workflow",
          input_preview: JSON.stringify({ Description: "Batch run" }),
          meta: {
            antigravityWorkflowAgents: [
              { childSessionId: AGY_WF_1, role: "Worker 1" },
            ],
          },
        },
      ],
    }

    const items = extractOutlineTurnSubAgents(turn, "claude_code")
    expect(items).toHaveLength(2)
    expect(items[0]?.kind).toBe("inlineAgent")
    expect(items[1]?.kind).toBe("agentSession")

    const userTurn: MessageTurn = {
      id: "user-outline-0",
      role: "user",
      timestamp: "2026-12-01T00:00:00Z",
      blocks: [{ type: "text", text: "Plan the migration" }],
    }
    const indexed = indexOutlineSubAgents(
      [
        {
          ...userTurn,
          id: "user-ignored",
          blocks: [{ type: "text", text: "0" }],
        },
        {
          id: "asst-0",
          role: "assistant",
          timestamp: "2026-12-01T00:00:00Z",
          blocks: [],
        },
        userTurn,
        turn,
      ],
      "claude_code"
    )
    expect(indexed).toHaveLength(2)
    const inline = indexed[0]!
    expect(inline.kind).toBe("inlineAgent")
    if (inline.kind === "inlineAgent") {
      expect(inline.turnId).toBe("user-outline-0")
      expect(inline.turnIndex).toBe(2)
    }
  })

  it("excludes delegation blocks from outline sub-agent extraction", () => {
    const turn: MessageTurn = {
      id: "turn-outline-delegation",
      role: "assistant",
      timestamp: "2026-12-01T00:00:00Z",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "tu-del",
          tool_name: "mcp__codeg-mcp__delegate_to_agent",
          input_preview: JSON.stringify({ agent_type: "codex", task: "x" }),
          meta: {
            "codeg.delegation": {
              status: "completed",
              child_conversation_id: 7,
            },
          },
        },
      ],
    }
    expect(extractOutlineTurnSubAgents(turn, "claude_code")).toEqual([])
  })

  it("extracts stamped codexExternalSession entries on outline Agent and shell blocks", () => {
    const secondId = "01a29aa1-f0e5-7873-9f67-6af5057b4b20"
    const turn: MessageTurn = {
      id: "turn-outline-codex",
      role: "assistant",
      timestamp: "2026-12-21T19:00:00Z",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "tu-cc-agent",
          tool_name: "Agent",
          input_preview: JSON.stringify({
            subagent_type: "codex:codex-rescue",
            description: "Outline rescue",
          }),
          meta: {
            codexExternalSession: {
              childSessionId: CODEX_UUID,
              origin: "companion",
            },
          },
        },
        {
          type: "tool_use",
          tool_use_id: "tu-bash",
          tool_name: "Bash",
          input_preview: JSON.stringify({
            command: "codex exec audit",
            description: "Outline bash exec",
          }),
          meta: {
            codexExternalSession: {
              childSessionId: secondId,
              origin: "exec",
            },
          },
        },
        {
          type: "tool_use",
          tool_use_id: "tu-agy-cmd",
          tool_name: "run_command",
          input_preview: JSON.stringify({
            CommandLine: "codex exec check",
            toolSummary: "Outline run_command",
          }),
          meta: {
            codexExternalSession: {
              childSessionId: secondId,
              origin: "exec",
            },
          },
        },
      ],
    }

    const items = extractOutlineTurnSubAgents(turn, "claude_code")
    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: CODEX_UUID,
      subagentType: "codex:codex-rescue",
      description: "Outline rescue",
    })
    expect(items[1]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: secondId,
      subagentType: "codex:exec",
      description: "Outline bash exec",
    })
    expect(items[2]).toMatchObject({
      kind: "agentSession",
      agentType: "codex",
      sessionId: secondId,
      subagentType: "codex:exec",
      description: "Outline run_command",
    })
  })
})

describe("Antigravity WIP workflow and swarm transcript extractors", () => {
  it("reads partial streaming TypeName/Role JSON and emits a WIP run_workflow entry before children flush", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "sub-stream-1",
        toolName: "agent",
        input: '{"TypeName":"research","Role":"Partial Worker","Prompt":"Wait',
        state: "input-streaming",
        output: null,
      },
      {
        type: "tool-call",
        toolCallId: "wf-wip-1",
        toolName: "run_workflow",
        input: JSON.stringify({
          ScriptPath: "C:\\work\\fanout.py",
          Description: "Audit fanout",
        }),
        state: "input-available",
        output: null,
      },
    ]

    const items = extractPartsSubAgents(parts, "antigravity")
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      kind: "inlineAgent",
      subagentType: "research",
      description: "Partial Worker",
      status: "running",
    })
    expect(items[1]).toMatchObject({
      kind: "inlineAgent",
      key: "wf-wip-1:wf:wip",
      subagentType: "workflow",
      description: "Audit fanout",
      status: "running",
    })
  })

  it("extracts swarm title, sharded workers, model changes, and kills from transcript calls", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "sw-1",
        toolName: "swarm",
        input: JSON.stringify({ action: "title", title: "Audit Team" }),
        state: "output-available",
        output: "ok",
      },
      {
        type: "tool-call",
        toolCallId: "sw-2",
        toolName: "swarm",
        input: JSON.stringify({
          action: "add",
          name: "reviewer",
          tasks: ["Backend", "Frontend"],
          brief: "Inspect diff",
          model: "gemini-4-neon",
          workspace: "share",
        }),
        state: "input-available",
        output: null,
      },
      {
        type: "tool-call",
        toolCallId: "sw-3",
        toolName: "swarm",
        input: JSON.stringify({
          action: "model",
          name: "reviewer-2",
          model: "claude-opus-5-5",
        }),
        state: "output-available",
        output: "ok",
      },
      {
        type: "tool-call",
        toolCallId: "sw-4",
        toolName: "swarm",
        input: JSON.stringify({ action: "kill", name: "reviewer-1" }),
        state: "output-available",
        output: "killed",
      },
    ]

    const swarm = extractTranscriptSwarmEntries(parts)
    expect(swarm).toEqual({
      title: "Audit Team",
      members: [
        {
          name: "reviewer-1",
          status: "killed",
          model: "gemini-4-neon",
          workspaceMode: "share",
          brief: "Backend: Inspect diff",
        },
        {
          name: "reviewer-2",
          status: "working",
          model: "claude-opus-5-5",
          workspaceMode: "share",
          brief: "Frontend: Inspect diff",
        },
      ],
    })
  })

  it("ignores failed swarm mutations (output-error) in fallback roster", () => {
    const parts: AdaptedContentPart[] = [
      {
        type: "tool-call",
        toolCallId: "sw-ok",
        toolName: "swarm",
        input: JSON.stringify({
          action: "add",
          name: "worker-good",
          brief: "Inspect",
        }),
        state: "output-available",
        output: "added",
      },
      {
        type: "tool-call",
        toolCallId: "sw-fail-add",
        toolName: "swarm",
        input: JSON.stringify({
          action: "add",
          name: "worker-bad",
          brief: "Should be ignored",
        }),
        state: "output-error",
        errorText: "rejected",
      },
      {
        type: "tool-call",
        toolCallId: "sw-fail-kill",
        toolName: "swarm",
        input: JSON.stringify({
          action: "kill",
          name: "worker-good",
        }),
        state: "output-error",
        errorText: "cannot kill",
      },
    ]

    expect(extractTranscriptSwarmEntries(parts)).toEqual({
      title: null,
      members: [
        {
          name: "worker-good",
          status: "waiting",
          model: null,
          workspaceMode: null,
          brief: "Inspect",
        },
      ],
    })
  })

  it("preserves prior lifecycle status when merging a later model-only swarm turn", () => {
    const earlierTurn = extractTranscriptSwarmEntries([
      {
        type: "tool-call",
        toolCallId: "sw-add",
        toolName: "swarm",
        input: JSON.stringify({
          action: "add",
          name: "worker-a",
          model: "gemini-4-neon",
          brief: "Inspect",
        }),
        state: "output-available",
        output: "added",
      },
      {
        type: "tool-call",
        toolCallId: "sw-kill",
        toolName: "swarm",
        input: JSON.stringify({
          action: "kill",
          name: "worker-a",
        }),
        state: "output-available",
        output: "killed",
      },
    ])
    const laterModelTurn = extractTranscriptSwarmEntries([
      {
        type: "tool-call",
        toolCallId: "sw-model",
        toolName: "swarm",
        input: JSON.stringify({
          action: "model",
          name: "worker-a",
          model: "claude-opus-5-5",
        }),
        state: "output-available",
        output: "ok",
      },
    ])

    expect(mergeTranscriptSwarmSummaries(earlierTurn, laterModelTurn)).toEqual({
      title: null,
      members: [
        {
          name: "worker-a",
          status: "killed",
          model: "claude-opus-5-5",
          workspaceMode: null,
          brief: "Inspect",
        },
      ],
    })
  })
})

describe("native transcript projection", () => {
  const text = {
    attachedResources: "Files",
    toolCallFailed: "Failed",
    pageHandoffName: () => "",
  }
  const turn = { turn_id: "t", attempt: 1 }
  const base = { turn_id: "t", status: "completed" as const }
  it("retains a workflow fan-out and ignores unrelated driver metadata", () => {
    const [message] = adaptTimelineTurn(
      {
        turn,
        key: "t",
        live: false,
        items: [
          {
            ...base,
            type: "tool_call",
            id: "wf",
            name: "run_workflow",
            canonical: "other",
            extra: {
              antigravityWorkflowAgents: [
                { childSessionId: AGY_WF_1, role: "audit" },
                { childSessionId: AGY_WF_2, role: "read" },
              ],
              "codeg.delegation": { childConversationId: 1 },
              unrelated: "do not copy",
            },
          },
        ],
      },
      { text }
    )
    expect(
      extractPartsSubAgents(message.content, "antigravity").map((i) =>
        i.kind === "agentSession" ? i.sessionId : null
      )
    ).toEqual([AGY_WF_1, AGY_WF_2])
    expect(JSON.stringify(message)).not.toContain("do not copy")
    expect(JSON.stringify(message)).not.toContain("codeg.delegation")
  })
  it("opens an earlier native child on its own account after a switch", () => {
    const earlier = earlierTurnsOf(
      {
        seq: 1,
        turns: [turn],
        items: [
          {
            ...base,
            type: "user_message",
            source: "prompt",
            id: "u",
            content: [{ type: "text", text: "check" }],
          },
          {
            ...base,
            type: "subagent",
            id: "sg",
            agent: "research",
            child_session_id: "child-1",
          },
          {
            ...base,
            type: "segment_boundary",
            id: "switch",
            from_instance: "grok@work",
            to_instance: "codex",
            method: "fresh_with_handoff",
            reason: "manual",
          },
        ],
      },
      text
    )
    const rows = indexOutlineSubAgents(
      earlier.turns,
      "codex",
      earlier.turnIndexById,
      earlier.sourceById,
      "codex"
    )
    expect(rows).toMatchObject([
      { agentType: "grok", sessionId: "child-1", instance: "grok@work" },
    ])
  })
})
