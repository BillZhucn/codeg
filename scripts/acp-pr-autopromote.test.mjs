import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  evaluateAcpAutoPromote,
  parseAcpBumpBranch,
  renderAutoPromoteSummary,
  runAutoPromote,
  validateAcpBumpCommits,
  validateAcpBumpFiles,
} from "./acp-pr-autopromote.mjs"
import {
  CODEX_BOT_LOGIN,
  FORK_BASE_BRANCH,
  FORK_FULL_REPO,
} from "./fork-pr-workflow.mjs"

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const REGISTRY_FILE = "src-tauri/crates/codeg-core/src/acp/registry.rs"
const LATEST_RELEASE_FILE =
  "src-tauri/crates/codeg-acp/src/acp/latest_release.rs"
const PREFLIGHT_FILE = "src-tauri/crates/codeg-acp/src/acp/preflight.rs"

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

function makePr(overrides = {}) {
  return {
    number: 70,
    state: "open",
    draft: true,
    mergeable: true,
    user: { login: "github-actions[bot]" },
    base: {
      ref: FORK_BASE_BRANCH,
      repo: { full_name: FORK_FULL_REPO },
    },
    head: {
      ref: "fork/feat-acp-bump-antigravity-1.6.3",
      sha: HEAD_SHA,
      repo: { full_name: FORK_FULL_REPO },
    },
    ...overrides,
  }
}

function makeGate(overrides = {}) {
  return {
    isOpen: true,
    isDraft: true,
    baseOk: true,
    codexClean: true,
    unresolvedThreadCount: 0,
    failedCheckRuns: [],
    mergeable: "MERGEABLE",
    blockers: [],
    ...overrides,
  }
}

