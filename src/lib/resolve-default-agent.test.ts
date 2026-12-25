import { describe, expect, it } from "vitest"
import { AGENT_DISPLAY_ORDER } from "@/lib/types"
import { resolveDefaultAgent } from "./resolve-default-agent"

describe("resolveDefaultAgent", () => {
  it("prioritizes folderDefault > inherit > lastSelected > sortedTypes[0] > display order", () => {
    expect(
      resolveDefaultAgent({
        folderDefault: "gemini",
        inherit: "codex",
        lastSelected: "claude_code",
        sortedTypes: ["open_code"],
        fresh: true,
      })
    ).toEqual({
      agentType: "gemini",
      provisional: false,
      source: "folderDefault",
    })

    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: "codex",
        lastSelected: "claude_code",
        sortedTypes: ["open_code"],
        fresh: true,
      })
    ).toEqual({
      agentType: "codex",
      provisional: false,
      source: "inherit",
    })

    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: null,
        lastSelected: "claude_code",
        sortedTypes: ["open_code", "claude_code"],
        fresh: true,
      })
    ).toEqual({
      agentType: "claude_code",
      provisional: false,
      source: "lastSelected",
    })

    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: null,
        lastSelected: null,
        sortedTypes: ["open_code", "claude_code"],
        fresh: true,
      })
    ).toEqual({
      agentType: "open_code",
      provisional: false,
      source: "fallback",
    })

    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: null,
        lastSelected: null,
        sortedTypes: [],
        fresh: true,
      })
    ).toEqual({
      agentType: AGENT_DISPLAY_ORDER[0],
      provisional: false,
      source: "fallback",
    })
  })

  it("skips lastSelected when fresh list no longer contains it", () => {
    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: null,
        lastSelected: "gemini",
        sortedTypes: ["open_code", "claude_code"],
        fresh: true,
      })
    ).toEqual({
      agentType: "open_code",
      provisional: false,
      source: "fallback",
    })
  })

  it("keeps lastSelected provisionally before the agent list is fresh", () => {
    expect(
      resolveDefaultAgent({
        folderDefault: null,
        inherit: null,
        lastSelected: "gemini",
        sortedTypes: [],
        fresh: false,
      })
    ).toEqual({
      agentType: "gemini",
      provisional: true,
      source: "lastSelected",
    })
  })
})
