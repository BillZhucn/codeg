import { describe, expect, it } from "vitest"
import { computeGitDiffStats } from "./file-panel-controls"

describe("computeGitDiffStats", () => {
  it("returns null for identical or CRLF-only differences", () => {
    expect(computeGitDiffStats("a\nb\n", "a\nb\n")).toBeNull()
    expect(computeGitDiffStats("a\r\nb\r\n", "a\nb\n")).toBeNull()
  })

  it("computes exact additions and deletions for normal edits", () => {
    expect(computeGitDiffStats("a\nb\nc\n", "a\nx\ny\nc\n")).toEqual({
      additions: 2,
      deletions: 1,
    })
  })

  it("handles >256 repeated unchanged lines before or after an edit without inflating totals", () => {
    const repeated = Array.from({ length: 300 }, () => "}").join("\n")
    expect(
      computeGitDiffStats(`${repeated}\nold\n`, `${repeated}\nnew\n`)
    ).toEqual({
      additions: 1,
      deletions: 1,
    })
    expect(
      computeGitDiffStats(`old\n${repeated}\n`, `new\n${repeated}\n`)
    ).toEqual({
      additions: 1,
      deletions: 1,
    })
  })

  it("omits stats instead of reporting inflated totals when interior repeated lines exceed the LCS heuristic cap", () => {
    const repeated = Array.from({ length: 300 }, () => "}").join("\n")
    expect(
      computeGitDiffStats(
        `old-start\n${repeated}\nold-end\n`,
        `new-start\n${repeated}\nnew-end\n`
      )
    ).toBeNull()
  })
})
