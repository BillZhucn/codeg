import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEX_BOT_GRAPHQL_LOGIN,
  CODEX_BOT_LOGIN,
  FORK_BASE_BRANCH,
  FORK_FULL_REPO,
  GITHUB_ACTIONS_BOT_EMAIL_RE,
  GIT_SAFE_CONFIG_ARGS,
  buildSquashCommitMessage,
  classifyPrReviewPolicy,
  detectCodexUsageLimitHit,
  evaluatePrGates,
  extractCodexFindingSeverity,
  extractLatestCodexState,
  findExistingCodexReviewTrigger,
  findUpstreamCrossRefViolations,
  getVerifiedUpstreamExcludeRefs,
  isCodexBotLogin,
  parseGitIdent,
  parsePrNumber,
  resolveAllowedRepoDir,
  resolveDefaultRepoRoot,
  resolveWorkflowToken,
  runForkPrWorkflow,
  summarizeCheckRuns,
  summarizeCodexReviewRounds,
  validateStagedRelativePaths,
  validateThreadId,
  validateTopicBranch,
  validateWorktreeTopic,
  verifyForkOriginRemote,
} from "./fork-pr-workflow.mjs"
import { CliError } from "./with-fork-gh.mjs"

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fork-pr-workflow.mjs"
)

function makeCaptureStream() {
  let text = ""
  return {
    stream: {
      write(chunk) {
        text += String(chunk)
        return true
      },
    },
    read: () => text,
  }
}

function makeFakeFs(overrides = {}) {
  return {
    existsSync: () => true,
    statSync: () => ({ isDirectory: () => true, isFile: () => true }),
    realpathSync: (p) => path.resolve(p),
    readFileSync: () => "PR summary body\n",
    mkdirSync: () => {},
    ...overrides,
  }
}