function makeCleanComments(headSha = HEAD_SHA) {
  return [
    {
      id: 100,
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
  ]
}

function makeFiles(agent = "antigravity") {
  return agent === "antigravity"
    ? [
        { filename: REGISTRY_FILE, status: "modified" },
        { filename: LATEST_RELEASE_FILE, status: "modified" },
      ]
    : [
        { filename: REGISTRY_FILE, status: "modified" },
        { filename: PREFLIGHT_FILE, status: "modified" },
      ]
}

function makeCommits(
  email = "41898282+github-actions[bot]@users.noreply.github.com"
) {
  return [
    {
      sha: HEAD_SHA,
      commit: {
        author: { email },
        committer: { email },
      },
    },
  ]
}

test("parseAcpBumpBranch parses valid bump branches and rejects others", () => {
  assert.deepEqual(parseAcpBumpBranch("fork/feat-acp-bump-antigravity-1.6.3"), {
    agent: "antigravity",
    version: "1.6.3",
  })
  assert.deepEqual(parseAcpBumpBranch("fork/feat-acp-bump-codex-2.17.0"), {
    agent: "codex",
    version: "2.17.0",
  })
  assert.deepEqual(parseAcpBumpBranch("fork/feat-acp-bump-claude-0.119.2"), {
    agent: "claude",
    version: "0.119.2",
  })

  for (const bad of [
    "",
    null,
    "fork/feat-acp-bump-gemini-1.0.0",
    "fork/feat-acp-bump-codex-2.17.0-rc.1",
    "fork/feat-acp-bump-Codex-2.17.0",
    "fork/feat-other-change",
    "main",
  ]) {
    assert.equal(parseAcpBumpBranch(bad), null, `expected null for ${bad}`)
  }
})

test("validateAcpBumpFiles enforces strict per-agent modified-only allowlist", () => {
  assert.equal(
    validateAcpBumpFiles("antigravity", makeFiles("antigravity")).ok,
    true
  )
  assert.equal(validateAcpBumpFiles("codex", makeFiles("codex")).ok, true)
  assert.equal(validateAcpBumpFiles("claude", makeFiles("claude")).ok, true)
  assert.equal(
    validateAcpBumpFiles("codex", [
      { filename: REGISTRY_FILE, status: "modified" },
    ]).ok,
    true
  )

  assert.equal(validateAcpBumpFiles("antigravity", []).ok, false)
  assert.equal(validateAcpBumpFiles("unknown", makeFiles("codex")).ok, false)
  assert.equal(
    validateAcpBumpFiles("codex", [
      { filename: PREFLIGHT_FILE, status: "modified" },
    ]).ok,
    false
  )
  assert.equal(
    validateAcpBumpFiles("codex", [
      { filename: REGISTRY_FILE, status: "modified" },
      { filename: LATEST_RELEASE_FILE, status: "modified" },
    ]).ok,
    false
  )
  assert.equal(
    validateAcpBumpFiles("antigravity", [
      { filename: REGISTRY_FILE, status: "modified" },
      { filename: PREFLIGHT_FILE, status: "modified" },
    ]).ok,
    false
  )
  assert.equal(
    validateAcpBumpFiles("codex", [
      { filename: REGISTRY_FILE, status: "modified" },
      { filename: PREFLIGHT_FILE, status: "modified" },
      { filename: ".github/workflows/fork-test.yml", status: "modified" },
    ]).ok,
    false
  )
  assert.equal(
    validateAcpBumpFiles("claude", [
      { filename: REGISTRY_FILE, status: "modified" },
      { filename: "package.json", status: "modified" },
    ]).ok,
    false
  )
  for (const status of ["added", "removed", "renamed"]) {
    assert.equal(
      validateAcpBumpFiles("claude", [
        { filename: REGISTRY_FILE, status },
        { filename: PREFLIGHT_FILE, status: "modified" },
      ]).ok,
      false
    )
  }
})

test("validateAcpBumpCommits accepts noreply and bot emails and rejects others", () => {
  assert.equal(
    validateAcpBumpCommits(
      makeCommits("53694134+BillZhucn@users.noreply.github.com")
    ).ok,
    true
  )
  assert.equal(validateAcpBumpCommits(makeCommits()).ok, true)
  assert.equal(validateAcpBumpCommits([]).ok, false)
  assert.equal(
    validateAcpBumpCommits(makeCommits("someone@example.com")).ok,
    false
  )
  assert.equal(
    validateAcpBumpCommits([
      {
        sha: HEAD_SHA,
        commit: {
          author: { email: "53694134+BillZhucn@users.noreply.github.com" },
          committer: { email: "attacker@example.com" },
        },
      },
    ]).ok,
    false
  )
})

test("evaluateAcpAutoPromote enforces every Plan B safety gate", () => {
  const baseArgs = {
    pr: makePr(),
    isDraft: true,
    gate: makeGate(),
    files: makeFiles("antigravity"),
    commits: makeCommits(),
    hasPromoteToken: true,
  }

  const ok = evaluateAcpAutoPromote(baseArgs)
  assert.equal(ok.eligible, true)
  assert.equal(ok.action, "promote")
  assert.equal(ok.agent, "antigravity")
  assert.equal(ok.version, "1.6.3")

  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      pr: makePr({ state: "closed" }),
    }).reason,
    "pr_not_open"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      pr: makePr({
        base: { ref: "main", repo: { full_name: FORK_FULL_REPO } },
      }),
    }).reason,
    "invalid_base"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      pr: makePr({
        head: {
          ref: "fork/feat-acp-bump-antigravity-1.6.3",
          sha: HEAD_SHA,
          repo: { full_name: "attacker/codeg" },
        },
      }),
    }).reason,
    "external_fork_head"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      pr: makePr({
        head: {
          ref: "fork/feat-something-else",
          sha: HEAD_SHA,
          repo: { full_name: FORK_FULL_REPO },
        },
      }),
    }).reason,
    "not_acp_bump_branch"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      isDraft: false,
      pr: makePr({ draft: false }),
    }).reason,
    "already_ready"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      pr: makePr({ user: { login: "random-user" } }),
    }).reason,
    "untrusted_pr_author"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      files: [{ filename: "package.json", status: "modified" }],
    }).reason,
    "disallowed_files"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      commits: makeCommits("bad@example.com"),
    }).reason,
    "untrusted_commit_identity"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      gate: makeGate({ mergeable: "CONFLICTING" }),
    }).reason,
    "merge_conflict"
  )
  const notClean = evaluateAcpAutoPromote({
    ...baseArgs,
    gate: makeGate({
      codexClean: false,
      blockers: ["Codex code review status is 'running'."],
    }),
  })
  assert.equal(notClean.reason, "codex_not_clean")
  assert.deepEqual(notClean.blockers, [
    "Codex code review status is 'running'.",
  ])
  const exemptOk = evaluateAcpAutoPromote({
    ...baseArgs,
    gate: makeGate({
      codexClean: false,
      codexSatisfied: true,
      codexSatisfactionReason: "exempt",
    }),
  })
  assert.equal(exemptOk.eligible, true)
  assert.equal(exemptOk.action, "promote")
  assert.equal(exemptOk.reason, "acp_exempt_ready_for_ci")
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      gate: makeGate({ unresolvedThreadCount: 2 }),
    }).reason,
    "unresolved_threads"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      gate: makeGate({
        failedCheckRuns: [{ name: "Guardrails", conclusion: "failure" }],
      }),
    }).reason,
    "failed_checks"
  )
  assert.equal(
    evaluateAcpAutoPromote({
      ...baseArgs,
      hasPromoteToken: false,
    }).reason,
    "missing_bot_token"
  )
})

