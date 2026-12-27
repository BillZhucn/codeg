import { describe, expect, it } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { buildFileTree, collectDirPaths } from "./git-status-tree"
import { buildCommitFileTree, useCommitFileTree } from "./use-commit-file-tree"

function change(path: string) {
  return { path, status: "M", additions: 1, deletions: 0 }
}

describe("Git file trees", () => {
  it("keeps all directory levels and the original status entry for selection", () => {
    const entry = { file: "src/lib/main.ts", status: "??" }
    const entries = [{ file: "a.txt", status: " D" }, entry]
    expect(buildFileTree(entries)).toMatchObject([
      { path: "src", children: [{ path: "src/lib", children: [{ entry }] }] },
      { path: "a.txt" },
    ])
    expect([...collectDirPaths(entries)]).toEqual(["src", "src/lib"])
  })

  it("compresses only single-directory chains and counts descendant files", () => {
    const files = [
      change("a/b/c/y"),
      change("a/b/x"),
      change("a/b/c/z"),
      change("a"),
    ]
    expect(buildCommitFileTree(files)).toMatchObject([
      {
        kind: "dir",
        name: "a/b",
        path: "a/b",
        fileCount: 3,
        children: [{ name: "c", fileCount: 2 }, { name: "x" }],
      },
      { kind: "file", name: "a" },
    ])
  })

  it("resets expansion when switching commits", () => {
    const { result, rerender } = renderHook(
      (files) => useCommitFileTree(files, "root"),
      { initialProps: [change("a/b/x")] }
    )
    act(() => result.current.toggleExpanded())
    expect(result.current.expandedPaths.size).toBe(0)
    rerender([change("other/x")])
    expect(result.current.expandedPaths).toEqual(new Set(["root", "other"]))
  })
})
