import { describe, expect, it } from "vitest"

import type { ParsedDiffRow } from "@/components/diff/unified-diff-preview"
import type {
  ForgeChangedFile,
  ForgeComment,
  ForgeReview,
  ForgeReviewActivity,
  ForgeReviewThread,
} from "@/lib/types"

import {
  buildConversationTimeline,
  formatThreadLineLabel,
  groupThreadsByFile,
  matchThreadToDiffRow,
  parseDiffHunkSnippet,
} from "./forge-review-timeline"

function makeComment(overrides: Partial<ForgeComment> = {}): ForgeComment {
  return {
    id: "c1",
    author: "alice",
    author_avatar: null,
    body: "Plain comment",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: null,
    html_url: null,
    ...overrides,
  }
}

function makeReview(overrides: Partial<ForgeReview> = {}): ForgeReview {
  return {
    id: "r1",
    author: "bob",
    author_avatar: null,
    verdict: "changes_requested",
    body: "Needs work",
    submitted_at: "2026-12-10T11:00:00Z",
    html_url: null,
    ...overrides,
  }
}

function makeThread(
  overrides: Partial<ForgeReviewThread> = {}
): ForgeReviewThread {
  return {
    id: "t1",
    path: "src/app.ts",
    line: 12,
    start_line: null,
    original_line: 12,
    side: "right",
    is_resolved: false,
    resolved_by: null,
    is_outdated: false,
    diff_hunk: "@@ -10,3 +10,3 @@\n-old\n+new",
    review_id: "r1",
    comments: [
      {
        id: "rc1",
        author: "bob",
        author_avatar: null,
        body: "Fix this line",
        created_at: "2026-12-10T10:59:00Z",
        updated_at: null,
        html_url: null,
        review_id: "r1",
        diff_hunk: "@@ -10,3 +10,3 @@\n-old\n+new",
      },
    ],
    ...overrides,
  }
}

describe("buildConversationTimeline", () => {
  it("interleaves comments, reviews with attached threads, and standalone threads chronologically", () => {
    const activity: ForgeReviewActivity = {
      partial: false,
      reviews: [
        makeReview({
          id: "r1",
          submitted_at: "2026-12-10T11:00:00Z",
        }),
        // Empty `commented` review with no attached threads should be pruned.
        makeReview({
          id: "r-empty",
          verdict: "commented",
          body: "   ",
          submitted_at: "2026-12-10T11:30:00Z",
        }),
        // Timeless approval (e.g. GitLab approvals) stays at the end cleanly.
        makeReview({
          id: "r-approval",
          verdict: "approved",
          body: "",
          submitted_at: null,
        }),
      ],
      threads: [
        makeThread({ id: "t1", review_id: "r1" }),
        makeThread({
          id: "t-standalone",
          review_id: null,
          comments: [
            {
              id: "rc-gl",
              author: "carol",
              author_avatar: null,
              body: "Diff note",
              created_at: "2026-12-10T10:30:00Z",
              updated_at: null,
              html_url: null,
              review_id: null,
              diff_hunk: null,
            },
          ],
        }),
      ],
    }

    const comments = [
      makeComment({ id: "c1", created_at: "2026-12-10T10:00:00Z" }),
      // Duplicate id matching thread comment `rc-gl` (GitLab `/notes` + `/discussions`) is dropped.
      makeComment({
        id: "rc-gl",
        created_at: "2026-12-10T10:30:00Z",
        body: "Diff note",
      }),
      makeComment({ id: "c2", created_at: "2026-12-10T12:00:00Z" }),
    ]

    const timeline = buildConversationTimeline(comments, activity)
    expect(timeline.map((e) => e.key)).toEqual([
      "comment-c1",
      "thread-t-standalone",
      "review-r1",
      "comment-c2",
      "review-r-approval",
    ])
    const reviewEntry = timeline[2]
    expect(reviewEntry?.kind).toBe("review")
    if (reviewEntry?.kind === "review") {
      expect(reviewEntry.threads).toHaveLength(1)
      expect(reviewEntry.threads[0]?.id).toBe("t1")
    }
  })
})

describe("groupThreadsByFile and matchThreadToDiffRow", () => {
  const files: ForgeChangedFile[] = [
    {
      path: "src/new-name.ts",
      previous_path: "src/old-name.ts",
      status: "renamed",
      additions: 1,
      deletions: 1,
      binary: false,
      patch: null,
    },
  ]

  it("matches renamed files and isolates unmatched paths", () => {
    const { byFilePath, unmatchedByPath } = groupThreadsByFile(
      [
        makeThread({ id: "t-renamed", path: "./src/old-name.ts" }),
        makeThread({ id: "t-missing", path: "src/deleted.ts" }),
      ],
      files
    )

    expect(byFilePath.get("src/new-name.ts")?.map((t) => t.id)).toEqual([
      "t-renamed",
    ])
    expect(unmatchedByPath.get("src/deleted.ts")?.map((t) => t.id)).toEqual([
      "t-missing",
    ])
  })

  it("matches left vs right rows and leaves outdated unlined threads unanchored", () => {
    const delRow: ParsedDiffRow = {
      type: "deleted",
      text: "old",
      sign: "-",
      oldLine: 8,
      newLine: null,
    }
    const addRow: ParsedDiffRow = {
      type: "added",
      text: "new",
      sign: "+",
      oldLine: null,
      newLine: 12,
    }

    expect(
      matchThreadToDiffRow(makeThread({ side: "right", line: 12 }), addRow)
    ).toBe(true)
    expect(
      matchThreadToDiffRow(makeThread({ side: "left", line: 8 }), delRow)
    ).toBe(true)
    expect(
      matchThreadToDiffRow(
        makeThread({ is_outdated: true, line: null, original_line: 12 }),
        addRow
      )
    ).toBe(false)
  })
})

describe("formatThreadLineLabel and parseDiffHunkSnippet", () => {
  it("formats single and range line labels", () => {
    expect(
      formatThreadLineLabel({ line: 15, start_line: null, original_line: 10 })
    ).toBe("L15")
    expect(
      formatThreadLineLabel({ line: 15, start_line: 12, original_line: 10 })
    ).toBe("L12–L15")
    expect(
      formatThreadLineLabel({
        line: null,
        start_line: null,
        original_line: null,
      })
    ).toBeNull()
  })

  it("extracts trailing context lines without the @@ header", () => {
    const lines = parseDiffHunkSnippet(
      "@@ -1,4 +1,4 @@\n ctx1\n-old\n+new\n ctx2",
      3
    )
    expect(lines).toEqual([
      { kind: "del", text: "-old" },
      { kind: "add", text: "+new" },
      { kind: "context", text: " ctx2" },
    ])
  })
})
