import { describe, expect, it } from "vitest"
import { computeGitFileChanges } from "./git-file-diff"

function computeGitDiffStats(base: string, current: string) {
  return computeGitFileChanges(base, current).gitDiffStats
}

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

describe("Git file markers and counts", () => {
  it.each([256, 257, 300])(
    "keeps a repeated prefix and suffix out of the edit (%i rows)",
    (size) => {
      const run = "}\n".repeat(size)
      const result = computeGitFileChanges(
        run + "old\n" + run,
        run + "new\n" + run
      )
      expect(result.gitDiffStats).toEqual({ additions: 1, deletions: 1 })
      expect(result.gitGutterLineMarkers).toEqual({
        added: [],
        deleted: [],
        modified: [size + 1],
      })
    }
  )

  it("anchors deleted rows and restores the prefix offset for insertions", () => {
    expect(
      computeGitFileChanges("a\nb\nc", "a\nc").gitGutterLineMarkers.deleted
    ).toEqual([2])
    expect(
      computeGitFileChanges("a\nb", "a").gitGutterLineMarkers.deleted
    ).toEqual([1])
    expect(
      computeGitFileChanges("a\nb\n", "a\n").gitGutterLineMarkers.deleted
    ).toEqual([2])
    expect(
      computeGitFileChanges("a\nc", "a\nb\nc").gitGutterLineMarkers.added
    ).toEqual([2])
    expect(computeGitFileChanges("a", "").gitGutterLineMarkers.deleted).toEqual(
      [1]
    )
  })

  it("distinguishes absent snapshots, CRLF and a final newline edit", () => {
    expect(computeGitFileChanges(undefined, "a").hasUncommittedChanges).toBe(
      false
    )
    expect(computeGitFileChanges("a\r\n", "a\n").hasUncommittedChanges).toBe(
      false
    )
    expect(computeGitFileChanges("a", "a\n")).toMatchObject({
      hasUncommittedChanges: true,
      gitDiffStats: null,
      gitGutterLineMarkers: { added: [2] },
    })
  })

  it("retains the final newline marker alongside a separate edit", () => {
    const before = "old\nkeep"
    const after = "new\nkeep\n"
    expect(computeGitFileChanges(before, after)).toMatchObject({
      gitDiffStats: { additions: 1, deletions: 1 },
      gitGutterLineMarkers: { modified: [1], added: [3] },
    })
    expect(computeGitFileChanges(after, before)).toMatchObject({
      gitDiffStats: { additions: 1, deletions: 1 },
      gitGutterLineMarkers: { modified: [1], deleted: [2] },
    })
  })

  it("keeps the diff available but omits unreliable counts and markers", () => {
    for (const middle of ["}\n".repeat(257), "x\n".repeat(10001)]) {
      expect(
        computeGitFileChanges("a\n" + middle + "b", "c\n" + middle + "d")
      ).toEqual({
        hasUncommittedChanges: true,
        gitDiffStats: null,
        gitGutterLineMarkers: { added: [], modified: [], deleted: [] },
      })
    }
  })
})
