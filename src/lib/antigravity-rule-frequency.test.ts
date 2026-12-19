import { beforeEach, describe, expect, it } from "vitest"

import {
  dismissAntigravityRulePromotion,
  getAntigravityRuleApprovalCount,
  markAntigravityRulePromoted,
  PROACTIVE_RECOMMEND_THRESHOLD,
  recordManualAntigravityApproval,
  resetAntigravityRuleFrequencyForTests,
  shouldProactivelySuggestRule,
} from "./antigravity-rule-frequency"

describe("antigravity-rule-frequency", () => {
  beforeEach(() => {
    resetAntigravityRuleFrequencyForTests()
  })

  it("recommends proactively once manual approvals reach threshold and normalizes Windows paths", () => {
    expect(PROACTIVE_RECOMMEND_THRESHOLD).toBe(2)
    expect(
      shouldProactivelySuggestRule("D:\\work\\demo-repo\\", "command(pnpm test)")
    ).toBe(false)

    expect(
      recordManualAntigravityApproval("D:\\work\\demo-repo\\", "command(pnpm test)")
    ).toBe(1)
    expect(
      shouldProactivelySuggestRule("d:/work/demo-repo", "command(pnpm test)")
    ).toBe(false)

    expect(
      recordManualAntigravityApproval("d:/work/demo-repo", "command(pnpm test)")
    ).toBe(2)
    expect(
      getAntigravityRuleApprovalCount("D:/work/demo-repo", "command(pnpm test)")
    ).toBe(2)
    expect(
      shouldProactivelySuggestRule("D:/work/demo-repo", "command(pnpm test)")
    ).toBe(true)
  })

  it("stops suggesting after dismiss or promotion", () => {
    recordManualAntigravityApproval("/repo", "command(git status)")
    recordManualAntigravityApproval("/repo", "command(git status)")
    expect(shouldProactivelySuggestRule("/repo", "command(git status)")).toBe(
      true
    )

    dismissAntigravityRulePromotion("/repo", "command(git status)")
    expect(shouldProactivelySuggestRule("/repo", "command(git status)")).toBe(
      false
    )

    recordManualAntigravityApproval("/repo", "command(cargo check)")
    recordManualAntigravityApproval("/repo", "command(cargo check)")
    expect(shouldProactivelySuggestRule("/repo", "command(cargo check)")).toBe(
      true
    )

    markAntigravityRulePromoted("/repo", "command(cargo check)")
    expect(shouldProactivelySuggestRule("/repo", "command(cargo check)")).toBe(
      false
    )
  })

  it("handles corrupted storage and enforces LRU caps", () => {
    window.localStorage.setItem(
      "codeg.antigravity.ruleApprovalFrequency.v1",
      "{not-json"
    )
    expect(getAntigravityRuleApprovalCount("/repo", "command(ls)")).toBe(0)

    for (let i = 0; i < 60; i += 1) {
      recordManualAntigravityApproval("/repo", `command(tool-${i})`)
    }
    const raw = JSON.parse(
      window.localStorage.getItem(
        "codeg.antigravity.ruleApprovalFrequency.v1"
      ) ?? "{}"
    ) as { workspaces: Record<string, { rules: Record<string, unknown> }> }
    expect(
      Object.keys(raw.workspaces["/repo"].rules).length
    ).toBeLessThanOrEqual(50)
  })
})
