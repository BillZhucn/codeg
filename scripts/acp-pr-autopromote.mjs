import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  FORK_BASE_BRANCH,
  FORK_FULL_REPO,
  GITHUB_ACTIONS_BOT_EMAIL_RE,
  NOREPLY_EMAIL_RE,
  ghPaginateArray,
  parsePrNumber,
  pollPrSnapshot,
  runGhCapture,
  runGhJson,
} from "./fork-pr-workflow.mjs"
import { CliError } from "./with-fork-gh.mjs"

export const ACP_BUMP_BRANCH_RE =
  /^fork\/feat-acp-bump-(antigravity|codex|claude)-(\d+)\.(\d+)\.(\d+)$/

export const ALLOWED_PR_AUTHORS = new Set([
  "billzhucn",
  "github-actions[bot]",
  "app/github-actions",
])

const REGISTRY_FILE = "src-tauri/crates/codeg-core/src/acp/registry.rs"

export const AGENT_ALLOWED_FILES = {
  antigravity: [
    REGISTRY_FILE,
    "src-tauri/crates/codeg-acp/src/acp/latest_release.rs",
  ],
  codex: [REGISTRY_FILE, "src-tauri/crates/codeg-acp/src/acp/preflight.rs"],
  claude: [REGISTRY_FILE, "src-tauri/crates/codeg-acp/src/acp/preflight.rs"],
}

function defaultExecCapture(bin, args, opts) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  })
}

export function parseAcpBumpBranch(headRef) {
  if (typeof headRef !== "string") return null
  const match = headRef.match(ACP_BUMP_BRANCH_RE)
  if (!match) return null
  return {
    agent: match[1],
    version: `${match[2]}.${match[3]}.${match[4]}`,
  }
}

export function validateAcpBumpFiles(agent, files) {
  const allowed = AGENT_ALLOWED_FILES[agent]
  if (!allowed) {
    return { ok: false, reason: `Unknown ACP agent '${String(agent)}'.` }
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, reason: "PR has no changed files." }
  }
  if (files.length > allowed.length) {
    return {
      ok: false,
      reason: `PR changes ${files.length} files, exceeding allowlist limit (${allowed.length}) for ${agent}.`,
    }
  }
  const seen = new Set()
  const names = []
  for (const file of files) {
    const filename = typeof file?.filename === "string" ? file.filename : ""
    const status = typeof file?.status === "string" ? file.status : ""
    if (status !== "modified") {
      return {
        ok: false,
        reason: `File '${filename || "unknown"}' has disallowed status '${status || "unknown"}' (only 'modified' allowed).`,
      }
    }
    if (!allowed.includes(filename)) {
      return {
        ok: false,
        reason: `File '${filename}' is not allowed for ${agent} bump PR.`,
      }
    }
    if (seen.has(filename)) {
      return {
        ok: false,
        reason: `Duplicate file entry '${filename}' in PR diff.`,
      }
    }
    seen.add(filename)
    names.push(filename)
  }
  if (!seen.has(REGISTRY_FILE)) {
    return {
      ok: false,
      reason: `PR diff must modify '${REGISTRY_FILE}'.`,
    }
  }
  return { ok: true, files: names }
}

export function validateAcpBumpCommits(commits) {
  if (!Array.isArray(commits) || commits.length === 0) {
    return { ok: false, reason: "PR has no commits." }
  }
  for (const item of commits) {
    const authorEmail = item?.commit?.author?.email ?? ""
    const committerEmail = item?.commit?.committer?.email ?? ""
    const authorOk =
      NOREPLY_EMAIL_RE.test(authorEmail) ||
      GITHUB_ACTIONS_BOT_EMAIL_RE.test(authorEmail)
    const committerOk =
      NOREPLY_EMAIL_RE.test(committerEmail) ||
      GITHUB_ACTIONS_BOT_EMAIL_RE.test(committerEmail)
    if (!authorOk || !committerOk) {
      return {
        ok: false,
        reason: `Commit ${item?.sha ?? "unknown"} has untrusted author/committer email (${authorEmail} / ${committerEmail}).`,
      }
    }
  }
  return { ok: true, count: commits.length }
}