function makeBasePrSnapshot(overrides = {}) {
  const headSha =
    overrides.headSha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  return {
    pr: {
      number: 12,
      state: "open",
      draft: false,
      base: { ref: FORK_BASE_BRANCH },
      head: { ref: "fork/feat-demo", sha: headSha },
      mergeable: true,
      ...(overrides.pr ?? {}),
    },
    headSha,
    isDraft: overrides.isDraft ?? overrides.pr?.draft ?? false,
    mergeable: overrides.mergeable ?? "MERGEABLE",
    checkRuns: overrides.checkRuns ?? [
      {
        id: 201,
        name: "Frontend checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
      {
        id: 202,
        name: "Rust checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
    ],
    workflowRuns: overrides.workflowRuns ?? [
      {
        id: 9001,
        name: "Fork CI",
        event: "pull_request",
        status: "completed",
        conclusion: "success",
      },
    ],
    comments: overrides.comments ?? [
      {
        id: 1,
        user: { login: CODEX_BOT_LOGIN },
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: headSha,
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: {
            commit_sha: null,
            has_any_findings: null,
            has_unresolved_findings: null,
            status: null,
          },
        })} -->`,
      },
    ],
    reviews: overrides.reviews ?? [],
    reviewComments: overrides.reviewComments ?? [],
    files: overrides.files ?? [
      {
        filename: "src/stores/app-workspace-store.ts",
        status: "modified",
        additions: 20,
        deletions: 5,
      },
    ],
    reviewThreads: overrides.reviewThreads ?? [],
  }
}

test("parsePrNumber accepts positive integers and rejects invalid inputs", () => {
  assert.equal(parsePrNumber("1"), 1)
  assert.equal(parsePrNumber("42"), 42)
  assert.equal(parsePrNumber(7), 7)

  for (const bad of ["0", "-1", "12.5", "1a", " 12 ", "", null, undefined]) {
    assert.throws(() => parsePrNumber(bad), CliError)
  }
})

test("validateTopicBranch enforces fork/* naming and blocks protected or unsafe refs", () => {
  assert.equal(validateTopicBranch("fork/feat-workflow"), "fork/feat-workflow")
  assert.equal(
    validateTopicBranch("fork/fix/nested_1.0"),
    "fork/fix/nested_1.0"
  )

  for (const bad of [
    "",
    "fork/personal",
    "main",
    "feat/no-prefix",
    "fork/UpperCase",
    "fork/bad space",
    "fork/../escape",
    "fork/a//b",
    "fork/.hidden",
    "fork/bad@{0}",
    "fork/trailing/",
    "fork/trailing.",
    "fork/bad.lock",
    "fork/seg.lock/child",
  ]) {
    assert.throws(
      () => validateTopicBranch(bad),
      CliError,
      `expected rejection for branch '${bad}'`
    )
  }
})

test("validateWorktreeTopic and validateThreadId enforce strict formats", () => {
  assert.equal(validateWorktreeTopic("feat-a_1.2"), "feat-a_1.2")
  for (const bad of ["", ".", "..", "a/b", "A", "foo.lock", "foo."]) {
    assert.throws(() => validateWorktreeTopic(bad), CliError)
  }

  assert.equal(validateThreadId("PRRT_kwDORabc123_-"), "PRRT_kwDORabc123_-")
  for (const bad of ["short", "bad space 123", "bad$char123", ""]) {
    assert.throws(() => validateThreadId(bad), CliError)
  }
})

test("validateStagedRelativePaths blocks unsafe, binary, dist/, and .env* paths", () => {
  assert.deepEqual(
    validateStagedRelativePaths(["AGENTS.md", "scripts\\fork-pr-workflow.mjs"]),
    ["AGENTS.md", "scripts/fork-pr-workflow.mjs"]
  )

  for (const badList of [
    [],
    [""],
    ["-f"],
    ["/etc/passwd"],
    ["C:/tmp/repo/AGENTS.md"],
    ["../outside.txt"],
    ["scripts/../outside.txt"],
    ["dist/setup.exe"],
    ["dist"],
    [".env"],
    [".env.local"],
    ["src/.env.production"],
    ["app.exe"],
    ["installer.MSI"],
    ["secret.pem"],
    ["private.key"],
  ]) {
    assert.throws(
      () => validateStagedRelativePaths(badList),
      CliError,
      `expected rejection for ${JSON.stringify(badList)}`
    )
  }
})

test("resolveAllowedRepoDir permits repo root and direct ../codeg-wt/<topic> children only", () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-wf-dir-"))
  try {
    const repoRoot = path.join(baseTmp, "codeg")
    const wtRoot = path.join(baseTmp, "codeg-wt")
    const validWt = path.join(wtRoot, "feat-ok")
    const nestedWt = path.join(validWt, "nested")
    const outside = path.join(baseTmp, "elsewhere")
    fs.mkdirSync(repoRoot, { recursive: true })
    fs.mkdirSync(nestedWt, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })

    assert.equal(
      resolveAllowedRepoDir(undefined, repoRoot, { requireExists: true }),
      fs.realpathSync(repoRoot)
    )
    assert.equal(
      resolveAllowedRepoDir(".", repoRoot, { requireExists: true }),
      fs.realpathSync(repoRoot)
    )
    assert.equal(
      resolveAllowedRepoDir("../codeg-wt/feat-ok", repoRoot, {
        requireExists: true,
      }),
      fs.realpathSync(validWt)
    )

    assert.throws(
      () =>
        resolveAllowedRepoDir("../codeg-wt/feat-ok/nested", repoRoot, {
          requireExists: true,
        }),
      CliError
    )
    assert.throws(
      () =>
        resolveAllowedRepoDir("../codeg-wt", repoRoot, { requireExists: true }),
      CliError
    )
    assert.throws(
      () =>
        resolveAllowedRepoDir("../elsewhere", repoRoot, {
          requireExists: true,
        }),
      CliError
    )

    // Simulated symlink escape inside ../codeg-wt/evil resolving outside
    assert.throws(
      () =>
        resolveAllowedRepoDir("../codeg-wt/evil", repoRoot, {
          existsSync: () => true,
          statSync: () => ({ isDirectory: () => true }),
          realpathSync: (p) =>
            p.includes("evil") ? path.join(baseTmp, "outside-secret") : p,
        }),
      CliError
    )
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true })
  }
})

test("parseGitIdent accepts BillZhucn noreply formats and rejects personal emails", () => {
  const withId = parseGitIdent(
    "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000"
  )
  assert.equal(withId.noreplyOk, true)
  assert.equal(withId.name, "Bill")

  const plain = parseGitIdent(
    "Bill <billzhucn@users.noreply.github.com> 1797613521 +0000"
  )
  assert.equal(plain.noreplyOk, true)

  const personal = parseGitIdent(
    "Someone <personal@example.com> 1797613521 +0000"
  )
  assert.equal(personal.noreplyOk, false)

  assert.throws(() => parseGitIdent("bad ident"), CliError)
})

test("extractLatestCodexState ignores spoofed commenters and parses latest bot comment", () => {
  const sha1 = "1111111111111111111111111111111111111111"
  const sha2 = "2222222222222222222222222222222222222222"
  const comments = [
    {
      id: 10,
      user: { login: CODEX_BOT_LOGIN },
      body: `<!-- codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: sha1,
          status: "completed",
          has_unresolved_findings: true,
        },
      })} -->`,
    },
    {
      id: 11,
      user: { login: "other-user" },
      body: `<!-- codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: sha2,
          status: "completed",
          has_unresolved_findings: false,
        },
      })} -->`,
    },
  ]

  const parsed = extractLatestCodexState(comments)
  assert.equal(parsed?.code_review?.commit_sha, sha1)
  assert.equal(parsed?.code_review?.has_unresolved_findings, true)
})

test("summarizeCheckRuns picks latest ID per check name and distinguishes skipped vs success", () => {
  const draftOnly = summarizeCheckRuns([
    {
      id: 10,
      name: "Frontend checks (Linux)",
      status: "completed",
      conclusion: "skipped",
    },
    {
      id: 11,
      name: "Rust checks (Linux)",
      status: "completed",
      conclusion: "skipped",
    },
    {
      id: 12,
      name: "Fork metadata & guardrails (Draft)",
      status: "completed",
      conclusion: "success",
    },
  ])
  assert.equal(draftOnly.allRequiredChecksPassed, false)
  assert.equal(draftOnly.hasPendingCheckRuns, false)

  const afterReady = summarizeCheckRuns([
    {
      id: 10,
      name: "Frontend checks (Linux)",
      status: "completed",
      conclusion: "skipped",
    },
    {
      id: 11,
      name: "Rust checks (Linux)",
      status: "completed",
      conclusion: "skipped",
    },
    {
      id: 50,
      name: "Frontend checks (Linux)",
      status: "completed",
      conclusion: "success",
    },
    {
      id: 51,
      name: "Rust checks (Linux)",
      status: "completed",
      conclusion: "success",
    },
  ])
  assert.equal(afterReady.allRequiredChecksPassed, true)
  assert.equal(afterReady.hasPendingCheckRuns, false)
})

test("evaluatePrGates enforces CI-first, review gate, thread resolution, and Draft vs Ready", () => {
  const readyOk = evaluatePrGates(makeBasePrSnapshot())
  assert.equal(readyOk.codexClean, true)
  assert.equal(readyOk.ciReadyForReview, true)
  assert.equal(readyOk.readyToRequestReview, false)
  assert.equal(readyOk.readyToMarkReady, true)
  assert.equal(readyOk.readyToMerge, true)
  assert.deepEqual(readyOk.blockers, [])

  // Draft PR can always be marked Ready to start free CI, but is not CI-ready or mergeable
  const draftToRunCi = evaluatePrGates(
    makeBasePrSnapshot({
      pr: { draft: true },
      comments: [],
      checkRuns: [
        {
          id: 1,
          name: "Fork metadata & guardrails (Draft)",
          status: "completed",
          conclusion: "success",
        },
        {
          id: 2,
          name: "Frontend checks (Linux)",
          status: "completed",
          conclusion: "skipped",
        },
        {
          id: 3,
          name: "Rust checks (Linux)",
          status: "completed",
          conclusion: "skipped",
        },
      ],
    })
  )
  assert.equal(draftToRunCi.ciReadyForReview, false)
  assert.equal(draftToRunCi.readyToRequestReview, false)
  assert.equal(draftToRunCi.readyToMarkReady, true)
  assert.equal(draftToRunCi.readyToMerge, false)

  // Ready standard PR with green CI and no Codex review yet -> readyToRequestReview=true
  const ciGreenNeedsReview = evaluatePrGates(
    makeBasePrSnapshot({ comments: [] })
  )
  assert.equal(ciGreenNeedsReview.ciReadyForReview, true)
  assert.equal(ciGreenNeedsReview.readyToRequestReview, true)
  assert.equal(ciGreenNeedsReview.readyToMerge, false)

  // Ready exempt PR with green CI -> readyToRequestReview=false, readyToMerge=true
  const ciGreenExempt = evaluatePrGates(
    makeBasePrSnapshot({
      comments: [],
      files: [
        {
          filename: "src/components/ui/image-preview-dialog.tsx",
          status: "modified",
          additions: 10,
          deletions: 2,
        },
      ],
    })
  )
  assert.equal(ciGreenExempt.ciReadyForReview, true)
  assert.equal(ciGreenExempt.readyToRequestReview, false)
  assert.equal(ciGreenExempt.readyToMerge, true)

  // Stale Codex commit SHA keeps PR eligible for review once CI is green, blocks merge
  const staleSha = evaluatePrGates(
    makeBasePrSnapshot({
      comments: [
        {
          id: 1,
          user: { login: CODEX_BOT_LOGIN },
          body: `<!-- codex-review-state:v1 ${JSON.stringify({
            code_review: {
              commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              status: "completed",
              has_unresolved_findings: false,
            },
          })} -->`,
        },
      ],
    })
  )
  assert.equal(staleSha.codexClean, false)
  assert.equal(staleSha.readyToRequestReview, true)
  assert.equal(staleSha.readyToMarkReady, true)
  assert.equal(staleSha.readyToMerge, false)

  // Unresolved review thread blocks merge
  const unresolved = evaluatePrGates(
    makeBasePrSnapshot({
      reviewThreads: [{ id: "PRRT_12345678", isResolved: false }],
    })
  )
  assert.equal(unresolved.readyToMarkReady, true)
  assert.equal(unresolved.readyToMerge, false)

  // Pending workflow runs block CI readiness, review trigger, and merge
  const pendingWf = evaluatePrGates(
    makeBasePrSnapshot({
      comments: [],
      workflowRuns: [
        {
          id: 99,
          name: "Fork CI",
          status: "in_progress",
          conclusion: null,
        },
      ],
    })
  )
  assert.equal(pendingWf.ciReadyForReview, false)
  assert.equal(pendingWf.readyToRequestReview, false)
  assert.equal(pendingWf.readyToMerge, false)
})

function setupMockGhHandlers({
  pr,
  gql,
  checkRuns,
  workflowRuns,
  comments,
  commits,
  reviews,
  reviewComments,
  files,
}) {
  const headSha = pr.head.sha
  const effectiveCommits = commits ?? [
    {
      sha: headSha,
      commit: { committer: { date: "2026-01-01T00:00:00Z" } },
    },
  ]
  const effectiveReviews = reviews ?? []
  const effectiveReviewComments = reviewComments ?? []
  const effectiveFiles = files ?? [
    {
      filename: "src/stores/app-workspace-store.ts",
      status: "modified",
      additions: 20,
      deletions: 5,
    },
  ]
  return {
    ghCalls: [],
    gitCalls: [],
    spawnCalls: [],
    execHandler(bin, args) {
      if (bin === "git") {
        assert.ok(
          GIT_SAFE_CONFIG_ARGS.every((flag) => args.includes(flag)),
          `expected GIT_SAFE_CONFIG_ARGS in git args: ${args.join(" ")}`
        )
        if (args.includes("remote") && args.includes("get-url")) {
          if (args.includes("origin")) {
            return "https://github.com/BillZhucn/codeg.git\n"
          }
          if (args.includes("upstream")) {
            return "https://github.com/spacering-net/codeg.git\n"
          }
        }
        if (
          args.includes("GIT_AUTHOR_IDENT") ||
          args.includes("GIT_COMMITTER_IDENT")
        ) {
          return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
        }
        if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
          return `${pr.head.ref}\n`
        }
        if (args.includes("rev-parse") && args.includes("HEAD")) {
          return `${headSha}\n`
        }
        if (args.includes("--format=%H%x09%ae%x09%ce")) {
          return `${headSha}\t53694134+BillZhucn@users.noreply.github.com\t53694134+BillZhucn@users.noreply.github.com\n`
        }
        return ""
      }
      if (bin === "gh") {
        if (args[0] === "auth") {
          throw new Error("Unexpected gh auth call during mocked workflow!")
        }
        const pathArg = args[1] || ""
        if (pathArg === `repos/${FORK_FULL_REPO}/pulls/${pr.number}`) {
          return JSON.stringify(pr)
        }
        if (pathArg.startsWith(`repos/${FORK_FULL_REPO}/commits/`)) {
          return JSON.stringify({
            total_count: checkRuns.length,
            check_runs: checkRuns,
          })
        }
        if (pathArg.startsWith(`repos/${FORK_FULL_REPO}/actions/runs`)) {
          return JSON.stringify({
            total_count: workflowRuns.length,
            workflow_runs: workflowRuns,
          })
        }
        if (
          pathArg.startsWith(
            `repos/${FORK_FULL_REPO}/issues/${pr.number}/comments`
          )
        ) {
          return JSON.stringify(comments)
        }
        if (
          pathArg.startsWith(
            `repos/${FORK_FULL_REPO}/pulls/${pr.number}/reviews`
          )
        ) {
          return JSON.stringify(effectiveReviews)
        }
        if (
          pathArg.startsWith(
            `repos/${FORK_FULL_REPO}/pulls/${pr.number}/comments`
          )
        ) {
          return JSON.stringify(effectiveReviewComments)
        }
        if (
          pathArg.startsWith(`repos/${FORK_FULL_REPO}/pulls/${pr.number}/files`)
        ) {
          return JSON.stringify(effectiveFiles)
        }
        if (
          pathArg.startsWith(
            `repos/${FORK_FULL_REPO}/pulls/${pr.number}/commits`
          )
        ) {
          return JSON.stringify(effectiveCommits)
        }
        if (pathArg === "graphql") {
          return JSON.stringify(gql)
        }
        if (args[0] === "pr" && args[1] === "create") {
          return `https://github.com/${FORK_FULL_REPO}/pull/${pr.number}\n`
        }
        if (args[0] === "pr" && args[1] === "view") {
          return JSON.stringify({
            number: pr.number,
            url: `https://github.com/${FORK_FULL_REPO}/pull/${pr.number}`,
            isDraft: pr.draft,
            headRefName: pr.head.ref,
            baseRefName: pr.base.ref,
          })
        }
        return ""
      }
      throw new Error(`Unexpected binary ${bin}`)
    },
  }
}

