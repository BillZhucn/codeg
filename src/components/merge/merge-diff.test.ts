import { describe, expect, it } from "vitest"
import { buildResult, computeMergeHunks } from "./merge-diff"

describe("three-way merge results", () => {
  it.each([
    ["first line", "A\nB", "X\nA\nB", "Y\nA\nB"],
    ["middle", "A\nB", "A\nX\nB", "A\nY\nB"],
    ["end", "A\nB", "A\nB\nX", "A\nB\nY"],
    ["before the final newline", "A\nB\n", "A\nB\nX\n", "A\nB\nY\n"],
    ["blank lines", "A\n\nB", "A\nX\n\nB", "A\nY\n\nB"],
    ["CRLF", "A\r\nB", "A\r\nX\r\nB", "A\r\nY\r\nB"],
  ])(
    "preserves all base lines for competing insertions at %s",
    (_, base, ours, theirs) => {
      const hunks = computeMergeHunks(base, ours, theirs)
      expect(hunks).toMatchObject([{ type: "conflict", baseCount: 0 }])
      const id = hunks[0].id
      expect(buildResult(base, hunks, new Map())).toBe(base)
      expect(buildResult(base, hunks, new Map([[id, "left"]]))).toBe(ours)
      expect(buildResult(base, hunks, new Map([[id, "right"]]))).toBe(theirs)
    }
  )

  it("applies the same insertion once without consuming the next line", () => {
    const base = "A\nB"
    const both = "A\nX\nB"
    const hunks = computeMergeHunks(base, both, both)
    expect(hunks).toMatchObject([{ type: "left-only", baseCount: 0 }])
    expect(buildResult(base, hunks, new Map([[hunks[0].id, "left"]]))).toBe(
      both
    )
  })

  it.each([
    ["insertion and replacement", "A\nB", "A\nX\nB", "A\nY"],
    ["different starts", "A\nB\nC\nD", "A\nX\nD", "A\nB\nY\nD"],
    ["deletion and edit", "A\nB\nC\nD", "A\nD", "A\nY\nC\nD"],
    [
      "multiple edits inside a wider change",
      "A\nB\nC\nD\nE",
      "A\nX\nE",
      "A\nY\nC\nZ\nE",
    ],
    ["insertion inside a deletion", "A\nB\nC\nD", "A\nD", "A\nB\nY\nC\nD"],
  ])(
    "keeps the entire selected side of a conflict: %s",
    (_, base, ours, theirs) => {
      for (const [left, right] of [
        [ours, theirs],
        [theirs, ours],
      ]) {
        const hunks = computeMergeHunks(base, left, right)
        expect(hunks).toMatchObject([{ type: "conflict" }])
        const id = hunks[0].id
        expect(buildResult(base, hunks, new Map())).toBe(base)
        expect(buildResult(base, hunks, new Map([[id, "left"]]))).toBe(left)
        expect(buildResult(base, hunks, new Map([[id, "right"]]))).toBe(right)
      }
    }
  )

  it("anchors each arrow to its own first edit, even when its choice includes unchanged lines", () => {
    const base = "A\nB\nC\nD"
    for (const [left, right, leftStart, rightStart] of [
      ["A\nX\nD", "A\nB\nY\nD", 1, 2],
      ["A\nB\nY\nD", "A\nX\nD", 2, 1],
    ] as const) {
      const [conflict] = computeMergeHunks(base, left, right)
      expect(conflict.leftHunk?.firstEdit.baseStart).toBe(leftStart)
      expect(conflict.rightHunk?.firstEdit.baseStart).toBe(rightStart)
    }
  })

  it("allows independent choices at adjacent boundaries", () => {
    const base = "A\nB\nC"
    const hunks = computeMergeHunks(base, "X\nB\nC", "A\nY\nB\nC")
    expect(hunks.map((h) => h.type)).toEqual(["left-only", "right-only"])
    const applied = new Map<string, "left" | "right">([[hunks[1].id, "right"]])
    expect(buildResult(base, hunks, applied)).toBe("A\nY\nB\nC")
    applied.set(hunks[0].id, "left")
    expect(buildResult(base, hunks, applied)).toBe("X\nY\nB\nC")
  })

  it("keeps untouched base content between multiple conflicts", () => {
    const base = "A\nB\nC\n"
    const hunks = computeMergeHunks(base, "X\nB\nY\n", "Z\nB\nW\n")
    expect(hunks.map((h) => h.type)).toEqual(["conflict", "conflict"])
    expect(buildResult(base, hunks, new Map([[hunks[0].id, "right"]]))).toBe(
      "Z\nB\nC\n"
    )
  })

  it("does not discard base lines when the chosen side has no edit", () => {
    const hunks = computeMergeHunks("old", "new", "old")
    expect(buildResult("old", hunks, new Map([[hunks[0].id, "right"]]))).toBe(
      "old"
    )
  })

  it("preserves literal conflict markers from the base when applying nearby edits", () => {
    const base =
      "<<<<<<< example\nold\n=======\n>>>>>>> example\n<<<<<<< unfinished"
    const ours = base.replace("old", "new")
    const hunks = computeMergeHunks(base, ours, base)
    expect(hunks).toMatchObject([
      { type: "left-only", baseStart: 1, baseCount: 1 },
    ])
    expect(buildResult(base, hunks, new Map([[hunks[0].id, "left"]]))).toBe(
      ours
    )
  })

  it("leaves a clean file unchanged", () => {
    const base = "unchanged\n"
    expect(computeMergeHunks(base, base, base)).toEqual([])
    expect(buildResult(base, [], new Map())).toBe(base)
  })
})