function makeMockExec({ pr, files, commits, comments, openPrs = [] }) {
  const calls = []
  const execFile = (bin, args, opts) => {
    calls.push({ bin, args, token: opts?.env?.GH_TOKEN ?? null })
    if (args[0] === "pr" && args[1] === "ready") {
      return ""
    }
    if (args[0] === "pr" && args[1] === "merge") {
      throw new Error("merge must never be invoked")
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              isDraft: pr.draft,
              mergeable: "MERGEABLE",
              mergeStateStatus: "BLOCKED",
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      })
    }
    const endpoint = args[1] ?? ""
    if (endpoint.includes("/pulls?state=open")) {
      return JSON.stringify(openPrs)
    }
    if (endpoint.endsWith(`/pulls/${pr.number}/files?per_page=100&page=1`)) {
      return JSON.stringify(files)
    }
    if (endpoint.endsWith(`/pulls/${pr.number}/commits?per_page=100&page=1`)) {
      return JSON.stringify(commits)
    }
    if (endpoint.endsWith(`/pulls/${pr.number}/reviews?per_page=100&page=1`)) {
      return JSON.stringify([])
    }
    if (endpoint.endsWith(`/pulls/${pr.number}/comments?per_page=100&page=1`)) {
      return JSON.stringify([])
    }
    if (
      endpoint.endsWith(`/issues/${pr.number}/comments?per_page=100&page=1`)
    ) {
      return JSON.stringify(comments)
    }
    if (endpoint.includes(`/commits/${HEAD_SHA}/check-runs`)) {
      return JSON.stringify({ total_count: 0, check_runs: [] })
    }
    if (endpoint.includes(`/actions/runs?head_sha=${HEAD_SHA}`)) {
      return JSON.stringify({ total_count: 0, workflow_runs: [] })
    }
    if (endpoint === `repos/${FORK_FULL_REPO}/pulls/${pr.number}`) {
      return JSON.stringify(pr)
    }
    throw new Error(`Unexpected gh call: ${bin} ${args.join(" ")}`)
  }
  return { calls, execFile }
}

test("runAutoPromote fast-skips non-ACP PRs with a single read call", () => {
  const pr = makePr({
    number: 99,
    head: {
      ref: "fork/fix-regular-bug",
      sha: HEAD_SHA,
      repo: { full_name: FORK_FULL_REPO },
    },
  })
  const { calls, execFile } = makeMockExec({
    pr,
    files: [],
    commits: [],
    comments: [],
  })
  const stdout = makeCaptureStream()
  const code = runAutoPromote(["--pr", "99"], {
    env: { READ_TOKEN: "read-tok", PROMOTE_TOKEN: "pat-tok" },
    execFile,
    stdout: stdout.stream,
  })
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].token, "read-tok")
  const parsed = JSON.parse(stdout.read())
  assert.equal(parsed.results[0].reason, "not_acp_bump_branch")
})