test("create defaults to Ready, supports --draft, and ready opens Draft PRs for CI-first", () => {
  const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const snap = makeBasePrSnapshot({
    headSha,
    pr: { number: 15, draft: false },
    comments: [],
    checkRuns: [
      {
        id: 1,
        name: "Frontend checks (Linux)",
        status: "completed",
        conclusion: "skipped",
      },
      {
        id: 2,
        name: "Rust checks (Linux)",
        status: "completed",
        conclusion: "skipped",
      },
    ],
  })
  const mock = setupMockGhHandlers({
    pr: snap.pr,
    checkRuns: snap.checkRuns,
    workflowRuns: snap.workflowRuns,
    comments: snap.comments,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
  })

  const ghActions = []
  const stdout = makeCaptureStream()
  const status = runForkPrWorkflow(
    ["create", "--title", "chore: test", "--body-file", "pr-body.md"],
    {
      repoRoot: "/repo",
      fs: makeFakeFs(),
      pathOpts: { caseInsensitive: false },
      resolveToken: () => "tok-fork",
      execFile(bin, args, opts) {
        if (bin === "gh") {
          assert.equal(opts.env.GH_TOKEN, "tok-fork")
          ghActions.push(args)
        }
        return mock.execHandler(bin, args, opts)
      },
      stdout: stdout.stream,
    }
  )
  assert.equal(status, 0)
  const createCall = ghActions.find((a) => a[0] === "pr" && a[1] === "create")
  assert.equal(createCall.includes("--draft"), false)
  assert.equal(JSON.parse(stdout.read()).draft, false)

  // --draft explicitly creates a Draft PR; combining --draft and --ready is rejected
  const draftActions = []
  const draftSnap = makeBasePrSnapshot({
    headSha,
    pr: { number: 15, draft: true },
    comments: [],
    checkRuns: snap.checkRuns,
  })
  const draftMock = setupMockGhHandlers({
    pr: draftSnap.pr,
    checkRuns: draftSnap.checkRuns,
    workflowRuns: draftSnap.workflowRuns,
    comments: draftSnap.comments,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: true,
            mergeable: "MERGEABLE",
            mergeStateStatus: "DRAFT",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
  })
  const draftCreateOut = makeCaptureStream()
  runForkPrWorkflow(
    ["create", "--title", "chore: wip", "--body-file", "pr-body.md", "--draft"],
    {
      repoRoot: "/repo",
      fs: makeFakeFs(),
      pathOpts: { caseInsensitive: false },
      resolveToken: () => "tok-fork",
      execFile(bin, args, opts) {
        if (bin === "gh") draftActions.push(args)
        return draftMock.execHandler(bin, args, opts)
      },
      stdout: draftCreateOut.stream,
    }
  )
  assert.ok(
    draftActions
      .find((a) => a[0] === "pr" && a[1] === "create")
      .includes("--draft")
  )
  assert.equal(JSON.parse(draftCreateOut.read()).draft, true)

  assert.throws(
    () =>
      runForkPrWorkflow(
        [
          "create",
          "--title",
          "chore: conflict",
          "--body-file",
          "pr-body.md",
          "--draft",
          "--ready",
        ],
        {
          repoRoot: "/repo",
          fs: makeFakeFs(),
          resolveToken: () => "tok-fork",
        }
      ),
    CliError
  )

  // ready marks Draft PR ready immediately even before Codex review runs (CI-first)
  const readyCalls = []
  const readyOut = makeCaptureStream()
  runForkPrWorkflow(["ready", "15"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args[0] === "pr" && args[1] === "ready") {
        readyCalls.push(args)
        return ""
      }
      return draftMock.execHandler(bin, args, opts)
    },
    stdout: readyOut.stream,
  })
  assert.deepEqual(readyCalls, [
    ["pr", "ready", "15", "--repo", FORK_FULL_REPO],
  ])
  assert.equal(JSON.parse(readyOut.read()).markedReady, true)
})

test("merge enforces gate.readyToMerge and passes --match-head-commit", () => {
  const snap = makeBasePrSnapshot({ pr: { number: 18, draft: false } })
  const mock = setupMockGhHandlers({
    pr: snap.pr,
    checkRuns: snap.checkRuns,
    workflowRuns: snap.workflowRuns,
    comments: snap.comments,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
  })

  const mergeCalls = []
  const stdout = makeCaptureStream()
  runForkPrWorkflow(["merge", "18"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args[0] === "pr" && args[1] === "merge") {
        mergeCalls.push(args)
        return ""
      }
      return mock.execHandler(bin, args, opts)
    },
    stdout: stdout.stream,
  })
  assert.deepEqual(mergeCalls, [
    [
      "pr",
      "merge",
      "18",
      "--repo",
      FORK_FULL_REPO,
      "--squash",
      "--delete-branch",
      "--subject",
      "Merge pull request #18",
      "--body",
      `Merged ${FORK_FULL_REPO} pull request 18 (fork/feat-demo -> ${FORK_BASE_BRANCH}) via fork-pr-workflow.`,
      "--match-head-commit",
      snap.headSha,
    ],
  ])
  assert.equal(JSON.parse(stdout.read()).merged, true)
})

test("push rejects protected branches and non-noreply commit history", () => {
  assert.throws(
    () =>
      runForkPrWorkflow(["push"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile(bin, args) {
          if (
            bin === "git" &&
            args.includes("remote") &&
            args.includes("origin")
          ) {
            return "https://github.com/BillZhucn/codeg.git\n"
          }
          if (bin === "git" && args.includes("rev-parse")) {
            return "fork/personal\n"
          }
          return ""
        },
      }),
    CliError
  )

  assert.throws(
    () =>
      runForkPrWorkflow(["push", "fork/feat-x"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile(bin, args) {
          if (
            bin === "git" &&
            args.includes("remote") &&
            args.includes("origin")
          ) {
            return "https://github.com/BillZhucn/codeg.git\n"
          }
          if (bin === "git" && args.includes("--abbrev-ref")) {
            return "fork/feat-x\n"
          }
          if (
            bin === "git" &&
            (args.includes("GIT_AUTHOR_IDENT") ||
              args.includes("GIT_COMMITTER_IDENT"))
          ) {
            return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
          }
          if (bin === "git" && args.includes("--format=%H%x09%ae%x09%ce")) {
            return "deadbeef\tprivate@example.com\t53694134+BillZhucn@users.noreply.github.com\n"
          }
          return ""
        },
      }),
    /non-noreply/
  )
})

test("sync verifies merged PR head.sha before deleting squash-merged branch with -D", () => {
  const topicBranch = "fork/feat-sync-test"
  const topicSha = "cccccccccccccccccccccccccccccccccccccccc"
  const spawnCalls = []

  const status = runForkPrWorkflow(
    ["sync", "--delete-branch", topicBranch, "--pr", "21"],
    {
      repoRoot: "/repo",
      fs: makeFakeFs(),
      resolveToken: () => "tok-fork",
      execFile(bin, args) {
        if (
          bin === "git" &&
          args.includes("remote") &&
          args.includes("get-url") &&
          args.includes("origin")
        ) {
          return "https://github.com/BillZhucn/codeg.git\n"
        }
        if (bin === "git" && args.includes("status")) return ""
        if (bin === "git" && args.includes("--abbrev-ref")) {
          return `${topicBranch}\n`
        }
        if (bin === "git" && args.includes("show-ref")) return ""
        if (bin === "git" && args.includes(`refs/heads/${topicBranch}`)) {
          return `${topicSha}\n`
        }
        if (bin === "gh" && args[1] === `repos/${FORK_FULL_REPO}/pulls/21`) {
          return JSON.stringify({
            number: 21,
            merged_at: "2026-12-18T10:00:00Z",
            base: { ref: FORK_BASE_BRANCH },
            head: { ref: topicBranch, sha: topicSha },
          })
        }
        throw new Error(`Unexpected exec: ${bin} ${args.join(" ")}`)
      },
      spawn(bin, args) {
        spawnCalls.push({ bin, args })
        if (args.includes("branch") && args.includes("-d")) {
          return { status: 1, signal: null, error: null }
        }
        return { status: 0, signal: null, error: null }
      },
      stdout: makeCaptureStream().stream,
    }
  )

  assert.equal(status, 0)
  assert.ok(
    spawnCalls.some(
      (c) =>
        c.args.includes("branch") &&
        c.args.includes("-D") &&
        c.args.includes(topicBranch)
    )
  )

  // Mismatched SHA refuses -D
  assert.throws(
    () =>
      runForkPrWorkflow(
        ["sync", "--delete-branch", topicBranch, "--pr", "21"],
        {
          repoRoot: "/repo",
          fs: makeFakeFs(),
          resolveToken: () => "tok-fork",
          execFile(bin, args) {
            if (
              bin === "git" &&
              args.includes("remote") &&
              args.includes("get-url") &&
              args.includes("origin")
            ) {
              return "https://github.com/BillZhucn/codeg.git\n"
            }
            if (bin === "git" && args.includes("status")) return ""
            if (bin === "git" && args.includes("--abbrev-ref")) {
              return `${FORK_BASE_BRANCH}\n`
            }
            if (bin === "git" && args.includes("show-ref")) return ""
            if (bin === "git" && args.includes(`refs/heads/${topicBranch}`)) {
              return `${topicSha}\n`
            }
            if (bin === "gh") {
              return JSON.stringify({
                number: 21,
                merged_at: "2026-12-18T10:00:00Z",
                base: { ref: FORK_BASE_BRANCH },
                head: {
                  ref: topicBranch,
                  sha: "dddddddddddddddddddddddddddddddddddddddd",
                },
              })
            }
            return ""
          },
          spawn(_bin, args) {
            if (args.includes("branch") && args.includes("-d")) {
              return { status: 1, signal: null, error: null }
            }
            return { status: 0, signal: null, error: null }
          },
        }
      ),
    CliError
  )
})

