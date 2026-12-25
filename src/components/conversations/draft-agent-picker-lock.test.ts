/**
 * The tab view's agent picker (in the composer's agent settings) locks once the
 * tab has a conversation — it keeps the agent it was started with — and never
 * because the agent is still connecting: a draft can be switched while its
 * first agent spawns, and `connect()` replaces the abandoned attempt with the
 * agent picked last.
 *
 * `ConversationTabView` is too heavy to render here (see
 * tab-first-show-auto-connect.test.tsx), so this pins the wiring in its source.
 * The canvas card's picker is covered by a render test of its own
 * (canvas-conversation-surface.test.tsx).
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("ConversationTabView agent picker", () => {
  const panel = readFileSync(
    resolve(
      process.cwd(),
      "src/components/conversations/conversation-detail-panel.tsx"
    ),
    "utf8"
  ).replace(/\r\n/g, "\n")

  it("locks the picker on the conversation alone", () => {
    expect(panel).toMatch(
      /const isWelcomeMode = !hasPersistedConversation && !hasSentMessage\n/
    )
    expect(panel.match(/\blocked: ([^,\n]*),/g)).toEqual([
      "locked: !isWelcomeMode,",
    ])
    // The welcome composer's and the docked one's.
    expect(panel.match(/\bagentPicker=\{agentPicker\}/g)).toHaveLength(2)
  })

  it("ignores a pick once the tab is bound, whatever the picker shows", () => {
    expect(panel).toMatch(
      /const handleAgentSelect = useCallback\(\s+\(nextAgentType: AgentType\) => \{\s+if \(dbConvIdRef\.current\) return\s+if \(nextAgentType === selectedAgentRef\.current\) \{/
    )
  })

  it("records a click on the agent already shown as a pick", () => {
    expect(panel).toMatch(
      /if \(nextAgentType === selectedAgentRef\.current\) \{(?:\s*\/\/[^\n]*)*\s+confirmDraftAgent\(tabId, nextAgentType\)\s+return\s+\}/
    )
  })

  it("shows the popover agent rail only on mobile welcome drafts and restores desktop AgentSelector", () => {
    expect(panel).toContain("showRail: mobileUi && isWelcomeMode,")
    expect(panel).toMatch(
      /\{!mobileUi \? \([\s\S]*?<AgentSelector[\s\S]*?align="center"[\s\S]*?defaultAgentType=\{selectedAgent\}[\s\S]*?onSelect=\{handleAgentSelect\}[\s\S]*?onFallback=\{handleAgentFallback\}[\s\S]*?onOpenAgentsSettings=\{handleOpenAgentsSettings\}[\s\S]*?disabled=\{dbConversationId != null\}/
    )
  })
})