test("runAutoPromote promotes eligible Draft PR using PROMOTE_TOKEN only and never merges", () => {
  const pr = makePr()
  const { calls, execFile } = makeMockExec({
    pr,
    files: makeFiles("antigravity"),
    commits: makeCommits(),
    comments: makeCleanComments(),
  })
  const stdout = makeCaptureStream()
  const writes = new Map()
  const fakeFs = {
    mkdirSync: () => {},
    writeFileSync: (p, data) => writes.set(p, data),
  }

  const code = runAutoPromote(["--pr", "70", "--summary-out", "summary.md"], {
    repoRoot: "/tmp/fake-repo",
    env: { READ_TOKEN: "read-tok", PROMOTE_TOKEN: "pat-tok" },
    execFile,
    fs: fakeFs,
    stdout: stdout.stream,
  })
  assert.equal(code, 0)
  const parsed = JSON.parse(stdout.read())
  assert.equal(parsed.results[0].promoted, true)
  const readyCalls = calls.filter(
    (c) => c.args[0] === "pr" && c.args[1] === "ready"
  )
  assert.equal(readyCalls.length, 1)
  assert.deepEqual(readyCalls[0].args, [
    "pr",
    "ready",
    "70",
    "--repo",
    FORK_FULL_REPO,
  ])
  assert.equal(readyCalls[0].token, "pat-tok")
  assert.ok(
    calls
      .filter((c) => c.args[0] === "api")
      .every((c) => c.token === "read-tok")
  )
  assert.ok(calls.every((c) => c.args[1] !== "merge"))
  const writtenSummary = Array.from(writes.values())[0] ?? ""
  assert.match(writtenSummary, /已自动转为 Ready 并触发 Fork CI/)
})

test("runAutoPromote skips mutation in dry-run or when PROMOTE_TOKEN is absent", () => {
  const pr = makePr()
  const mock1 = makeMockExec({
    pr,
    files: makeFiles("antigravity"),
    commits: makeCommits(),
    comments: makeCleanComments(),
  })
  const out1 = makeCaptureStream()
  assert.equal(
    runAutoPromote(["--pr", "70", "--dry-run"], {
      env: { READ_TOKEN: "read-tok", PROMOTE_TOKEN: "pat-tok" },
      execFile: mock1.execFile,
      stdout: out1.stream,
    }),
    0
  )
  assert.equal(JSON.parse(out1.read()).results[0].promoted, false)
  assert.equal(JSON.parse(out1.read()).results[0].action, "promote")
  assert.equal(
    mock1.calls.filter((c) => c.args[0] === "pr" && c.args[1] === "ready")
      .length,
    0
  )

  const mock2 = makeMockExec({
    pr,
    files: makeFiles("antigravity"),
    commits: makeCommits(),
    comments: makeCleanComments(),
  })
  const out2 = makeCaptureStream()
  assert.equal(
    runAutoPromote(["--pr", "70"], {
      env: { READ_TOKEN: "read-tok" },
      execFile: mock2.execFile,
      stdout: out2.stream,
    }),
    0
  )
  const parsed2 = JSON.parse(out2.read())
  assert.equal(parsed2.results[0].promoted, false)
  assert.equal(parsed2.results[0].reason, "missing_bot_token")
  assert.equal(
    mock2.calls.filter((c) => c.args[0] === "pr" && c.args[1] === "ready")
      .length,
    0
  )
  assert.match(renderAutoPromoteSummary(parsed2.results), /FORK_ACP_BOT_TOKEN/)
})

test("runAutoPromote --scan inspects only Draft ACP bump PRs", () => {
  const acpDraft = makePr({ number: 70 })
  const acpReady = makePr({ number: 71, draft: false })
  const regularDraft = makePr({
    number: 72,
    head: {
      ref: "fork/feat-other",
      sha: HEAD_SHA,
      repo: { full_name: FORK_FULL_REPO },
    },
  })
  const { calls, execFile } = makeMockExec({
    pr: acpDraft,
    files: makeFiles("antigravity"),
    commits: makeCommits(),
    comments: makeCleanComments(),
    openPrs: [acpDraft, acpReady, regularDraft],
  })
  const stdout = makeCaptureStream()
  const code = runAutoPromote(["--scan", "--dry-run"], {
    env: { READ_TOKEN: "read-tok", PROMOTE_TOKEN: "pat-tok" },
    execFile,
    stdout: stdout.stream,
  })
  assert.equal(code, 0)
  const parsed = JSON.parse(stdout.read())
  assert.equal(parsed.mode, "scan")
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].pr, 70)
  assert.equal(parsed.results[0].action, "promote")
  assert.equal(
    calls.filter((c) => c.args[0] === "pr" && c.args[1] === "ready").length,
    0
  )
})

test("CLI --help executes isMainModule cleanly", () => {
  const scriptPath = fileURLToPath(
    new URL("./acp-pr-autopromote.mjs", import.meta.url)
  )
  const output = execFileSync(process.execPath, [scriptPath, "--help"], {
    encoding: "utf8",
  })
  assert.match(output, /Usage: node scripts\/acp-pr-autopromote\.mjs/)
})