test("review, resolve, draft, rerun-failed, and commit enforce PR & path invariants", () => {
  const headSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  const snap = makeBasePrSnapshot({
    headSha,
    pr: { number: 33, draft: false },
    workflowRuns: [
      {
        id: 700,
        workflow_id: 1,
        name: "Fork CI",
        status: "completed",
        conclusion: "failure",
      },
      {
        id: 701,
        workflow_id: 1,
        name: "Fork CI",
        status: "completed",
        conclusion: "success",
      },
      {
        id: 800,
        workflow_id: 2,
        name: "Other CI",
        status: "completed",
        conclusion: "failure",
      },
    ],
  })
  const mock = setupMockGhHandlers({
    pr: snap.pr,
    checkRuns: snap.checkRuns,
    workflowRuns: snap.workflowRuns,
    comments: snap.comments,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { id: "PRRT_threadAAA1", isResolved: false },
                { id: "PRRT_threadBBB2", isResolved: true },
              ],
            },
          },
        },
      },
    },
  })

  // review posts @codex review for an unreviewed PR head
  const unreviewedMock = setupMockGhHandlers({
    pr: snap.pr,
    checkRuns: snap.checkRuns,
    workflowRuns: snap.workflowRuns,
    comments: [],
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
  })
  let postedBody = null
  runForkPrWorkflow(["review", "33"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("-X") && args.includes("POST")) {
        postedBody = args.find((a) => a.startsWith("body="))
        return JSON.stringify({ id: 99, html_url: "https://example.com/99" })
      }
      return unreviewedMock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.equal(
    postedBody,
    `body=@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`
  )

  // resolve rejects foreign thread ID not in PR #33
  assert.throws(
    () =>
      runForkPrWorkflow(["resolve", "33", "PRRT_foreign999"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => mock.execHandler(bin, args, opts),
      }),
    /does not belong/
  )

  // resolve --all resolves only unresolved threads on PR #33
  const resolvedOut = makeCaptureStream()
  runForkPrWorkflow(["resolve", "33", "--all"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("ResolveThread")) {
        return JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: "PRRT_threadAAA1", isResolved: true },
            },
          },
        })
      }
      return mock.execHandler(bin, args, opts)
    },
    stdout: resolvedOut.stream,
  })
  assert.deepEqual(JSON.parse(resolvedOut.read()).resolved, ["PRRT_threadAAA1"])

  // draft converts Ready PR back to draft; rerun-failed reruns failing runs
  const draftCalls = []
  runForkPrWorkflow(["draft", "33"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args[0] === "pr" && args[1] === "ready") {
        draftCalls.push(args)
        return ""
      }
      return mock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.deepEqual(draftCalls, [
    ["pr", "ready", "--undo", "33", "--repo", FORK_FULL_REPO],
  ])

  const rerunCalls = []
  runForkPrWorkflow(["rerun-failed", "33"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args[0] === "run" && args[1] === "rerun") {
        rerunCalls.push(args)
        return ""
      }
      return mock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.deepEqual(rerunCalls, [
    ["run", "rerun", "800", "--failed", "--repo", FORK_FULL_REPO],
  ])

  // commit blocks forbidden modified paths BEFORE calling git add -u
  let addInvoked = false
  assert.throws(
    () =>
      runForkPrWorkflow(["commit", "--message", "test", "--all-modified"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile(bin, args) {
          if (
            bin === "git" &&
            args.includes("remote") &&
            args.includes("get-url") &&
            args.includes("origin")
          ) {
            return "https://github.com/BillZhucn/codeg.git\n"
          }
          if (bin === "git" && args.includes("--abbrev-ref")) {
            return "fork/feat-demo\n"
          }
          if (
            bin === "git" &&
            (args.includes("GIT_AUTHOR_IDENT") ||
              args.includes("GIT_COMMITTER_IDENT"))
          ) {
            return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
          }
          if (
            bin === "git" &&
            args.includes("diff") &&
            args.includes("--name-only")
          ) {
            return "dist/installer.exe\n"
          }
          return ""
        },
        spawn() {
          addInvoked = true
          return { status: 0, signal: null, error: null }
        },
      }),
    /dist\//
  )
  assert.equal(addInvoked, false)
})

test("resolveDefaultRepoRoot and verifyForkOriginRemote support external trusted execution safely", () => {
  const inRepoRoot = resolveDefaultRepoRoot({
    scriptDir: path.join("/work", "codeg", "scripts"),
    cwd: path.join("/somewhere", "else"),
    existsSync: (p) => p === path.join(path.resolve("/work", "codeg"), ".git"),
  })
  assert.equal(inRepoRoot, path.resolve("/work", "codeg"))

  const externalCwd = resolveDefaultRepoRoot({
    scriptDir: path.join("/opt", "trusted-tools"),
    cwd: path.join("/work", "codeg"),
    existsSync: () => false,
  })
  assert.equal(externalCwd, path.resolve("/work", "codeg"))

  for (const okUrl of [
    "https://github.com/BillZhucn/codeg.git",
    "https://github.com/BillZhucn/codeg",
    "git@github.com:BillZhucn/codeg.git",
    "ssh://git@github.com/BillZhucn/codeg.git",
  ]) {
    const out = verifyForkOriginRemote("/repo", {
      env: {},
      execFile(bin, args) {
        assert.equal(bin, "git")
        assert.ok(GIT_SAFE_CONFIG_ARGS.every((flag) => args.includes(flag)))
        return `${okUrl}\n`
      },
    })
    assert.equal(out, okUrl)
  }

  for (const badUrl of [
    "https://github.com/spacering-net/codeg.git",
    "https://github.com/other/repo.git",
    "",
  ]) {
    assert.throws(
      () =>
        verifyForkOriginRemote("/repo", {
          env: {},
          execFile: () => `${badUrl}\n`,
        }),
      CliError
    )
  }
})

test("push exempts verified upstream ancestry while rejecting untrusted upstream remotes", () => {
  const seenLogArgs = []
  const spawnCalls = []
  const headSha = "ffffffffffffffffffffffffffffffffffffffff"

  const status = runForkPrWorkflow(["push", "fork/sync-upstream-v0.56.0"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args) {
      if (bin !== "git") throw new Error(`Unexpected bin: ${bin}`)
      if (args.includes("remote") && args.includes("get-url")) {
        if (args.includes("origin")) {
          return "https://github.com/BillZhucn/codeg.git\n"
        }
        if (args.includes("upstream")) {
          return "https://github.com/spacering-net/codeg.git\n"
        }
      }
      if (args.includes("--abbrev-ref")) {
        return "fork/sync-upstream-v0.56.0\n"
      }
      if (
        args.includes("GIT_AUTHOR_IDENT") ||
        args.includes("GIT_COMMITTER_IDENT")
      ) {
        return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
      }
      if (args.includes("show-ref")) return ""
      if (args.includes("for-each-ref")) {
        return [
          "refs/remotes/upstream/HEAD",
          "refs/remotes/upstream/main",
          "refs/remotes/upstream/release",
        ].join("\n")
      }
      if (args.includes("log")) {
        seenLogArgs.push(args)
        if (args.includes("--format=%H%x1f%B%x1e")) {
          return `${headSha}\x1fchore(sync): flatten upstream v0.56.0\x1e`
        }
        return `${headSha}\t53694134+BillZhucn@users.noreply.github.com\t53694134+BillZhucn@users.noreply.github.com\n`
      }
      if (args.includes("rev-list") && args.includes("--merges")) {
        return ""
      }
      if (args.includes("rev-parse") && args.includes("HEAD")) {
        return `${headSha}\n`
      }
      return ""
    },
    spawn(bin, args) {
      spawnCalls.push({ bin, args })
      return { status: 0, signal: null, error: null }
    },
    stdout: makeCaptureStream().stream,
  })

  assert.equal(status, 0)
  const identLogs = seenLogArgs.filter((args) =>
    args.includes("--format=%H%x09%ae%x09%ce")
  )
  assert.equal(identLogs.length, 1)
  assert.ok(identLogs[0].includes(`^origin/${FORK_BASE_BRANCH}`))
  assert.ok(identLogs[0].includes("^refs/remotes/upstream/main"))
  assert.ok(identLogs[0].includes("^refs/remotes/upstream/release"))
  assert.equal(identLogs[0].includes("^refs/remotes/upstream/HEAD"), false)
  assert.equal(spawnCalls.length, 1)

  const untrustedExcludes = getVerifiedUpstreamExcludeRefs("/repo", {
    env: {},
    execFile(bin, args) {
      if (
        bin === "git" &&
        args.includes("remote") &&
        args.includes("upstream")
      ) {
        return "https://github.com/evil/codeg.git\n"
      }
      throw new Error("should not query for-each-ref on untrusted remote")
    },
  })
  assert.deepEqual(untrustedExcludes, [])
})