function makeSkip(reason, detail, extra = {}) {
  return {
    eligible: false,
    action: "skip",
    reason,
    detail,
    blockers: extra.blockers ?? [],
    agent: extra.agent ?? null,
    version: extra.version ?? null,
  }
}

export function evaluateAcpAutoPromote({
  pr,
  isDraft,
  gate,
  files,
  commits,
  hasPromoteToken,
}) {
  if (pr?.state !== "open") {
    return makeSkip(
      "pr_not_open",
      `PR state is '${pr?.state ?? "unknown"}', expected 'open'.`
    )
  }
  const baseRef = pr?.base?.ref ?? ""
  const baseRepo = String(pr?.base?.repo?.full_name ?? "").toLowerCase()
  if (
    baseRef !== FORK_BASE_BRANCH ||
    baseRepo !== FORK_FULL_REPO.toLowerCase()
  ) {
    return makeSkip(
      "invalid_base",
      `PR targets '${baseRepo || "unknown"}:${baseRef || "unknown"}', expected '${FORK_FULL_REPO}:${FORK_BASE_BRANCH}'.`
    )
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? "").toLowerCase()
  if (headRepo !== FORK_FULL_REPO.toLowerCase()) {
    return makeSkip(
      "external_fork_head",
      `PR head repo is '${headRepo || "unknown"}', expected same-repo '${FORK_FULL_REPO}'.`
    )
  }
  const parsedBranch = parseAcpBumpBranch(pr?.head?.ref)
  if (!parsedBranch) {
    return makeSkip(
      "not_acp_bump_branch",
      `Branch '${pr?.head?.ref ?? ""}' does not match ACP bump pattern.`
    )
  }
  const draft = Boolean(isDraft ?? pr?.draft)
  if (!draft) {
    return makeSkip("already_ready", "PR is already marked Ready for review.", {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  const authorLogin = String(pr?.user?.login ?? "").toLowerCase()
  if (!ALLOWED_PR_AUTHORS.has(authorLogin)) {
    return makeSkip(
      "untrusted_pr_author",
      `PR author '${pr?.user?.login ?? "unknown"}' is not in allowlist.`,
      { agent: parsedBranch.agent, version: parsedBranch.version }
    )
  }
  const filesCheck = validateAcpBumpFiles(parsedBranch.agent, files)
  if (!filesCheck.ok) {
    return makeSkip("disallowed_files", filesCheck.reason, {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  const commitsCheck = validateAcpBumpCommits(commits)
  if (!commitsCheck.ok) {
    return makeSkip("untrusted_commit_identity", commitsCheck.reason, {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  if (gate?.mergeable === "CONFLICTING" || pr?.mergeable === false) {
    return makeSkip("merge_conflict", "PR has merge conflicts.", {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  if (!gate?.codexClean) {
    return makeSkip(
      "codex_not_clean",
      "Codex review is not completed cleanly on current head commit.",
      {
        agent: parsedBranch.agent,
        version: parsedBranch.version,
        blockers: Array.isArray(gate?.blockers) ? gate.blockers : [],
      }
    )
  }
  if ((gate?.unresolvedThreadCount ?? 0) > 0) {
    return makeSkip(
      "unresolved_threads",
      `${gate.unresolvedThreadCount} unresolved review thread(s) remain.`,
      { agent: parsedBranch.agent, version: parsedBranch.version }
    )
  }
  if ((gate?.failedCheckRuns?.length ?? 0) > 0) {
    const names = gate.failedCheckRuns
      .map((c) => `${c.name}(${c.conclusion})`)
      .join(", ")
    return makeSkip("failed_checks", `Failed check run(s): ${names}.`, {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  if (!hasPromoteToken) {
    return makeSkip(
      "missing_bot_token",
      "FORK_ACP_BOT_TOKEN is not configured; refusing to mark Ready with GITHUB_TOKEN because Fork CI would not trigger.",
      { agent: parsedBranch.agent, version: parsedBranch.version }
    )
  }
  return {
    eligible: true,
    action: "promote",
    reason: "codex_clean_ready_for_ci",
    detail: `Verified ${parsedBranch.agent} ${parsedBranch.version} Draft PR is Codex-clean and ready to trigger Fork CI.`,
    blockers: [],
    agent: parsedBranch.agent,
    version: parsedBranch.version,
  }
}

function fastPrecheckPr(pr) {
  if (pr?.state !== "open") {
    return makeSkip(
      "pr_not_open",
      `PR state is '${pr?.state ?? "unknown"}', expected 'open'.`
    )
  }
  const baseRef = pr?.base?.ref ?? ""
  const baseRepo = String(pr?.base?.repo?.full_name ?? "").toLowerCase()
  if (
    baseRef !== FORK_BASE_BRANCH ||
    baseRepo !== FORK_FULL_REPO.toLowerCase()
  ) {
    return makeSkip(
      "invalid_base",
      `PR targets '${baseRepo || "unknown"}:${baseRef || "unknown"}', expected '${FORK_FULL_REPO}:${FORK_BASE_BRANCH}'.`
    )
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? "").toLowerCase()
  if (headRepo !== FORK_FULL_REPO.toLowerCase()) {
    return makeSkip(
      "external_fork_head",
      `PR head repo is '${headRepo || "unknown"}', expected same-repo '${FORK_FULL_REPO}'.`
    )
  }
  const parsedBranch = parseAcpBumpBranch(pr?.head?.ref)
  if (!parsedBranch) {
    return makeSkip(
      "not_acp_bump_branch",
      `Branch '${pr?.head?.ref ?? ""}' does not match ACP bump pattern.`
    )
  }
  if (!pr?.draft) {
    return makeSkip("already_ready", "PR is already marked Ready for review.", {
      agent: parsedBranch.agent,
      version: parsedBranch.version,
    })
  }
  return null
}

export function renderAutoPromoteSummary(results) {
  const lines = [
    "## ACP 自动转 Ready（半自动方案 B）结果",
    "",
    "| PR | 分支 | 结果 | 说明 |",
    "| --- | --- | --- | --- |",
  ]
  if (!Array.isArray(results) || results.length === 0) {
    lines.push("| - | - | ⏭️ 无目标 PR | 未发现待推进的 Draft ACP 升级 PR |")
    return `${lines.join("\n")}\n`
  }
  let sawMissingToken = false
  for (const item of results) {
    if (item.reason === "missing_bot_token") {
      sawMissingToken = true
    }
    let status
    if (item.promoted) {
      status = "✅ 已自动转为 Ready 并触发 Fork CI"
    } else if (item.action === "promote" && item.dryRun) {
      status = "🧪 Dry-run 满足转 Ready 条件"
    } else {
      status = `⏭️ 跳过 (\`${item.reason}\`)`
    }
    const prLabel = item.pr ? `#${item.pr}` : "-"
    const branchLabel = item.headRef ? `\`${item.headRef}\`` : "-"
    lines.push(`| ${prLabel} | ${branchLabel} | ${status} | ${item.detail} |`)
  }
  if (sawMissingToken) {
    lines.push(
      "",
      "> 提示：仓库尚未配置 `FORK_ACP_BOT_TOKEN`（仅授权 `BillZhucn/codeg` 单仓的 Fine-grained PAT，需要 `Contents: Read and write`、`Pull requests: Read and write`、`Issues: Read and write`，**无需** `Workflows` 权限）。未配置前不会用默认 `GITHUB_TOKEN` 转 Ready，因为那不会触发 `Fork CI`。"
    )
  }
  return `${lines.join("\n")}\n`
}

function parseCliArgs(argv) {
  let prArg = null
  let scan = false
  let dryRun = false
  let summaryOut = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--pr") {
      if (i + 1 >= argv.length) {
        throw new CliError("Missing value after --pr.")
      }
      prArg = argv[i + 1]
      i += 1
    } else if (arg === "--scan") {
      scan = true
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--summary-out") {
      if (i + 1 >= argv.length) {
        throw new CliError("Missing value after --summary-out.")
      }
      summaryOut = argv[i + 1]
      i += 1
    } else {
      throw new CliError(`Unknown option: ${arg}`)
    }
  }
  if (prArg !== null && scan) {
    throw new CliError("Specify either --pr <number> or --scan, not both.")
  }
  return {
    prNumber: prArg !== null ? parsePrNumber(prArg) : null,
    scan: scan || prArg === null,
    dryRun,
    summaryOut,
  }
}

export function formatUsage() {
  return [
    "Usage: node scripts/acp-pr-autopromote.mjs [--pr <number> | --scan] [--dry-run] [--summary-out <path>]",
    "",
    "Promote Codex-clean Draft ACP bump PRs to Ready (triggers Fork CI; never auto-merges).",
  ].join("\n")
}

function inspectSinglePr(
  prNumber,
  { readCtx, promoteCtx, hasPromoteToken, dryRun }
) {
  const initialPr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    readCtx
  )
  const fastSkip = fastPrecheckPr(initialPr)
  if (fastSkip) {
    return {
      pr: initialPr?.number ?? prNumber,
      headRef: initialPr?.head?.ref ?? null,
      headSha: initialPr?.head?.sha ?? null,
      promoted: false,
      dryRun,
      ...fastSkip,
    }
  }

  const { snapshot, report } = pollPrSnapshot(prNumber, readCtx)
  const files = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/files`,
    readCtx
  )
  const commits = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/commits`,
    readCtx
  )
  const evaluation = evaluateAcpAutoPromote({
    pr: snapshot.pr,
    isDraft: snapshot.isDraft,
    gate: report.gate,
    files,
    commits,
    hasPromoteToken,
  })

  let promoted = false
  if (evaluation.action === "promote" && !dryRun) {
    runGhCapture(
      ["pr", "ready", String(prNumber), "--repo", FORK_FULL_REPO],
      promoteCtx
    )
    promoted = true
  }

  return {
    pr: snapshot.pr?.number ?? prNumber,
    headRef: snapshot.pr?.head?.ref ?? null,
    headSha: snapshot.headSha ?? null,
    promoted,
    dryRun,
    ...evaluation,
  }
}

export function runAutoPromote(argv, injected = {}) {
  if (argv.includes("-h") || argv.includes("--help")) {
    const stdout = injected.stdout ?? process.stdout
    stdout.write(`${formatUsage()}\n`)
    return 0
  }

  const options = parseCliArgs(argv)
  const env = injected.env ?? process.env
  const repoRoot = injected.repoRoot ?? process.cwd()
  const execFile = injected.execFile ?? defaultExecCapture
  const fsImpl = injected.fs ?? fs
  const stdout = injected.stdout ?? process.stdout

  const readToken = String(
    env.READ_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || ""
  ).trim()
  if (!readToken) {
    throw new CliError(
      "Missing READ_TOKEN, GITHUB_TOKEN, or GH_TOKEN for reading PR state."
    )
  }
  const promoteToken =
    typeof env.PROMOTE_TOKEN === "string" ? env.PROMOTE_TOKEN.trim() : ""
  const hasPromoteToken = promoteToken.length > 0

  const readCtx = { repoRoot, env, execFile, token: readToken }
  const promoteCtx = { repoRoot, env, execFile, token: promoteToken }

  let targetNumbers = []
  if (options.prNumber !== null) {
    targetNumbers = [options.prNumber]
  } else {
    const openPrs = ghPaginateArray(
      `repos/${FORK_FULL_REPO}/pulls?state=open&base=${FORK_BASE_BRANCH}`,
      readCtx
    )
    targetNumbers = openPrs
      .filter(
        (pr) => pr?.draft === true && Boolean(parseAcpBumpBranch(pr?.head?.ref))
      )
      .map((pr) => pr.number)
      .filter((num) => Number.isSafeInteger(num) && num > 0)
  }

  const results = targetNumbers.map((prNumber) =>
    inspectSinglePr(prNumber, {
      readCtx,
      promoteCtx,
      hasPromoteToken,
      dryRun: options.dryRun,
    })
  )

  const summaryMd = renderAutoPromoteSummary(results)
  if (options.summaryOut) {
    const absPath = path.resolve(repoRoot, options.summaryOut)
    fsImpl.mkdirSync(path.dirname(absPath), { recursive: true })
    fsImpl.writeFileSync(absPath, summaryMd, "utf8")
  }

  stdout.write(
    `${JSON.stringify(
      {
        mode: options.prNumber !== null ? "single" : "scan",
        dryRun: options.dryRun,
        hasPromoteToken,
        results,
      },
      null,
      2
    )}\n`
  )
  return 0
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    )
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  }
}

if (isMainModule()) {
  try {
    process.exitCode = runAutoPromote(process.argv.slice(2))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`${msg}\n`)
    process.exitCode = err instanceof CliError ? 2 : 1
  }
}