test("findExistingCodexReviewTrigger and review prevent duplicate triggers per head commit", () => {
  const headSha = "ffffffffffffffffffffffffffffffffffffffff"
  const commitDate = "2026-12-18T19:36:30Z"
  const basePr = {
    number: 44,
    state: "open",
    draft: false,
    head: { ref: "fork/feat-single-trigger", sha: headSha },
    base: { ref: FORK_BASE_BRANCH },
  }
  const baseGql = {
    data: {
      repository: {
        pullRequest: {
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    },
  }

  // Blocks when human already requested @codex review on or after headCommitDate
  const queuedComments = [
    {
      id: 7001,
      user: { login: "BillZhucn" },
      created_at: "2026-12-18T19:37:38Z",
      body: "@codex review",
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(headSha, queuedComments, commitDate),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 7001,
      createdAt: "2026-12-18T19:37:38Z",
    }
  )

  const queuedMock = setupMockGhHandlers({
    pr: basePr,
    gql: baseGql,
    checkRuns: [
      {
        id: 201,
        name: "Frontend checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
      {
        id: 202,
        name: "Rust checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
    ],
    workflowRuns: [
      {
        id: 9001,
        name: "Fork CI",
        event: "pull_request",
        status: "completed",
        conclusion: "success",
      },
    ],
    comments: queuedComments,
    commits: [{ sha: headSha, commit: { committer: { date: commitDate } } }],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["review", "44"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => queuedMock.execHandler(bin, args, opts),
      }),
    /already requested for head/
  )

  // --force bypasses the duplicate-trigger guard
  let forcedBody = null
  runForkPrWorkflow(["review", "44", "--force"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("-X") && args.includes("POST")) {
        forcedBody = args.find((a) => a.startsWith("body="))
        return JSON.stringify({ id: 100, html_url: "https://example.com/100" })
      }
      return queuedMock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.equal(
    forcedBody,
    `body=@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`
  )

  // Blocks when codex-review-state:v1 is running or completed on headSha
  for (const status of ["running", "completed"]) {
    const stateComments = [
      {
        id: 7002,
        user: { login: CODEX_BOT_LOGIN },
        created_at: "2026-12-18T19:40:00Z",
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: headSha,
            status,
            has_unresolved_findings: status === "completed" ? false : null,
          },
        })} -->`,
      },
    ]
    const stateResult = findExistingCodexReviewTrigger(
      headSha,
      stateComments,
      commitDate
    )
    assert.equal(stateResult.blocked, true)
    assert.equal(stateResult.reason, status)
  }

  // Ignores bot help text mentioning @codex review
  const botHelpComments = [
    {
      id: 7003,
      user: { login: CODEX_BOT_LOGIN },
      created_at: "2026-12-18T19:40:00Z",
      body: 'Comment "@codex review" to trigger another review.',
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(headSha, botHelpComments, commitDate),
    { blocked: false }
  )

  // Allows triggering on a newer head commit created after an earlier human trigger
  const newerCommitDate = "2026-12-18T19:50:00Z"
  assert.deepEqual(
    findExistingCodexReviewTrigger(headSha, queuedComments, newerCommitDate),
    { blocked: false }
  )

  // Tagged request for an older commit A never blocks a newer commit B even if B was committed earlier
  const olderSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const taggedForOlder = [
    {
      id: 7004,
      user: { login: "BillZhucn" },
      created_at: "2026-12-18T12:10:00Z",
      body: `@codex review\n<!-- fork-pr-review-request:v1 ${olderSha} -->`,
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      taggedForOlder,
      "2026-12-18T12:05:00Z"
    ),
    { blocked: false }
  )

  // Tagged request matching headSha blocks even if headCommitDate is later
  const taggedForHead = [
    {
      id: 7005,
      user: { login: "BillZhucn" },
      created_at: "2026-12-18T12:10:00Z",
      body: `@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`,
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      taggedForHead,
      "2026-12-18T12:15:00Z"
    ),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 7005,
      createdAt: "2026-12-18T12:10:00Z",
    }
  )

  // Untagged request stays preserved even if an older review finishes afterward
  const legacyThenBotCompletedOlder = [
    {
      id: 7006,
      user: { login: "BillZhucn" },
      created_at: "2026-12-18T12:10:00Z",
      body: "@codex review",
    },
    {
      id: 7007,
      user: { login: CODEX_BOT_LOGIN },
      created_at: "2026-12-18T12:08:00Z",
      updated_at: "2026-12-18T12:12:00Z",
      body: `<!-- codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: olderSha,
          status: "completed",
          has_unresolved_findings: false,
        },
      })} -->`,
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      legacyThenBotCompletedOlder,
      "2026-12-18T12:05:00Z"
    ),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 7006,
      createdAt: "2026-12-18T12:10:00Z",
    }
  )
  assert.deepEqual(
    findExistingCodexReviewTrigger(headSha, legacyThenBotCompletedOlder, null),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 7006,
      createdAt: "2026-12-18T12:10:00Z",
    }
  )
})

test("resolveWorkflowToken uses GH_TOKEN only in GitHub Actions for BillZhucn/codeg", () => {
  const invoke = (env) => {
    let called = false
    const token = resolveWorkflowToken("BillZhucn", {
      env,
      execFile() {
        called = true
        return "local-gh-auth-token\n"
      },
    })
    return { token, called }
  }

  assert.deepEqual(
    invoke({
      GITHUB_REPOSITORY: FORK_FULL_REPO,
      GH_TOKEN: "ci-token",
    }),
    { token: "local-gh-auth-token", called: true }
  )
  assert.deepEqual(
    invoke({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "other-owner/codeg",
      GH_TOKEN: "ci-token",
    }),
    { token: "local-gh-auth-token", called: true }
  )
  assert.deepEqual(
    invoke({
      GITHUB_ACTIONS: "true",
      GH_TOKEN: "ci-token",
    }),
    { token: "local-gh-auth-token", called: true }
  )
  assert.deepEqual(
    invoke({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "billzhucn/codeg",
      GH_TOKEN: "  ci-token-123  ",
    }),
    { token: "ci-token-123", called: false }
  )
  assert.deepEqual(
    invoke({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: FORK_FULL_REPO,
      GH_TOKEN: "   ",
    }),
    { token: "local-gh-auth-token", called: true }
  )
})

test("push allows GitHub Actions bot commits in history while local identity stays strict", () => {
  const botEmail = "41898282+github-actions[bot]@users.noreply.github.com"
  assert.ok(GITHUB_ACTIONS_BOT_EMAIL_RE.test(botEmail))
  assert.equal(
    parseGitIdent(`github-actions[bot] <${botEmail}> 1797613521 +0000`)
      .noreplyOk,
    false
  )

  const runPushWithLog = (logOutput) =>
    runForkPrWorkflow(["push", "fork/feat-acp-bump-antigravity-1.6.1"], {
      repoRoot: "/repo",
      fs: makeFakeFs(),
      resolveToken: () => "tok-fork",
      execFile(bin, args) {
        if (bin !== "git") throw new Error(`Unexpected bin: ${bin}`)
        if (args.includes("remote") && args.includes("get-url")) {
          if (args.includes("origin")) {
            return "https://github.com/BillZhucn/codeg.git\n"
          }
          return ""
        }
        if (args.includes("--abbrev-ref")) {
          return "fork/feat-acp-bump-antigravity-1.6.1\n"
        }
        if (
          args.includes("GIT_AUTHOR_IDENT") ||
          args.includes("GIT_COMMITTER_IDENT")
        ) {
          return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
        }
        if (args.includes("show-ref")) return ""
        if (args.includes("for-each-ref")) return ""
        if (args.includes("log")) return logOutput
        return ""
      },
      spawn() {
        return { status: 0, signal: null, error: null }
      },
      stdout: makeCaptureStream().stream,
    })

  assert.equal(
    runPushWithLog(
      [
        `1111111111111111111111111111111111111111\t53694134+BillZhucn@users.noreply.github.com\t53694134+BillZhucn@users.noreply.github.com`,
        `2222222222222222222222222222222222222222\t${botEmail}\t${botEmail}`,
      ].join("\n")
    ),
    0
  )

  assert.throws(
    () =>
      runPushWithLog(
        `3333333333333333333333333333333333333333\tprivate@example.com\t${botEmail}\n`
      ),
    /non-noreply/
  )
})

test("classifyPrReviewPolicy separates exempt low-risk PRs from standard PRs", () => {
  const acpOk = classifyPrReviewPolicy(
    { head: { ref: "fork/feat-acp-bump-antigravity-1.6.4" } },
    [
      {
        filename: "src-tauri/crates/codeg-core/src/acp/registry.rs",
        status: "modified",
        additions: 14,
        deletions: 14,
      },
      {
        filename: "src-tauri/crates/codeg-acp/src/acp/latest_release.rs",
        status: "modified",
        additions: 10,
        deletions: 10,
      },
    ]
  )
  assert.equal(acpOk.tier, "exempt")
  assert.equal(acpOk.reason, "acp_bump")
  assert.equal(acpOk.codexRequired, false)

  const acpExtra = classifyPrReviewPolicy(
    { head: { ref: "fork/feat-acp-bump-antigravity-1.6.4" } },
    [
      {
        filename: "src-tauri/crates/codeg-core/src/acp/registry.rs",
        status: "modified",
      },
      { filename: "src/lib/api.ts", status: "modified" },
    ]
  )
  assert.equal(acpExtra.tier, "standard")

  const releaseOk = classifyPrReviewPolicy(
    {
      head: { ref: "fork/feat-release-v0.59.0-2" },
      title: "chore(release): prepare v0.59.0-2",
    },
    [
      { filename: "package.json", status: "modified" },
      { filename: "src-tauri/Cargo.lock", status: "modified" },
      { filename: "FORK_CHANGELOG.md", status: "modified" },
    ]
  )
  assert.equal(releaseOk.reason, "release_prep")
  assert.equal(releaseOk.codexRequired, false)

  const releaseSneaky = classifyPrReviewPolicy(
    {
      head: { ref: "fork/feat-release-v0.59.0-2" },
      title: "chore(release): prepare v0.59.0-2",
    },
    [
      { filename: "package.json", status: "modified" },
      { filename: "src/components/ui/button.tsx", status: "modified" },
    ]
  )
  assert.equal(releaseSneaky.tier, "standard")

  assert.equal(
    classifyPrReviewPolicy({}, [{ filename: "docs/a.md", status: "modified" }])
      .reason,
    "docs_only"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "src-tauri/genui/spec.md", status: "modified" },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      {
        filename: "docs/moved.md",
        previous_filename: "src/lib/api.ts",
        status: "renamed",
      },
    ]).tier,
    "standard"
  )

  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "src/i18n/messages/en.json", status: "modified" },
      { filename: "src/components/ui/button.test.tsx", status: "modified" },
      { filename: "src/app/globals.css", status: "modified" },
    ]).reason,
    "tests_or_i18n_only"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "scripts/fork-pr-workflow.test.mjs", status: "modified" },
    ]).tier,
    "standard"
  )

  const smallUi = classifyPrReviewPolicy({}, [
    {
      filename: "src/components/ui/image-preview-dialog.tsx",
      status: "modified",
      additions: 44,
      deletions: 13,
    },
    {
      filename: "src/hooks/use-picture-zoom.ts",
      status: "modified",
      additions: 11,
      deletions: 1,
    },
    {
      filename: "src/components/ui/image-preview-dialog.test.tsx",
      status: "modified",
      additions: 62,
      deletions: 0,
    },
  ])
  assert.equal(smallUi.tier, "exempt")
  assert.equal(smallUi.reason, "small_ui_only")
  assert.equal(smallUi.prodFileCount, 2)
  assert.equal(smallUi.prodChangedLines, 69)

  // Over 2 prod files, over 100 prod lines, high-risk paths, or missing counts stay standard
  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "src/a.tsx", additions: 1, deletions: 0 },
      { filename: "src/b.tsx", additions: 1, deletions: 0 },
      { filename: "src/c.tsx", additions: 1, deletions: 0 },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "src/a.tsx", additions: 60, deletions: 41 },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      {
        filename: "src/stores/app-workspace-store.ts",
        additions: 1,
        deletions: 1,
      },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      {
        filename: "src/contexts/acp-connections-context.tsx",
        additions: 1,
        deletions: 1,
      },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      {
        filename: "src/components/conversations/conversation-detail-panel.tsx",
        additions: 1,
        deletions: 1,
      },
    ]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [{ filename: "src/a.tsx" }]).tier,
    "standard"
  )
  assert.equal(
    classifyPrReviewPolicy({}, [
      { filename: "src-tauri/src/lib.rs", additions: 1, deletions: 0 },
    ]).tier,
    "standard"
  )
  assert.equal(classifyPrReviewPolicy({}, []).tier, "standard")
  assert.equal(classifyPrReviewPolicy({}, null).tier, "standard")
})

test("findExistingCodexReviewTrigger retries after failed status and detects usage limits", () => {
  const headSha = "1234567890abcdef1234567890abcdef12345678"
  const failedComments = [
    {
      id: 1,
      user: { login: "BillZhucn" },
      created_at: "2026-12-24T22:17:16Z",
      body: `@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`,
    },
    {
      id: 2,
      user: { login: CODEX_BOT_LOGIN },
      created_at: "2026-12-24T22:17:23Z",
      updated_at: "2026-12-24T22:17:23Z",
      body: `<!-- codex-review-state:v1 ${JSON.stringify({
        code_review: {
          commit_sha: headSha,
          has_any_findings: true,
          has_unresolved_findings: true,
          status: "failed",
        },
        security_review: {
          commit_sha: null,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: null,
        },
      })} -->`,
    },
    {
      id: 3,
      user: { login: CODEX_BOT_LOGIN },
      created_at: "2026-12-24T22:17:25Z",
      body: "You have reached your Codex usage limits for code reviews.",
    },
  ]

  assert.equal(detectCodexUsageLimitHit(failedComments), true)
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      failedComments,
      "2026-12-24T22:15:00Z"
    ),
    { blocked: false, retryingFailed: true }
  )

  // Posting a new retry comment after failedAt blocks duplicate retries again
  const retriedComments = [
    ...failedComments,
    {
      id: 4,
      user: { login: "BillZhucn" },
      created_at: "2026-12-24T22:30:00Z",
      body: `@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`,
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      retriedComments,
      "2026-12-24T22:15:00Z"
    ),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 4,
      createdAt: "2026-12-24T22:30:00Z",
    }
  )

  // Newer manual untagged @codex review after failedAt must not be masked by
  // the older failed script-tagged comment
  const manualRetryComments = [
    ...failedComments,
    {
      id: 5,
      user: { login: "BillZhucn" },
      created_at: "2026-12-24T22:25:00Z",
      body: "@codex review",
    },
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      manualRetryComments,
      "2026-12-24T22:15:00Z"
    ),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 5,
      createdAt: "2026-12-24T22:25:00Z",
    }
  )

  // Older untagged @codex review followed by newer failed tagged request still
  // allows retrying the failed request
  const olderUntaggedComments = [
    {
      id: 6,
      user: { login: "BillZhucn" },
      created_at: "2026-12-24T22:16:00Z",
      body: "@codex review",
    },
    ...failedComments,
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      olderUntaggedComments,
      "2026-12-24T22:15:00Z"
    ),
    { blocked: false, retryingFailed: true }
  )

  // Tagged request with missing created_at stays conservatively blocked even
  // when an older untagged request also exists
  const untimestampedTaggedComments = [
    {
      id: 7,
      user: { login: "BillZhucn" },
      created_at: "2026-12-24T22:16:00Z",
      body: "@codex review",
    },
    {
      id: 8,
      user: { login: "BillZhucn" },
      body: `@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`,
    },
    failedComments[1],
  ]
  assert.deepEqual(
    findExistingCodexReviewTrigger(
      headSha,
      untimestampedTaggedComments,
      "2026-12-24T22:15:00Z"
    ),
    {
      blocked: true,
      reason: "already_requested",
      headSha,
      commentId: 8,
      createdAt: null,
    }
  )
})

test("summarizeCodexReviewRounds, P0/P1 gating, exempt PRs, and merge --skip-review-check", () => {
  assert.equal(isCodexBotLogin(CODEX_BOT_LOGIN), true)
  assert.equal(isCodexBotLogin(CODEX_BOT_GRAPHQL_LOGIN), true)
  assert.equal(isCodexBotLogin("BillZhucn"), false)
  assert.equal(extractCodexFindingSeverity("![P1 Badge](url)"), "P1")
  assert.equal(extractCodexFindingSeverity("![P2 Badge](url)"), "P2")
  assert.equal(extractCodexFindingSeverity("no badge"), null)

  const sha1 = "1111111111111111111111111111111111111111"
  const sha2 = "2222222222222222222222222222222222222222"
  const sha3 = "3333333333333333333333333333333333333333"

  // Exempt small_ui_only PR satisfies gate even with a prior failed usage-limit state
  const exemptGate = evaluatePrGates(
    makeBasePrSnapshot({
      headSha: sha1,
      pr: { draft: true },
      files: [
        {
          filename: "src/components/ui/image-preview-dialog.tsx",
          status: "modified",
          additions: 10,
          deletions: 2,
        },
      ],
      comments: [
        {
          id: 1,
          user: { login: CODEX_BOT_LOGIN },
          created_at: "2026-12-24T22:17:23Z",
          body: `<!-- codex-review-state:v1 ${JSON.stringify({
            code_review: {
              commit_sha: sha1,
              status: "failed",
              has_unresolved_findings: true,
            },
          })} -->`,
        },
        {
          id: 2,
          user: { login: CODEX_BOT_LOGIN },
          created_at: "2026-12-24T22:17:25Z",
          body: "You have reached your Codex usage limits for code reviews.",
        },
      ],
    })
  )
  assert.equal(exemptGate.codexUsageLimitHit, true)
  assert.equal(exemptGate.codexSatisfied, true)
  assert.equal(exemptGate.codexSatisfactionReason, "exempt")
  assert.equal(exemptGate.readyToMarkReady, true)

  // Exempt PR still blocks while a review is actively running
  const exemptRunning = evaluatePrGates(
    makeBasePrSnapshot({
      headSha: sha1,
      files: [
        {
          filename: "docs/guide.md",
          status: "modified",
          additions: 5,
          deletions: 0,
        },
      ],
      comments: [
        {
          id: 1,
          user: { login: CODEX_BOT_LOGIN },
          body: `<!-- codex-review-state:v1 ${JSON.stringify({
            code_review: { commit_sha: sha1, status: "running" },
          })} -->`,
        },
      ],
    })
  )
  assert.equal(exemptRunning.codexSatisfied, false)
  assert.equal(exemptRunning.readyToMerge, false)

  // Standard PR with 2 completed P2 rounds and 0 unresolved threads hits round cap
  const roundCapSnap = makeBasePrSnapshot({
    headSha: sha3,
    comments: [
      {
        id: 10,
        user: { login: CODEX_BOT_LOGIN },
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: sha2,
            has_any_findings: true,
            has_unresolved_findings: true,
            status: "completed",
          },
        })} -->`,
      },
    ],
    reviewComments: [
      {
        id: 101,
        pull_request_review_id: 1,
        user: { login: CODEX_BOT_LOGIN },
        original_commit_id: sha1,
        body: "![P2 Badge](x) minor edge case 1",
      },
      {
        id: 102,
        pull_request_review_id: 2,
        user: { login: CODEX_BOT_LOGIN },
        original_commit_id: sha2,
        body: "![P2 Badge](x) minor edge case 2",
      },
    ],
    reviewThreads: [{ id: "PRRT_resolved1", isResolved: true }],
  })
  const roundCapGate = evaluatePrGates(roundCapSnap)
  assert.equal(roundCapGate.codexCompletedRounds, 2)
  assert.equal(roundCapGate.codexLatestReviewHasHighSeverity, false)
  assert.equal(roundCapGate.codexRoundCapReached, true)
  assert.equal(roundCapGate.codexSatisfied, true)
  assert.equal(roundCapGate.codexSatisfactionReason, "round_cap")
  assert.equal(roundCapGate.readyToMarkReady, true)
  assert.equal(roundCapGate.readyToMerge, true)

  // Standard PR with P1 in Round 2 does NOT cap out and allows Round 3
  const p1RoundComments = [
    {
      id: 201,
      pull_request_review_id: 1,
      user: { login: CODEX_BOT_LOGIN },
      original_commit_id: sha1,
      body: "![P2 Badge](x) minor edge case",
    },
    {
      id: 202,
      pull_request_review_id: 2,
      user: { login: CODEX_BOT_LOGIN },
      original_commit_id: sha2,
      body: "![P1 Badge](x) real data loss risk",
    },
  ]
  const p1Gate = evaluatePrGates(
    makeBasePrSnapshot({
      headSha: sha3,
      comments: roundCapSnap.comments,
      reviewComments: p1RoundComments,
      reviewThreads: [],
    })
  )
  assert.equal(p1Gate.codexCompletedRounds, 2)
  assert.equal(p1Gate.codexLatestReviewHasHighSeverity, true)
  assert.equal(p1Gate.codexRoundCapReached, false)
  assert.equal(p1Gate.codexSatisfied, false)

  // GraphQL login without [bot] still flags unresolved P1 findings on exempt PRs
  const gqlP1Summary = summarizeCodexReviewRounds({
    reviewThreads: [
      {
        id: "PRRT_high1",
        isResolved: false,
        comments: {
          nodes: [
            {
              author: { login: CODEX_BOT_GRAPHQL_LOGIN },
              body: "![P1 Badge](x) severe issue",
            },
          ],
        },
      },
    ],
  })
  assert.equal(gqlP1Summary.unresolvedHighSeverityCount, 1)

  // Abbreviated SHA in receipt (7 chars) deduplicates with full 40-char SHA in state/review
  const abbrevSummary = summarizeCodexReviewRounds({
    comments: [
      {
        id: 1,
        user: { login: CODEX_BOT_LOGIN },
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: "1234567890abcdef1234567890abcdef12345678",
            status: "completed",
            has_any_findings: true,
            has_unresolved_findings: true,
          },
        })} -->`,
      },
      {
        id: 2,
        user: { login: CODEX_BOT_LOGIN },
        body: "<!-- codex-review-receipt:v1 -->\n**Reviewed commit:** `1234567`",
      },
    ],
    reviews: [
      {
        id: 10,
        user: { login: CODEX_BOT_LOGIN },
        state: "COMMENTED",
        commit_id: "1234567890abcdef1234567890abcdef12345678",
        body: "review body",
      },
    ],
    reviewComments: [
      {
        id: 20,
        pull_request_review_id: 10,
        user: { login: CODEX_BOT_LOGIN },
        original_commit_id: "1234567890",
        body: "![P1 Badge](x) matches full state SHA",
      },
    ],
  })
  assert.equal(abbrevSummary.completedRounds, 1)
  assert.deepEqual(abbrevSummary.completedCommitKeys, [
    "1234567890abcdef1234567890abcdef12345678",
  ])
  assert.equal(abbrevSummary.latestReviewHasHighSeverity, true)

  // handleReview skips exempt PR without POSTing unless --force is passed
  const exemptPrMock = setupMockGhHandlers({
    pr: {
      number: 85,
      state: "open",
      draft: true,
      head: { ref: "fork/fix-ui-tiny", sha: sha1 },
      base: { ref: FORK_BASE_BRANCH },
    },
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: true,
            mergeable: "MERGEABLE",
            mergeStateStatus: "DRAFT",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: [],
    workflowRuns: [],
    comments: [],
    files: [
      {
        filename: "src/components/ui/image-preview-dialog.tsx",
        status: "modified",
        additions: 12,
        deletions: 4,
      },
    ],
  })
  let postCount = 0
  const skipOut = makeCaptureStream()
  runForkPrWorkflow(["review", "85"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("POST")) {
        postCount += 1
        return JSON.stringify({ id: 500 })
      }
      return exemptPrMock.execHandler(bin, args, opts)
    },
    stdout: skipOut.stream,
  })
  assert.equal(postCount, 0)
  assert.equal(JSON.parse(skipOut.read()).exempt, true)

  runForkPrWorkflow(["review", "85", "--force"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("POST")) {
        postCount += 1
        return JSON.stringify({ id: 501 })
      }
      return exemptPrMock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.equal(postCount, 1)

  // handleReview blocks Round 3 on capped PR (P2 only) and allows Round 3 on P1 PR
  const capMock = setupMockGhHandlers({
    pr: roundCapSnap.pr,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: roundCapSnap.checkRuns,
    workflowRuns: roundCapSnap.workflowRuns,
    comments: roundCapSnap.comments,
    reviewComments: roundCapSnap.reviewComments,
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["review", "12"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => capMock.execHandler(bin, args, opts),
      }),
    /round 3/i
  )

  const p1Mock = setupMockGhHandlers({
    pr: roundCapSnap.pr,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: roundCapSnap.checkRuns,
    workflowRuns: roundCapSnap.workflowRuns,
    comments: roundCapSnap.comments,
    reviewComments: p1RoundComments,
  })
  const p1ReviewOut = makeCaptureStream()
  runForkPrWorkflow(["review", "12"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("POST")) {
        return JSON.stringify({ id: 777 })
      }
      return p1Mock.execHandler(bin, args, opts)
    },
    stdout: p1ReviewOut.stream,
  })
  assert.equal(JSON.parse(p1ReviewOut.read()).round, 3)

  // handleMerge --skip-review-check succeeds with clean CI & 0 threads even without Codex
  const noCodexSnap = makeBasePrSnapshot({
    pr: { number: 88, draft: false },
    comments: [],
  })
  const noCodexMock = setupMockGhHandlers({
    pr: noCodexSnap.pr,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: noCodexSnap.checkRuns,
    workflowRuns: noCodexSnap.workflowRuns,
    comments: [],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["merge", "88"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => noCodexMock.execHandler(bin, args, opts),
      }),
    CliError
  )
  const skipMergeOut = makeCaptureStream()
  runForkPrWorkflow(["merge", "88", "--skip-review-check"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args[0] === "pr" && args[1] === "merge") {
        return ""
      }
      return noCodexMock.execHandler(bin, args, opts)
    },
    stdout: skipMergeOut.stream,
  })
  assert.equal(JSON.parse(skipMergeOut.read()).skippedReviewCheck, true)

  // --skip-review-check still refuses when CI failed
  const badCiMock = setupMockGhHandlers({
    pr: noCodexSnap.pr,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: [
      {
        id: 1,
        name: "Frontend checks (Linux)",
        status: "completed",
        conclusion: "failure",
      },
      {
        id: 2,
        name: "Rust checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
    ],
    workflowRuns: noCodexSnap.workflowRuns,
    comments: [],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["merge", "88", "--skip-review-check"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => badCiMock.execHandler(bin, args, opts),
      }),
    /Frontend checks/
  )
})

test("review enforces CI-first before spending Codex credits on standard PRs", () => {
  const headSha = "9999999999999999999999999999999999999999"
  const draftMock = setupMockGhHandlers({
    pr: {
      number: 91,
      state: "open",
      draft: true,
      head: { ref: "fork/feat-ci-first", sha: headSha },
      base: { ref: FORK_BASE_BRANCH },
    },
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: true,
            mergeable: "MERGEABLE",
            mergeStateStatus: "DRAFT",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
    checkRuns: [],
    workflowRuns: [],
    comments: [],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["review", "91"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) => draftMock.execHandler(bin, args, opts),
      }),
    /still in Draft/
  )

  function readyPr() {
    return {
      pr: {
        number: 91,
        state: "open",
        draft: false,
        head: { ref: "fork/feat-ci-first", sha: headSha },
        base: { ref: FORK_BASE_BRANCH },
      },
      gql: {
        data: {
          repository: {
            pullRequest: {
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
    }
  }

  const pendingCiMock = setupMockGhHandlers({
    ...readyPr(),
    checkRuns: [
      {
        id: 1,
        name: "Frontend checks (Linux)",
        status: "in_progress",
        conclusion: null,
      },
    ],
    workflowRuns: [
      {
        id: 10,
        name: "Fork CI",
        status: "in_progress",
        conclusion: null,
      },
    ],
    comments: [],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["review", "91"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) =>
          pendingCiMock.execHandler(bin, args, opts),
      }),
    /Fork CI must pass cleanly/
  )

  const failedCiMock = setupMockGhHandlers({
    ...readyPr(),
    checkRuns: [
      {
        id: 1,
        name: "Frontend checks (Linux)",
        status: "completed",
        conclusion: "failure",
      },
      {
        id: 2,
        name: "Rust checks (Linux)",
        status: "completed",
        conclusion: "success",
      },
    ],
    workflowRuns: [
      {
        id: 10,
        name: "Fork CI",
        status: "completed",
        conclusion: "failure",
      },
    ],
    comments: [],
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["review", "91"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) =>
          failedCiMock.execHandler(bin, args, opts),
      }),
    /Fork CI must pass cleanly/
  )

  // --force overrides the CI-first guard when explicitly requested
  let forcePosted = false
  runForkPrWorkflow(["review", "91", "--force"], {
    repoRoot: "/repo",
    fs: makeFakeFs(),
    resolveToken: () => "tok-fork",
    execFile(bin, args, opts) {
      if (bin === "gh" && args.includes("POST")) {
        forcePosted = true
        return JSON.stringify({ id: 901 })
      }
      return failedCiMock.execHandler(bin, args, opts)
    },
    stdout: makeCaptureStream().stream,
  })
  assert.equal(forcePosted, true)
})

test("buildSquashCommitMessage and findUpstreamCrossRefViolations prevent upstream cross-references", () => {
  assert.deepEqual(
    buildSquashCommitMessage({
      number: 99,
      title: "chore(sync): 同步上游 v0.60.0\n  line 2",
      head: { ref: "fork/sync-upstream-v0.60.0" },
      base: { ref: FORK_BASE_BRANCH },
    }),
    {
      subject: "chore(sync): 同步上游 v0.60.0 line 2 (#99)",
      body: `Merged ${FORK_FULL_REPO} pull request 99 (fork/sync-upstream-v0.60.0 -> ${FORK_BASE_BRANCH}) via fork-pr-workflow.`,
    }
  )
  assert.equal(
    buildSquashCommitMessage({ number: 12, title: "fix: clean (#12)" }).subject,
    "fix: clean (#12)"
  )
  assert.equal(
    buildSquashCommitMessage({ number: 12, title: "   " }).subject,
    "Merge pull request #12"
  )

  for (const bad of [
    "See https://github.com/spacering-net/codeg/issues/1524",
    "Port https://github.com/spacering-net/codeg/pull/1570",
    "From spacering-net/codeg#1538",
    "Fixes #1524",
    "Closes: #1527",
    "resolved #1538",
  ]) {
    assert.ok(
      findUpstreamCrossRefViolations(bad).length > 0,
      `expected violation for ${bad}`
    )
  }

  for (const ok of [
    "fix: quote tiles (#95)",
    "PR #99 clean sync",
    "bump @agentclientprotocol/codex-acp to 2.18.0",
    "Merged BillZhucn/codeg pull request 99 (fork/sync-upstream-v0.60.0 -> fork/personal) via fork-pr-workflow.",
  ]) {
    assert.deepEqual(
      findUpstreamCrossRefViolations(ok),
      [],
      `unexpected violation for ${ok}`
    )
  }

  // handleMerge refuses PR whose title contains an upstream cross-reference
  const badTitleSnap = makeBasePrSnapshot({
    pr: { number: 77, draft: false, title: "fix: port Fixes #1524" },
  })
  const badTitleMock = setupMockGhHandlers({
    pr: badTitleSnap.pr,
    checkRuns: badTitleSnap.checkRuns,
    workflowRuns: badTitleSnap.workflowRuns,
    comments: badTitleSnap.comments,
    gql: {
      data: {
        repository: {
          pullRequest: {
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    },
  })
  assert.throws(
    () =>
      runForkPrWorkflow(["merge", "77"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: (bin, args, opts) =>
          badTitleMock.execHandler(bin, args, opts),
      }),
    /upstream issue\/PR cross-reference/
  )

  // handlePush refuses unflattened merge commits on fork/sync-upstream-* unless --allow-upstream-history
  const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const makeSyncPushExec = (mergesOut, msgOut) => (bin, args) => {
    if (bin !== "git") throw new Error(`Unexpected bin: ${bin}`)
    if (args.includes("remote") && args.includes("origin")) {
      return "https://github.com/BillZhucn/codeg.git\n"
    }
    if (args.includes("remote") && args.includes("upstream")) {
      return "https://github.com/spacering-net/codeg.git\n"
    }
    if (args.includes("--abbrev-ref")) return "fork/sync-upstream-v0.61.0\n"
    if (
      args.includes("GIT_AUTHOR_IDENT") ||
      args.includes("GIT_COMMITTER_IDENT")
    ) {
      return "Bill <53694134+BillZhucn@users.noreply.github.com> 1797613521 +0000\n"
    }
    if (args.includes("show-ref")) return ""
    if (args.includes("for-each-ref")) return ""
    if (args.includes("rev-list") && args.includes("--merges")) return mergesOut
    if (args.includes("log") && args.includes("--format=%H%x09%ae%x09%ce")) {
      return `${headSha}\t53694134+BillZhucn@users.noreply.github.com\t53694134+BillZhucn@users.noreply.github.com\n`
    }
    if (args.includes("log") && args.includes("--format=%H%x1f%B%x1e")) {
      return msgOut
    }
    if (args.includes("rev-parse") && args.includes("HEAD")) {
      return `${headSha}\n`
    }
    return ""
  }

  assert.throws(
    () =>
      runForkPrWorkflow(["push", "fork/sync-upstream-v0.61.0"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: makeSyncPushExec(
          "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n",
          `${headSha}\x1fchore(sync): v0.61.0\x1e`
        ),
      }),
    /unflattened merge commit/
  )

  const allowedStatus = runForkPrWorkflow(
    ["push", "--allow-upstream-history", "fork/sync-upstream-v0.61.0"],
    {
      repoRoot: "/repo",
      fs: makeFakeFs(),
      resolveToken: () => "tok-fork",
      execFile: makeSyncPushExec(
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n",
        `${headSha}\x1fchore(sync): v0.61.0\x1e`
      ),
      spawn: () => ({ status: 0, signal: null, error: null }),
      stdout: makeCaptureStream().stream,
    }
  )
  assert.equal(allowedStatus, 0)

  // handlePush refuses local commits carrying upstream closing keywords or links
  assert.throws(
    () =>
      runForkPrWorkflow(["push", "fork/sync-upstream-v0.61.0"], {
        repoRoot: "/repo",
        fs: makeFakeFs(),
        resolveToken: () => "tok-fork",
        execFile: makeSyncPushExec(
          "",
          `${headSha}\x1fchore(sync): v0.61.0\n\nFixes #1524\x1e`
        ),
      }),
    /upstream issue\/PR cross-reference/
  )
})

test("CLI subprocess smoke tests for --help and rejected subcommands", () => {
  const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], {
    encoding: "utf8",
  })
  assert.match(helpOut, /Usage: node scripts\/fork-pr-workflow\.mjs/)

  for (const badArgs of [["unknown-cmd"], ["poll", "0"], ["push", "main"]]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [SCRIPT_PATH, ...badArgs], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      (err) => err.status !== 0
    )
  }
})

test("sync and incomplete GitHub file lists cannot qualify for review exemptions", () => {
  const docs = [{ filename: "docs/fork-maintenance.md", status: "modified" }]
  for (const pr of [
    { head: { ref: "fork/sync-upstream-v0.61.0" } },
    { changed_files: 3472 },
    { changed_files: 2 },
  ]) {
    assert.equal(classifyPrReviewPolicy(pr, docs).codexRequired, true)
  }
  assert.equal(
    classifyPrReviewPolicy({ changed_files: 1 }, docs).codexRequired,
    false
  )
})
