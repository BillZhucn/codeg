import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CliError,
  DEFAULT_FORK_GH_USER,
  GIT_CREDENTIAL_HELPER_ARGS,
  buildChildEnv,
  resolveToken,
} from "./with-fork-gh.mjs"

export const FORK_OWNER = "BillZhucn"
export const FORK_REPO = "codeg"
export const FORK_FULL_REPO = `${FORK_OWNER}/${FORK_REPO}`
export const FORK_BASE_BRANCH = "fork/personal"
export const FORK_GH_USER = DEFAULT_FORK_GH_USER
export const REQUIRED_CHECKS = [
  "Frontend checks (Linux)",
  "Rust checks (Linux)",
]
export const CODEX_BOT_LOGIN = "chatgpt-codex-connector[bot]"
export const CODEX_BOT_GRAPHQL_LOGIN = "chatgpt-codex-connector"
export const DEFAULT_MAX_CODEX_ROUNDS = 2
export const SMALL_UI_MAX_PROD_FILES = 2
export const SMALL_UI_MAX_PROD_LINES = 100
export const ACP_BUMP_BRANCH_RE =
  /^fork\/feat-acp-bump-(antigravity|codex|claude)-(\d+)\.(\d+)\.(\d+)$/
export const UPSTREAM_SYNC_BRANCH_RE = /^fork\/sync-upstream-/
const UPSTREAM_CROSS_REF_PATTERNS = [
  /https?:\/\/github\.com\/spacering-net\/codeg\/(?:issues|pull)\/\d+/gi,
  /\bspacering-net\/codeg#\d+\b/gi,
  /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)(?:\s*:\s*|\s+)#\d+\b/gi,
]

export function findUpstreamCrossRefViolations(text) {
  if (typeof text !== "string" || text.length === 0) return []
  const matches = new Set()
  for (const pattern of UPSTREAM_CROSS_REF_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      matches.add(match[0])
    }
  }
  return Array.from(matches)
}

export function extractCleanPrDescription(rawBody) {
  if (typeof rawBody !== "string" || !rawBody.trim()) return ""
  const withoutComments = rawBody
    .replace(/\r\n/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
  const lines = withoutComments.split("\n")
  const kept = []
  let skipSection = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/)
    if (headingMatch) {
      const heading = headingMatch[1].trim()
      skipSection =
        /^(?:AI\s*协作|验证|测试|影响范围与兼容性|Test\s*Plan|Verification|Checklist)/i.test(
          heading
        )
      continue
    }
    if (skipSection) continue
    if (/^-\s*\[[ xX]\]\s+/.test(trimmed)) continue
    if (/^-\s*(?:无|None|N\/A)\s*$/i.test(trimmed)) continue
    if (trimmed === "-") continue
    kept.push(rawLine.replace(/\s+$/, ""))
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function buildSquashCommitMessage(pr) {
  const headRef = pr?.head?.ref ?? pr?.headRef ?? ""
  const rawTitle =
    typeof pr?.title === "string"
      ? pr.title
          .trim()
          .replace(/[\r\n]+/g, " ")
          .replace(/\s+/g, " ")
          .replace(/(?:\s*\((?:#|PR\s*)\d+\))+$/gi, "")
          .trim()
      : ""
  const subject =
    rawTitle || (headRef ? `chore: merge ${headRef}` : "chore: merge changes")
  const body = extractCleanPrDescription(pr?.body)
  return { subject, body }
}
export const ACP_BUMP_REGISTRY_FILE =
  "src-tauri/crates/codeg-core/src/acp/registry.rs"
export const ACP_BUMP_AGENT_ALLOWED_FILES = {
  antigravity: [
    ACP_BUMP_REGISTRY_FILE,
    "src-tauri/crates/codeg-acp/src/acp/latest_release.rs",
    "src-tauri/crates/codeg-core/src/agents/catalog/data/antigravity.json",
  ],
  codex: [
    ACP_BUMP_REGISTRY_FILE,
    "src-tauri/crates/codeg-acp/src/acp/preflight.rs",
  ],
  claude: [
    ACP_BUMP_REGISTRY_FILE,
    "src-tauri/crates/codeg-acp/src/acp/preflight.rs",
  ],
}
const RELEASE_ALLOWED_FILES = new Set([
  "package.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "FORK_CHANGELOG.md",
])
const HIGH_RISK_FRONTEND_PREFIXES = [
  "src/stores/",
  "src/contexts/",
  "src/lib/transport/",
  "src/lib/api.ts",
  "src/lib/browser/",
  "src/lib/delegation-card.ts",
  "src/lib/conversation-unchecked-attendance.ts",
  "src/components/conversations/conversation-detail-panel.tsx",
  "src/components/files/doc-guest",
  "src/hooks/use-message-queue.ts",
  "src/hooks/use-connection",
]
export const NOREPLY_EMAIL_RE =
  /^(?:\d+\+)?billzhucn@users\.noreply\.github\.com$/i
export const GITHUB_ACTIONS_BOT_EMAIL_RE =
  /^41898282\+github-actions\[bot\]@users\.noreply\.github\.com$/i

export function isCodexBotLogin(login) {
  return login === CODEX_BOT_LOGIN || login === CODEX_BOT_GRAPHQL_LOGIN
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
  const allowed = ACP_BUMP_AGENT_ALLOWED_FILES[agent]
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
  if (!seen.has(ACP_BUMP_REGISTRY_FILE)) {
    return {
      ok: false,
      reason: `PR diff must modify '${ACP_BUMP_REGISTRY_FILE}'.`,
    }
  }
  return { ok: true, files: names }
}

function isPureDocFile(p) {
  return (
    !p.startsWith("src-tauri/genui/") &&
    (p.startsWith("docs/") ||
      p.startsWith(".docs/") ||
      p === ".github/pull_request_template.md" ||
      p.endsWith(".md"))
  )
}

function isLowRiskSupportFile(p) {
  return (
    isPureDocFile(p) ||
    /^src\/.*\.(?:test|spec)\.[jt]sx?$/i.test(p) ||
    /^src\/.*\/__tests__\//.test(p) ||
    /^src\/i18n\/messages\/[^/]+\.json$/.test(p) ||
    /^src\/.*\.css$/i.test(p)
  )
}

function isHighRiskFrontendPath(p) {
  return HIGH_RISK_FRONTEND_PREFIXES.some((prefix) => p.startsWith(prefix))
}

function checkFilePaths(file, pred) {
  const filename =
    typeof file?.filename === "string" ? file.filename.replace(/\\/g, "/") : ""
  if (!filename) return false
  const prev =
    typeof file?.previous_filename === "string"
      ? file.previous_filename.replace(/\\/g, "/")
      : ""
  return pred(filename) && (!prev || pred(prev))
}

// A sync always needs review. A partial file list can never establish an
// exemption. Avoid downloading patches for thousands of files on every poll.
function needsFullReview(pr) {
  return (
    UPSTREAM_SYNC_BRANCH_RE.test(pr?.head?.ref ?? "") ||
    pr?.changed_files > 3000
  )
}

function reviewPolicyFiles(pr, prNumber, ctx) {
  if (needsFullReview(pr)) return null
  const files = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/files`,
    ctx
  )
  return files
}

export function classifyPrReviewPolicy(pr, files) {
  const standard = {
    tier: "standard",
    codexRequired: true,
    maxCodexRounds: DEFAULT_MAX_CODEX_ROUNDS,
    reason: "default_standard",
  }
  if (
    needsFullReview(pr) ||
    !Array.isArray(files) ||
    files.length === 0 ||
    (Number.isInteger(pr?.changed_files) && pr.changed_files !== files.length)
  ) {
    return standard
  }
  for (const file of files) {
    const filename =
      typeof file?.filename === "string"
        ? file.filename.replace(/\\/g, "/")
        : ""
    if (!filename) {
      return standard
    }
  }

  const headRef = typeof pr?.head?.ref === "string" ? pr.head.ref : ""
  const title = typeof pr?.title === "string" ? pr.title : ""

  const parsedAcp = parseAcpBumpBranch(headRef)
  if (parsedAcp && validateAcpBumpFiles(parsedAcp.agent, files).ok) {
    return {
      tier: "exempt",
      codexRequired: false,
      maxCodexRounds: 0,
      reason: "acp_bump",
    }
  }

  const isReleasePr =
    /^fork\/(?:feat-)?release-/.test(headRef) ||
    /^chore\(release\):/i.test(title)
  if (
    isReleasePr &&
    files.every((f) =>
      checkFilePaths(f, (p) => RELEASE_ALLOWED_FILES.has(p) || isPureDocFile(p))
    )
  ) {
    return {
      tier: "exempt",
      codexRequired: false,
      maxCodexRounds: 0,
      reason: "release_prep",
    }
  }

  if (files.every((f) => checkFilePaths(f, isPureDocFile))) {
    return {
      tier: "exempt",
      codexRequired: false,
      maxCodexRounds: 0,
      reason: "docs_only",
    }
  }

  if (files.every((f) => checkFilePaths(f, isLowRiskSupportFile))) {
    return {
      tier: "exempt",
      codexRequired: false,
      maxCodexRounds: 0,
      reason: "tests_or_i18n_only",
    }
  }

  const prodFiles = files.filter(
    (f) => !checkFilePaths(f, isLowRiskSupportFile)
  )
  const prodEligible = prodFiles.every(
    (f) =>
      checkFilePaths(
        f,
        (p) => p.startsWith("src/") && !isHighRiskFrontendPath(p)
      ) &&
      typeof f?.additions === "number" &&
      typeof f?.deletions === "number"
  )
  if (prodEligible && prodFiles.length >= 1) {
    const prodChangedLines = prodFiles.reduce(
      (sum, f) => sum + f.additions + f.deletions,
      0
    )
    if (
      prodFiles.length <= SMALL_UI_MAX_PROD_FILES &&
      prodChangedLines <= SMALL_UI_MAX_PROD_LINES
    ) {
      return {
        tier: "exempt",
        codexRequired: false,
        maxCodexRounds: 0,
        reason: "small_ui_only",
        prodFileCount: prodFiles.length,
        prodChangedLines,
      }
    }
  }

  return standard
}

export function resolveWorkflowToken(user, opts = {}) {
  const env = opts.env ?? process.env
  const isForkCi =
    env?.GITHUB_ACTIONS === "true" &&
    String(env?.GITHUB_REPOSITORY ?? "").toLowerCase() ===
      FORK_FULL_REPO.toLowerCase()
  const envToken = typeof env?.GH_TOKEN === "string" ? env.GH_TOKEN.trim() : ""
  if (isForkCi && envToken.length > 0) {
    return envToken
  }
  return resolveToken(user, opts)
}

export const FORK_ORIGIN_URL_RE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)BillZhucn\/codeg(?:\.git)?\/?$/i
export const UPSTREAM_ORIGIN_URL_RE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)spacering-net\/codeg(?:\.git)?\/?$/i
export const GIT_SAFE_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
]

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

export function resolveDefaultRepoRoot({
  scriptDir = SCRIPT_DIR,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  const parentDir = path.resolve(scriptDir, "..")
  if (existsSync(path.join(parentDir, ".git"))) {
    return parentDir
  }
  return path.resolve(cwd)
}

const GRAPHQL_PR_THREADS_QUERY = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      isDraft
      mergeable
      mergeStateStatus
      reviewThreads(first:50, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          comments(first:10) {
            nodes {
              databaseId
              author { login }
              body
              path
              line
            }
          }
        }
      }
    }
  }
}`

const GRAPHQL_RESOLVE_THREAD_MUTATION = `mutation ResolveThread($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) {
    thread { id isResolved }
  }
}`

export function formatUsage() {
  return [
    "Usage: node scripts/fork-pr-workflow.mjs <subcommand> [options]",
    "",
    "Hard-scoped PR CI-first tiered review workflow helper for BillZhucn/codeg.",
    "",
    "Subcommands:",
    "  status [--dir <dir>]                                   Inspect repo/worktree & identity",
    "  branch <branch>                                        Create fork/* branch from origin/fork/personal",
    "  worktree-add <topic> <branch>                          Create sibling ../codeg-wt/<topic> worktree",
    "  commit (--message <msg> | --message-file <path>)",
    "         (--all-modified | --files <path...>) [--dir <dir>]",
    "  push [--dir <dir>] [--allow-upstream-history] [branch] Non-force push topic branch with noreply & upstream-ref checks",
    "  create --title <title> --body-file <path> [--head <branch>] [--dir <dir>] [--draft]",
    "  poll <pr>                                              Fetch CI, Codex state & review threads",
    "  review <pr> [--force]                                  Comment @codex review after CI passes (exempt skipped; 2-round cap; retry-after-failed)",
    "  resolve <pr> (--all | <threadId...>)                   Resolve PR review threads via GraphQL",
    "  ready <pr>                                             Mark Draft PR ready to start Fork CI",
    "  draft <pr>                                             Convert PR back to Draft before fixing",
    "  rerun-failed <pr>                                      Rerun failed Fork CI jobs on head commit",
    "  merge <pr> [--skip-review-check]                       Squash-merge with clean --subject/--body after gates pass",
    "  sync [--remove-worktree <topic>] [--delete-branch <branch>] [--pr <pr>]",
  ].join("\n")
}

export function parsePrNumber(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new CliError(`Invalid PR number: ${JSON.stringify(raw)}`)
  }
  const str = String(raw)
  if (!/^[1-9]\d*$/.test(str)) {
    throw new CliError(
      `Invalid PR number ${JSON.stringify(raw)}; expected a positive integer.`
    )
  }
  const value = Number(str)
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`PR number out of safe integer range: ${str}`)
  }
  return value
}

export function validateTopicBranch(branch) {
  if (typeof branch !== "string" || branch.length === 0) {
    throw new CliError("Topic branch name is required.")
  }
  if (branch === FORK_BASE_BRANCH) {
    throw new CliError(
      `Refusing to use protected base branch '${FORK_BASE_BRANCH}' as a topic branch.`
    )
  }
  if (
    !/^fork\/[a-z0-9][a-z0-9._/-]*$/.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("/.") ||
    branch.includes("@{") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new CliError(
      `Invalid topic branch '${branch}'. Must be lowercase 'fork/<topic>' without '..', '//', trailing '.', '/', or '.lock'.`
    )
  }
  const segments = branch.split("/")
  if (
    segments.some(
      (seg) =>
        !seg ||
        seg === "." ||
        seg === ".." ||
        seg.startsWith(".") ||
        seg.endsWith(".lock")
    )
  ) {
    throw new CliError(`Invalid branch path segment in '${branch}'.`)
  }
  return branch
}

export function validateWorktreeTopic(topic) {
  if (
    typeof topic !== "string" ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(topic) ||
    topic === "." ||
    topic === ".." ||
    topic.endsWith(".") ||
    topic.endsWith(".lock")
  ) {
    throw new CliError(
      `Invalid worktree topic '${String(topic)}'. Expected a single lowercase slug like 'feat-foo'.`
    )
  }
  return topic
}

export function validateThreadId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) {
    throw new CliError(`Invalid GitHub review thread ID: ${JSON.stringify(id)}`)
  }
  return id
}

function normalizeForCompare(targetPath, caseInsensitive) {
  const norm = path.normalize(targetPath).replace(/[\\/]+$/, "")
  return caseInsensitive ? norm.toLowerCase() : norm
}

export function resolveAllowedRepoDir(
  dirArg,
  repoRoot = resolveDefaultRepoRoot(),
  options = {}
) {
  const {
    existsSync = fs.existsSync,
    realpathSync = fs.realpathSync,
    statSync = fs.statSync,
    requireExists = false,
    caseInsensitive = process.platform === "win32",
  } = options

  const canonicalize = (targetPath) => {
    const resolved = path.resolve(targetPath)
    if (existsSync(resolved)) {
      return realpathSync(resolved)
    }
    return resolved
  }

  const canonicalRoot = canonicalize(repoRoot)
  const normRoot = normalizeForCompare(canonicalRoot, caseInsensitive)

  if (dirArg === undefined || dirArg === null || dirArg === "") {
    if (
      requireExists &&
      (!existsSync(canonicalRoot) || !statSync(canonicalRoot).isDirectory())
    ) {
      throw new CliError(
        `Repository directory does not exist: ${canonicalRoot}`
      )
    }
    return canonicalRoot
  }

  if (
    typeof dirArg !== "string" ||
    dirArg.trim() !== dirArg ||
    dirArg.includes("\0") ||
    dirArg.startsWith("-")
  ) {
    throw new CliError(`Invalid --dir value: ${JSON.stringify(dirArg)}`)
  }

  const candidateResolved = path.resolve(canonicalRoot, dirArg)
  const canonicalCandidate = canonicalize(candidateResolved)
  const normCandidate = normalizeForCompare(canonicalCandidate, caseInsensitive)

  if (normCandidate === normRoot) {
    if (
      requireExists &&
      (!existsSync(canonicalCandidate) ||
        !statSync(canonicalCandidate).isDirectory())
    ) {
      throw new CliError(
        `Repository directory does not exist: ${canonicalCandidate}`
      )
    }
    return canonicalCandidate
  }

  const wtParent = path.join(path.dirname(canonicalRoot), "codeg-wt")
  const canonicalWtBase = canonicalize(wtParent)
  const normWtBase = normalizeForCompare(canonicalWtBase, caseInsensitive)

  const rel = path.relative(normWtBase, normCandidate)
  const parts = rel.split(/[\\/]/).filter((p) => p.length > 0)
  if (
    !rel ||
    rel === "." ||
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    parts.length !== 1
  ) {
    throw new CliError(
      `Disallowed --dir '${dirArg}': must be the repo root or a direct child of ../codeg-wt/.`
    )
  }

  validateWorktreeTopic(parts[0])

  if (
    requireExists &&
    (!existsSync(canonicalCandidate) ||
      !statSync(canonicalCandidate).isDirectory())
  ) {
    throw new CliError(
      `Worktree directory does not exist: ${canonicalCandidate}`
    )
  }

  return canonicalCandidate
}

export function parseGitIdent(raw) {
  const trimmed = String(raw ?? "").trim()
  const match = trimmed.match(/^(.+?)\s+<([^<>\s]+)>\s+\d+\s+[+-]\d{4}$/)
  if (!match) {
    throw new CliError(
      `Unable to parse git ident output: ${JSON.stringify(trimmed)}`
    )
  }
  const name = match[1].trim()
  const email = match[2].trim()
  return {
    name,
    email,
    noreplyOk: NOREPLY_EMAIL_RE.test(email),
    raw: trimmed,
  }
}

export function validateTextInputFile(filePath, fsImpl = fs) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new CliError(`Invalid file path: ${JSON.stringify(filePath)}`)
  }
  const base = path.basename(filePath).toLowerCase()
  if (
    base === ".env" ||
    base.startsWith(".env") ||
    /\.(exe|msi|pem|key|p12|pfx)$/i.test(base)
  ) {
    throw new CliError(
      `Refusing sensitive/binary input file '${path.basename(filePath)}'.`
    )
  }
  if (!fsImpl.existsSync(filePath)) {
    throw new CliError(`Input file does not exist: ${filePath}`)
  }
  if (!fsImpl.statSync(filePath).isFile()) {
    throw new CliError(`Input path is not a regular file: ${filePath}`)
  }
  const text = fsImpl.readFileSync(filePath, "utf8")
  if (!text.trim()) {
    throw new CliError(`Input file is empty: ${filePath}`)
  }
  return text
}

export function validateStagedRelativePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new CliError("At least one relative file path must be specified.")
  }

  const validated = []
  for (const rawPath of paths) {
    if (
      typeof rawPath !== "string" ||
      rawPath.length === 0 ||
      rawPath.trim() !== rawPath ||
      rawPath.includes("\0")
    ) {
      throw new CliError(`Invalid file path: ${JSON.stringify(rawPath)}`)
    }
    if (rawPath.startsWith("-")) {
      throw new CliError(
        `Refusing option-like file path '${rawPath}' during staging.`
      )
    }
    if (
      rawPath.startsWith("/") ||
      rawPath.startsWith("\\") ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw new CliError(
        `Refusing absolute path '${rawPath}'; pass repo-relative paths.`
      )
    }
    const posixPath = rawPath.replace(/\\/g, "/")
    const segments = posixPath.split("/")
    if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      throw new CliError(
        `Refusing relative path with empty/'.'/'..' segments: '${rawPath}'`
      )
    }
    const lower = posixPath.toLowerCase()
    if (lower === "dist" || lower.startsWith("dist/")) {
      throw new CliError(`Refusing to commit path under dist/: '${rawPath}'`)
    }
    const base = segments[segments.length - 1].toLowerCase()
    if (base === ".env" || base.startsWith(".env")) {
      throw new CliError(`Refusing to commit sensitive .env file: '${rawPath}'`)
    }
    if (/\.(exe|msi|pem|key)$/i.test(base)) {
      throw new CliError(
        `Refusing to commit sensitive or binary file '${rawPath}'.`
      )
    }
    validated.push(posixPath)
  }

  return validated
}

export function extractLatestCodexStateEntry(comments) {
  if (!Array.isArray(comments)) {
    return null
  }
  let latestEntry = null
  for (const comment of comments) {
    if (comment?.user?.login !== CODEX_BOT_LOGIN) {
      continue
    }
    const body = typeof comment.body === "string" ? comment.body : ""
    const match = body.match(
      /<!--\s*codex-review-state:v1\s*(\{[\s\S]*?\})\s*-->/
    )
    if (!match) {
      continue
    }
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        latestEntry = {
          state: parsed,
          comment,
          createdAt:
            typeof comment?.created_at === "string" ? comment.created_at : null,
          updatedAt:
            typeof comment?.updated_at === "string" ? comment.updated_at : null,
        }
      }
    } catch {
      // Ignore malformed state comment payloads
    }
  }
  return latestEntry
}

export function extractLatestCodexState(comments) {
  return extractLatestCodexStateEntry(comments)?.state ?? null
}

export function detectCodexUsageLimitHit(
  comments,
  stateEntry = extractLatestCodexStateEntry(comments)
) {
  if (
    !Array.isArray(comments) ||
    stateEntry?.state?.code_review?.status !== "failed"
  ) {
    return false
  }
  const stateCreatedMs = Date.parse(stateEntry.createdAt ?? "")
  const stateUpdatedMs = Date.parse(stateEntry.updatedAt ?? "")
  const humanTriggerPattern = /(?:^|\s)@codex\s+review\b/i
  let latestTriggerMs = -Infinity
  for (const comment of comments) {
    if (comment?.user?.login === CODEX_BOT_LOGIN) continue
    const body = typeof comment?.body === "string" ? comment.body : ""
    if (!humanTriggerPattern.test(body)) continue
    const ms = Date.parse(comment?.created_at ?? "")
    if (Number.isFinite(ms) && ms > latestTriggerMs) {
      latestTriggerMs = ms
    }
  }
  for (const comment of comments) {
    if (comment?.user?.login !== CODEX_BOT_LOGIN) continue
    const body = typeof comment?.body === "string" ? comment.body : ""
    if (!/reached your codex usage limits/i.test(body)) continue
    const ms = Date.parse(comment?.created_at ?? "")
    if (!Number.isFinite(ms)) {
      return true
    }
    if (Number.isFinite(stateCreatedMs) && ms >= stateCreatedMs - 60_000) {
      return true
    }
    if (
      Number.isFinite(stateUpdatedMs) &&
      Math.abs(ms - stateUpdatedMs) <= 120_000
    ) {
      return true
    }
    if (Number.isFinite(latestTriggerMs) && ms >= latestTriggerMs) {
      return true
    }
  }
  return false
}

export function extractCodexFindingSeverity(body) {
  if (typeof body !== "string") return null
  const match = body.match(/!\[(P[0-3])\s+Badge\]/i)
  return match ? match[1].toUpperCase() : null
}

function normalizeCommitKey(sha) {
  if (typeof sha !== "string") return null
  const trimmed = sha.trim().toLowerCase()
  if (!/^[0-9a-f]{7,40}$/.test(trimmed)) return null
  return trimmed
}

function commitKeysMatch(a, b) {
  if (!a || !b) return false
  return a === b || a.startsWith(b) || b.startsWith(a)
}

function deduplicateCommitKeys(rawKeys) {
  const hexKeys = []
  const otherKeys = new Set()
  for (const key of rawKeys) {
    if (!key) continue
    if (/^[0-9a-f]{7,40}$/.test(key)) {
      hexKeys.push(key)
    } else {
      otherKeys.add(key)
    }
  }
  hexKeys.sort((a, b) => b.length - a.length || a.localeCompare(b))
  const uniqueHex = []
  for (const sha of hexKeys) {
    if (!uniqueHex.some((kept) => kept.startsWith(sha))) {
      uniqueHex.push(sha)
    }
  }
  return [...uniqueHex, ...otherKeys]
}

function isSecurityReviewBlocked(securityReview, headSha) {
  return Boolean(
    securityReview &&
    securityReview.status &&
    (securityReview.status !== "completed" ||
      securityReview.has_unresolved_findings === true ||
      (securityReview.commit_sha &&
        headSha &&
        securityReview.commit_sha === headSha &&
        securityReview.has_unresolved_findings !== false))
  )
}

export function summarizeCodexReviewRounds({
  comments = [],
  reviews = [],
  reviewComments = [],
  reviewThreads = [],
} = {}) {
  const rawKeys = []
  const stateEntry = extractLatestCodexStateEntry(comments)
  const codeReview = stateEntry?.state?.code_review ?? null
  const stateCommitKey =
    codeReview?.status === "completed"
      ? normalizeCommitKey(codeReview?.commit_sha)
      : null
  if (stateCommitKey) {
    rawKeys.push(stateCommitKey)
  }

  if (Array.isArray(comments)) {
    for (const comment of comments) {
      if (comment?.user?.login !== CODEX_BOT_LOGIN) continue
      const body = typeof comment?.body === "string" ? comment.body : ""
      if (!body.includes("<!-- codex-review-receipt:v1 -->")) continue
      const shaMatch = body.match(
        /\*\*Reviewed commit:\*\*\s*`([0-9a-f]{7,40})`/i
      )
      const key =
        normalizeCommitKey(shaMatch?.[1]) ??
        (comment?.id != null ? `receipt:${comment.id}` : null)
      if (key) rawKeys.push(key)
    }
  }

  const validCodexReviews = []
  if (Array.isArray(reviews)) {
    for (const review of reviews) {
      if (!isCodexBotLogin(review?.user?.login)) continue
      if (review?.state === "PENDING") continue
      const body = typeof review?.body === "string" ? review.body : ""
      if (
        /reached your codex usage limits/i.test(body) ||
        /couldn[’']t complete this review/i.test(body)
      ) {
        continue
      }
      validCodexReviews.push(review)
      const key =
        normalizeCommitKey(review?.commit_id) ??
        (review?.id != null ? `review:${review.id}` : null)
      if (key) rawKeys.push(key)
    }
  }

  const codexInlineComments = Array.isArray(reviewComments)
    ? reviewComments.filter((rc) => isCodexBotLogin(rc?.user?.login))
    : []
  for (const rc of codexInlineComments) {
    const key = normalizeCommitKey(rc?.original_commit_id ?? rc?.commit_id)
    if (key) rawKeys.push(key)
  }

  const completedCommitKeys = deduplicateCommitKeys(rawKeys)

  let unresolvedHighSeverityCount = 0
  if (Array.isArray(reviewThreads)) {
    for (const thread of reviewThreads) {
      if (thread?.isResolved) continue
      const nodes = thread?.comments?.nodes ?? []
      for (const node of nodes) {
        if (!isCodexBotLogin(node?.author?.login)) continue
        const sev = extractCodexFindingSeverity(node?.body)
        if (sev === "P0" || sev === "P1") {
          unresolvedHighSeverityCount += 1
        }
      }
    }
  }

  let latestReviewHasHighSeverity = false
  if (
    codeReview?.status === "completed" &&
    codeReview?.has_any_findings === false
  ) {
    latestReviewHasHighSeverity = false
  } else {
    const inspectedBodies = []
    if (stateCommitKey) {
      for (const rc of codexInlineComments) {
        const key = normalizeCommitKey(rc?.original_commit_id ?? rc?.commit_id)
        if (commitKeysMatch(key, stateCommitKey)) {
          inspectedBodies.push(rc?.body ?? "")
        }
      }
      for (const review of validCodexReviews) {
        if (
          commitKeysMatch(normalizeCommitKey(review?.commit_id), stateCommitKey)
        ) {
          inspectedBodies.push(review?.body ?? "")
        }
      }
    } else if (codexInlineComments.length > 0) {
      const latestRc = codexInlineComments[codexInlineComments.length - 1]
      const targetReviewId = latestRc?.pull_request_review_id ?? null
      const targetCommitKey = normalizeCommitKey(
        latestRc?.original_commit_id ?? latestRc?.commit_id
      )
      for (const rc of codexInlineComments) {
        const rcCommitKey = normalizeCommitKey(
          rc?.original_commit_id ?? rc?.commit_id
        )
        if (
          (targetReviewId !== null &&
            rc?.pull_request_review_id === targetReviewId) ||
          commitKeysMatch(rcCommitKey, targetCommitKey)
        ) {
          inspectedBodies.push(rc?.body ?? "")
        }
      }
      for (const review of validCodexReviews) {
        if (
          (targetReviewId !== null && review?.id === targetReviewId) ||
          commitKeysMatch(
            normalizeCommitKey(review?.commit_id),
            targetCommitKey
          )
        ) {
          inspectedBodies.push(review?.body ?? "")
        }
      }
    } else if (validCodexReviews.length > 0) {
      const latestReview = validCodexReviews[validCodexReviews.length - 1]
      inspectedBodies.push(latestReview?.body ?? "")
    }

    if (
      inspectedBodies.length === 0 &&
      Array.isArray(reviewThreads) &&
      reviewThreads.length > 0
    ) {
      for (const thread of reviewThreads) {
        const nodes = thread?.comments?.nodes ?? []
        for (const node of nodes) {
          if (isCodexBotLogin(node?.author?.login)) {
            inspectedBodies.push(node?.body ?? "")
          }
        }
      }
    }

    if (
      codeReview?.status === "completed" &&
      (codeReview?.has_any_findings === true ||
        codeReview?.has_unresolved_findings === true) &&
      inspectedBodies.length === 0
    ) {
      // Fail closed if findings exist in state but comment bodies were unavailable
      latestReviewHasHighSeverity = true
    } else {
      latestReviewHasHighSeverity = inspectedBodies.some((body) => {
        const sev = extractCodexFindingSeverity(body)
        return sev === "P0" || sev === "P1"
      })
    }
  }

  return {
    completedRounds: completedCommitKeys.length,
    completedCommitKeys,
    unresolvedHighSeverityCount,
    latestReviewHasHighSeverity,
  }
}

export function findExistingCodexReviewTrigger(
  headSha,
  comments,
  headCommitDate = null
) {
  if (!Array.isArray(comments)) {
    return { blocked: false }
  }
  const normalizedHeadSha =
    typeof headSha === "string" && headSha.trim()
      ? headSha.trim().toLowerCase()
      : null
  const stateEntry = extractLatestCodexStateEntry(comments)
  const codeReview = stateEntry?.state?.code_review ?? null
  const reviewedCommitSha =
    typeof codeReview?.commit_sha === "string" && codeReview.commit_sha.trim()
      ? codeReview.commit_sha.trim().toLowerCase()
      : null
  if (normalizedHeadSha && reviewedCommitSha === normalizedHeadSha) {
    if (codeReview.status === "running") {
      return { blocked: true, reason: "running", headSha }
    }
    if (codeReview.status === "completed") {
      return {
        blocked: true,
        reason: "completed",
        headSha,
        hasUnresolvedFindings: codeReview.has_unresolved_findings ?? null,
      }
    }
  }

  const headCommitMs =
    typeof headCommitDate === "string" ? Date.parse(headCommitDate) : NaN
  const humanTriggerPattern = /(?:^|\s)@codex\s+review\b/i
  const shaMarkerPattern =
    /<!--\s*fork-pr-review-request:v1\s+([0-9a-f]{7,40})\s*-->/i
  let latestMatchingTagged = null
  let latestMatchingTaggedMs = -Infinity
  let latestUntaggedTrigger = null
  let latestUntaggedTriggerMs = -Infinity

  for (const comment of comments) {
    const login = comment?.user?.login ?? null
    if (login === CODEX_BOT_LOGIN) {
      continue
    }
    const body = typeof comment?.body === "string" ? comment.body : ""
    if (!humanTriggerPattern.test(body)) {
      continue
    }
    const createdAt =
      typeof comment?.created_at === "string" ? comment.created_at : null
    const createdMs = createdAt ? Date.parse(createdAt) : NaN
    const markerMatch = body.match(shaMarkerPattern)
    if (markerMatch) {
      const taggedSha = markerMatch[1].toLowerCase()
      if (
        normalizedHeadSha &&
        (taggedSha === normalizedHeadSha ||
          normalizedHeadSha.startsWith(taggedSha) ||
          taggedSha.startsWith(normalizedHeadSha))
      ) {
        if (Number.isFinite(createdMs)) {
          if (createdMs >= latestMatchingTaggedMs) {
            latestMatchingTaggedMs = createdMs
            latestMatchingTagged = comment
          }
        } else if (!Number.isFinite(latestMatchingTaggedMs)) {
          latestMatchingTagged = comment
        }
      }
      continue
    }
    // Legacy untagged comment (e.g. posted manually in the GitHub UI):
    // preserve it conservatively rather than assuming a bot update for another
    // SHA consumed it.
    if (Number.isFinite(headCommitMs)) {
      if (
        Number.isFinite(createdMs) &&
        createdMs >= headCommitMs &&
        createdMs >= latestUntaggedTriggerMs
      ) {
        latestUntaggedTriggerMs = createdMs
        latestUntaggedTrigger = comment
      }
    } else if (
      Number.isFinite(createdMs) &&
      createdMs >= latestUntaggedTriggerMs
    ) {
      latestUntaggedTriggerMs = createdMs
      latestUntaggedTrigger = comment
    }
  }

  let matched = latestMatchingTagged
  if (!matched) {
    matched = latestUntaggedTrigger
  } else if (
    latestUntaggedTrigger &&
    Number.isFinite(latestMatchingTaggedMs) &&
    Number.isFinite(latestUntaggedTriggerMs) &&
    latestUntaggedTriggerMs > latestMatchingTaggedMs
  ) {
    matched = latestUntaggedTrigger
  }
  if (matched) {
    if (
      normalizedHeadSha &&
      reviewedCommitSha === normalizedHeadSha &&
      codeReview.status === "failed"
    ) {
      const failedAtMs = Date.parse(
        stateEntry?.updatedAt ?? stateEntry?.createdAt ?? ""
      )
      const matchedMs = Date.parse(matched?.created_at ?? "")
      if (
        Number.isFinite(failedAtMs) &&
        Number.isFinite(matchedMs) &&
        matchedMs <= failedAtMs
      ) {
        return { blocked: false, retryingFailed: true }
      }
    }
    return {
      blocked: true,
      reason: "already_requested",
      headSha: headSha ?? null,
      commentId: matched.id ?? null,
      createdAt: matched.created_at ?? null,
    }
  }

  return { blocked: false }
}

export function summarizeCheckRuns(checkRuns) {
  const byName = new Map()
  if (Array.isArray(checkRuns)) {
    for (const run of checkRuns) {
      const name = typeof run?.name === "string" ? run.name : ""
      if (!name) continue
      const existing = byName.get(name)
      const runId = typeof run?.id === "number" ? run.id : null
      if (
        !existing ||
        runId === null ||
        existing.id === null ||
        runId >= existing.id
      ) {
        const status = run?.status ?? null
        const conclusion = run?.conclusion ?? null
        byName.set(name, {
          id: runId,
          name,
          status,
          conclusion,
          ok: status === "completed" && conclusion === "success",
          htmlUrl: run?.html_url ?? null,
        })
      }
    }
  }

  const latest = Array.from(byName.values())
  const requiredChecks = REQUIRED_CHECKS.map((name) => {
    const entry = byName.get(name)
    if (!entry) {
      return {
        name,
        present: false,
        id: null,
        status: "missing",
        conclusion: null,
        ok: false,
      }
    }
    return {
      name,
      present: true,
      id: entry.id,
      status: entry.status,
      conclusion: entry.conclusion,
      ok: entry.ok,
    }
  })

  const allRequiredChecksPassed = requiredChecks.every((c) => c.ok)
  const hasPendingCheckRuns = latest.some((c) => c.status !== "completed")
  const failedCheckRuns = latest.filter(
    (c) =>
      c.status === "completed" &&
      c.conclusion !== "success" &&
      c.conclusion !== "skipped" &&
      c.conclusion !== "neutral"
  )

  return {
    latest,
    requiredChecks,
    allRequiredChecksPassed,
    hasPendingCheckRuns,
    failedCheckRuns,
  }
}

export function evaluatePrGates(snapshot) {
  const pr = snapshot?.pr ?? {}
  const headSha = pr.head?.sha ?? snapshot?.headSha ?? null
  const isOpen = pr.state === "open"
  const isDraft = Boolean(pr.draft ?? snapshot?.isDraft)
  const baseOk = pr.base?.ref === FORK_BASE_BRANCH

  const stateEntry = extractLatestCodexStateEntry(snapshot?.comments ?? [])
  const codexState = stateEntry?.state ?? null
  const codeReview = codexState?.code_review ?? null
  const securityReview = codexState?.security_review ?? null

  const reviewPolicy = classifyPrReviewPolicy(pr, snapshot?.files ?? null)

  const codexReviewedHead = Boolean(
    headSha && codeReview && codeReview.commit_sha === headSha
  )
  const codexStatus = codeReview?.status ?? null
  const codexHasUnresolvedFindings = codeReview?.has_unresolved_findings ?? null
  const codexRunningOnHead = Boolean(
    codexReviewedHead && codexStatus === "running"
  )
  const codexUsageLimitHit = Boolean(
    codexReviewedHead &&
    detectCodexUsageLimitHit(snapshot?.comments ?? [], stateEntry)
  )
  const securityReviewBlocked = isSecurityReviewBlocked(securityReview, headSha)

  const codexClean = Boolean(
    codexReviewedHead &&
    codexStatus === "completed" &&
    codexHasUnresolvedFindings === false &&
    !securityReviewBlocked
  )

  const reviewThreads = Array.isArray(snapshot?.reviewThreads)
    ? snapshot.reviewThreads
    : []
  const unresolvedThreadCount = reviewThreads.filter(
    (t) => !t?.isResolved
  ).length

  const codexRounds = summarizeCodexReviewRounds({
    comments: snapshot?.comments ?? [],
    reviews: snapshot?.reviews ?? [],
    reviewComments: snapshot?.reviewComments ?? [],
    reviewThreads,
  })

  const codexRoundCapReached = Boolean(
    reviewPolicy.codexRequired &&
    reviewPolicy.maxCodexRounds > 0 &&
    codexRounds.completedRounds >= reviewPolicy.maxCodexRounds &&
    !codexRunningOnHead &&
    !codexRounds.latestReviewHasHighSeverity &&
    codexRounds.unresolvedHighSeverityCount === 0 &&
    !securityReviewBlocked &&
    unresolvedThreadCount === 0
  )

  const codexSatisfied = Boolean(
    (!reviewPolicy.codexRequired &&
      !codexRunningOnHead &&
      !securityReviewBlocked &&
      codexRounds.unresolvedHighSeverityCount === 0) ||
    codexClean ||
    codexRoundCapReached
  )
  const codexSatisfactionReason =
    !reviewPolicy.codexRequired && codexSatisfied
      ? "exempt"
      : codexClean
        ? "clean"
        : codexRoundCapReached
          ? "round_cap"
          : "unsatisfied"

  const checksSummary = summarizeCheckRuns(snapshot?.checkRuns ?? [])
  const workflowRuns = Array.isArray(snapshot?.workflowRuns)
    ? snapshot.workflowRuns
    : []
  const hasPendingWorkflowRuns = workflowRuns.some(
    (r) => r?.status !== "completed"
  )

  const mergeable =
    snapshot?.mergeable ??
    (pr.mergeable === true
      ? "MERGEABLE"
      : pr.mergeable === false
        ? "CONFLICTING"
        : "UNKNOWN")
  const mergeConflict = mergeable === "CONFLICTING" || pr.mergeable === false

  const blockers = []
  if (!isOpen) {
    blockers.push(`PR is not open (state=${pr.state ?? "unknown"}).`)
  }
  if (!baseOk) {
    blockers.push(
      `Base branch is '${pr.base?.ref ?? "unknown"}', expected '${FORK_BASE_BRANCH}'.`
    )
  }
  if (isDraft) {
    blockers.push("PR is still in Draft status.")
  }
  if (!headSha) {
    blockers.push("PR head commit SHA is missing.")
  }
  if (!codexSatisfied) {
    if (codexUsageLimitHit) {
      blockers.push(
        "Codex review failed due to usage limits. Check credits/settings, then retry `review <pr>` or use `--skip-review-check` after local review."
      )
    }
    if (codexRunningOnHead) {
      blockers.push(
        "Codex code review status is 'running', expected completion."
      )
    } else if (!reviewPolicy.codexRequired) {
      if (securityReviewBlocked) {
        blockers.push(
          `Codex security review is blocked (status=${securityReview?.status}, has_unresolved_findings=${securityReview?.has_unresolved_findings}).`
        )
      }
      if (codexRounds.unresolvedHighSeverityCount > 0) {
        blockers.push(
          `${codexRounds.unresolvedHighSeverityCount} unresolved P0/P1 Codex finding(s) remain.`
        )
      }
    } else if (!codexState) {
      blockers.push("Codex review state comment has not appeared yet.")
    } else {
      if (!codexReviewedHead) {
        blockers.push(
          `Codex reviewed commit '${codeReview?.commit_sha ?? "none"}' instead of current head '${headSha ?? "unknown"}'.`
        )
      }
      if (codexStatus !== "completed") {
        blockers.push(
          `Codex code review status is '${codexStatus ?? "none"}', expected 'completed'.`
        )
      }
      if (codexHasUnresolvedFindings !== false) {
        blockers.push(
          `Codex has_unresolved_findings is ${JSON.stringify(codexHasUnresolvedFindings)}, expected false.`
        )
      }
      if (securityReviewBlocked) {
        blockers.push(
          `Codex security review is blocked (status=${securityReview?.status}, has_unresolved_findings=${securityReview?.has_unresolved_findings}).`
        )
      }
    }
  }
  if (unresolvedThreadCount > 0) {
    blockers.push(
      `${unresolvedThreadCount} unresolved review thread(s) remain.`
    )
  }
  if (checksSummary.hasPendingCheckRuns) {
    blockers.push("One or more check runs are still pending.")
  }
  if (hasPendingWorkflowRuns) {
    blockers.push("One or more workflow runs on head commit are still pending.")
  }
  for (const reqCheck of checksSummary.requiredChecks) {
    if (!reqCheck.ok) {
      blockers.push(
        `Required check '${reqCheck.name}' not passed (status=${reqCheck.status}, conclusion=${reqCheck.conclusion}).`
      )
    }
  }
  const requiredNames = new Set(REQUIRED_CHECKS)
  for (const failed of checksSummary.failedCheckRuns) {
    if (!requiredNames.has(failed.name)) {
      blockers.push(
        `Check run '${failed.name}' finished with conclusion '${failed.conclusion}'.`
      )
    }
  }
  if (mergeConflict) {
    blockers.push("PR has merge conflicts.")
  }

  const ciReadyForReview = Boolean(
    isOpen &&
    !isDraft &&
    baseOk &&
    headSha &&
    checksSummary.allRequiredChecksPassed &&
    !checksSummary.hasPendingCheckRuns &&
    !hasPendingWorkflowRuns &&
    checksSummary.failedCheckRuns.length === 0
  )
  const readyToRequestReview = Boolean(
    ciReadyForReview &&
    reviewPolicy.codexRequired &&
    !codexSatisfied &&
    !codexRunningOnHead
  )
  const readyToMarkReady = Boolean(isOpen && baseOk && headSha)
  const readyToMergeWithoutCodex = Boolean(
    ciReadyForReview && unresolvedThreadCount === 0 && !mergeConflict
  )
  const readyToMerge = Boolean(readyToMergeWithoutCodex && codexSatisfied)

  return {
    isOpen,
    isDraft,
    baseOk,
    reviewPolicy,
    codexReviewedHead,
    codexStatus,
    codexHasUnresolvedFindings,
    securityReviewBlocked,
    codexClean,
    codexCompletedRounds: codexRounds.completedRounds,
    codexMaxRounds: reviewPolicy.maxCodexRounds,
    codexLatestReviewHasHighSeverity: codexRounds.latestReviewHasHighSeverity,
    codexRoundCapReached,
    codexUsageLimitHit,
    codexSatisfied,
    codexSatisfactionReason,
    unresolvedThreadCount,
    requiredChecks: checksSummary.requiredChecks,
    allRequiredChecksPassed: checksSummary.allRequiredChecksPassed,
    hasPendingCheckRuns: checksSummary.hasPendingCheckRuns,
    hasPendingWorkflowRuns,
    failedCheckRuns: checksSummary.failedCheckRuns,
    mergeable,
    ciReadyForReview,
    readyToRequestReview,
    readyToMarkReady,
    readyToMergeWithoutCodex,
    readyToMerge,
    blockers,
  }
}

function buildPlainSubprocessEnv(baseEnv = process.env) {
  const env = {
    ...baseEnv,
    NO_COLOR: "1",
    CLICOLOR: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  }
  delete env.CLICOLOR_FORCE
  delete env.GH_FORCE_TTY
  return env
}

function defaultExecCapture(bin, args, opts) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  })
}

function defaultSpawnInherit(bin, args, opts) {
  return spawnSync(bin, args, {
    stdio: "inherit",
    ...opts,
  })
}

function formatExecError(bin, err) {
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : ""
  const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : ""
  const detail =
    stderr || stdout || (err instanceof Error ? err.message : String(err))
  return `Command '${bin}' failed: ${detail}`
}

function runGitCapture(dir, gitArgs, { env, execFile, token = null }) {
  const args = token
    ? [
        ...GIT_SAFE_CONFIG_ARGS,
        ...GIT_CREDENTIAL_HELPER_ARGS,
        "-C",
        dir,
        ...gitArgs,
      ]
    : [...GIT_SAFE_CONFIG_ARGS, "-C", dir, ...gitArgs]
  const childEnv = token
    ? buildChildEnv(buildPlainSubprocessEnv(env), token)
    : buildPlainSubprocessEnv(env)
  try {
    return execFile("git", args, { cwd: dir, env: childEnv })
  } catch (err) {
    throw new CliError(formatExecError("git", err))
  }
}

function runGitInherit(dir, gitArgs, { env, spawn, token = null }) {
  const args = token
    ? [
        ...GIT_SAFE_CONFIG_ARGS,
        ...GIT_CREDENTIAL_HELPER_ARGS,
        "-C",
        dir,
        ...gitArgs,
      ]
    : [...GIT_SAFE_CONFIG_ARGS, "-C", dir, ...gitArgs]
  const childEnv = token
    ? buildChildEnv(buildPlainSubprocessEnv(env), token)
    : buildPlainSubprocessEnv(env)
  const result = spawn("git", args, { cwd: dir, env: childEnv })
  if (result.error) {
    throw new CliError(`Failed to execute 'git': ${result.error.message}`)
  }
  if (result.signal) {
    throw new CliError(`Command 'git' terminated by signal ${result.signal}.`)
  }
  if (result.status !== 0) {
    throw new CliError(
      `git ${gitArgs[0] ?? ""} exited with status ${result.status}.`
    )
  }
}

export function runGhJson(ghArgs, { repoRoot, env, execFile, token }) {
  const childEnv = buildChildEnv(buildPlainSubprocessEnv(env), token)
  let raw
  try {
    raw = execFile("gh", ghArgs, { cwd: repoRoot, env: childEnv })
  } catch (err) {
    throw new CliError(formatExecError("gh", err))
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new CliError(
      `Failed to parse JSON output from gh ${ghArgs.join(" ")}: ${err.message}`
    )
  }
}

export function runGhCapture(ghArgs, { repoRoot, env, execFile, token }) {
  const childEnv = buildChildEnv(buildPlainSubprocessEnv(env), token)
  try {
    return execFile("gh", ghArgs, { cwd: repoRoot, env: childEnv })
  } catch (err) {
    throw new CliError(formatExecError("gh", err))
  }
}

function verifyGitIdentity(dir, ctx) {
  const authorRaw = runGitCapture(dir, ["var", "GIT_AUTHOR_IDENT"], ctx)
  const committerRaw = runGitCapture(dir, ["var", "GIT_COMMITTER_IDENT"], ctx)
  const author = parseGitIdent(authorRaw)
  const committer = parseGitIdent(committerRaw)
  if (!author.noreplyOk) {
    throw new CliError(
      `Refusing operation: GIT_AUTHOR_IDENT email '${author.email}' is not ${FORK_OWNER}'s GitHub noreply address.`
    )
  }
  if (!committer.noreplyOk) {
    throw new CliError(
      `Refusing operation: GIT_COMMITTER_IDENT email '${committer.email}' is not ${FORK_OWNER}'s GitHub noreply address.`
    )
  }
  return { author, committer }
}

export function verifyForkOriginRemote(dir, ctx) {
  let remoteUrl = ""
  try {
    remoteUrl = runGitCapture(dir, ["remote", "get-url", "origin"], ctx).trim()
  } catch (err) {
    throw new CliError(
      `Refusing operation in '${dir}': unable to read 'origin' remote (${err.message}).`
    )
  }
  if (!FORK_ORIGIN_URL_RE.test(remoteUrl)) {
    throw new CliError(
      `Refusing operation in '${dir}': remote 'origin' (${remoteUrl || "missing"}) does not point to ${FORK_FULL_REPO}.`
    )
  }
  return remoteUrl
}

export function getVerifiedUpstreamExcludeRefs(dir, ctx) {
  let remoteUrl = ""
  try {
    remoteUrl = runGitCapture(
      dir,
      ["remote", "get-url", "upstream"],
      ctx
    ).trim()
  } catch {
    return []
  }
  if (!UPSTREAM_ORIGIN_URL_RE.test(remoteUrl)) {
    return []
  }
  let refsRaw = ""
  try {
    refsRaw = runGitCapture(
      dir,
      ["for-each-ref", "--format=%(refname)", "refs/remotes/upstream"],
      ctx
    )
  } catch {
    return []
  }
  return refsRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (ref) =>
        ref.startsWith("refs/remotes/upstream/") &&
        ref !== "refs/remotes/upstream/HEAD"
    )
    .map((ref) => `^${ref}`)
}

function hasOriginBaseRef(dir, ctx) {
  try {
    runGitCapture(
      dir,
      [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/remotes/origin/${FORK_BASE_BRANCH}`,
      ],
      ctx
    )
    return true
  } catch {
    return false
  }
}

function verifySyncBranchFlattened(dir, branch, ctx) {
  if (!UPSTREAM_SYNC_BRANCH_RE.test(branch)) return
  if (!hasOriginBaseRef(dir, ctx)) return
  const raw = runGitCapture(
    dir,
    ["rev-list", "--merges", "HEAD", `^origin/${FORK_BASE_BRANCH}`],
    ctx
  )
  const merges = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (merges.length > 0) {
    throw new CliError(
      `Refusing push: upstream sync branch '${branch}' contains unflattened merge commit(s) (${merges.join(", ")}), which would leak upstream commit history and trigger cross-references on spacering-net/codeg. Flatten with 'git reset --soft origin/${FORK_BASE_BRANCH}' and create a single clean sync commit, or pass --allow-upstream-history if merge ancestry is intentionally required.`
    )
  }
}

function verifyCommitHistoryNoreply(dir, ctx) {
  const hasOriginBase = hasOriginBaseRef(dir, ctx)
  const upstreamExcludes = getVerifiedUpstreamExcludeRefs(dir, ctx)
  const logArgs = hasOriginBase
    ? [
        "log",
        "--format=%H%x09%ae%x09%ce",
        "HEAD",
        `^origin/${FORK_BASE_BRANCH}`,
        ...upstreamExcludes,
      ]
    : [
        "log",
        "-n",
        "1",
        "--format=%H%x09%ae%x09%ce",
        "HEAD",
        ...upstreamExcludes,
      ]
  const raw = runGitCapture(dir, logArgs, ctx)
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const line of lines) {
    const [sha, ae, ce] = line.split("\t")
    const authorOk =
      NOREPLY_EMAIL_RE.test(ae || "") ||
      GITHUB_ACTIONS_BOT_EMAIL_RE.test(ae || "")
    const committerOk =
      NOREPLY_EMAIL_RE.test(ce || "") ||
      GITHUB_ACTIONS_BOT_EMAIL_RE.test(ce || "")
    if (!authorOk || !committerOk) {
      throw new CliError(
        `Refusing push: commit ${sha} has non-noreply author/committer email (${ae} / ${ce}). If syncing upstream commits, verify the 'upstream' remote points to spacering-net/codeg and run 'git fetch upstream'.`
      )
    }
  }
}

function verifyCommitMessagesNoUpstreamRefs(dir, ctx) {
  const hasOriginBase = hasOriginBaseRef(dir, ctx)
  const upstreamExcludes = getVerifiedUpstreamExcludeRefs(dir, ctx)
  const logArgs = hasOriginBase
    ? [
        "log",
        "--format=%H%x1f%B%x1e",
        "HEAD",
        `^origin/${FORK_BASE_BRANCH}`,
        ...upstreamExcludes,
      ]
    : ["log", "-n", "1", "--format=%H%x1f%B%x1e", "HEAD", ...upstreamExcludes]
  const raw = runGitCapture(dir, logArgs, ctx)
  const entries = raw.split("\x1e")
  for (const entry of entries) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    const sepIdx = trimmed.indexOf("\x1f")
    if (sepIdx < 0) continue
    const sha = trimmed.slice(0, sepIdx).trim()
    const message = trimmed.slice(sepIdx + 1)
    const violations = findUpstreamCrossRefViolations(message)
    if (violations.length > 0) {
      throw new CliError(
        `Refusing push: commit ${sha} message contains upstream issue/PR cross-reference(s) (${violations.join(", ")}), which notify spacering-net/codeg because ${FORK_FULL_REPO} disables issues. Remove bare closing keywords or upstream issue/PR links from the commit message.`
      )
    }
  }
}

function parseWorktreeList(porcelainText) {
  const entries = []
  let current = null
  for (const line of porcelainText.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim(), branch: null }
    } else if (current && line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//, "")
    } else if (current && line === "detached") {
      current.detached = true
    }
  }
  if (current) entries.push(current)
  return entries
}

export function ghPaginateArray(apiPath, ctx) {
  const all = []
  const sep = apiPath.includes("?") ? "&" : "?"
  for (let page = 1; page <= 50; page += 1) {
    const pageData = runGhJson(
      ["api", `${apiPath}${sep}per_page=100&page=${page}`],
      ctx
    )
    if (!Array.isArray(pageData)) {
      throw new CliError(`Expected array response from gh api ${apiPath}`)
    }
    all.push(...pageData)
    if (pageData.length < 100) {
      break
    }
  }
  return all
}

function ghPaginateEnvelope(apiPath, listKey, ctx) {
  const all = []
  const sep = apiPath.includes("?") ? "&" : "?"
  for (let page = 1; page <= 50; page += 1) {
    const data = runGhJson(
      ["api", `${apiPath}${sep}per_page=100&page=${page}`],
      ctx
    )
    const batch = Array.isArray(data?.[listKey]) ? data[listKey] : []
    all.push(...batch)
    const totalCount =
      typeof data?.total_count === "number" ? data.total_count : null
    if (batch.length === 0 || batch.length < 100) {
      break
    }
    if (totalCount !== null && all.length >= totalCount) {
      break
    }
  }
  return all
}

function fetchGraphqlPrData(prNumber, ctx) {
  const threads = []
  let after = null
  let isDraft = null
  let mergeable = null
  let mergeStateStatus = null

  for (let page = 0; page < 50; page += 1) {
    const args = [
      "api",
      "graphql",
      "-F",
      `owner=${FORK_OWNER}`,
      "-F",
      `name=${FORK_REPO}`,
      "-F",
      `number=${prNumber}`,
      "-f",
      `query=${GRAPHQL_PR_THREADS_QUERY}`,
    ]
    if (after) {
      args.push("-F", `after=${after}`)
    }
    const gql = runGhJson(args, ctx)
    const prNode = gql?.data?.repository?.pullRequest
    if (!prNode) {
      throw new CliError(`Pull request #${prNumber} not found in GraphQL.`)
    }
    isDraft = prNode.isDraft
    mergeable = prNode.mergeable
    mergeStateStatus = prNode.mergeStateStatus
    const rt = prNode.reviewThreads
    if (Array.isArray(rt?.nodes)) {
      threads.push(...rt.nodes)
    }
    if (!rt?.pageInfo?.hasNextPage || !rt?.pageInfo?.endCursor) {
      break
    }
    after = rt.pageInfo.endCursor
  }

  return { isDraft, mergeable, mergeStateStatus, reviewThreads: threads }
}

export function pollPrSnapshot(prNumber, ctx) {
  const pr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    ctx
  )
  const headSha = pr?.head?.sha
  if (!headSha) {
    throw new CliError(`PR #${prNumber} is missing head.sha.`)
  }
  const checkRuns = ghPaginateEnvelope(
    `repos/${FORK_FULL_REPO}/commits/${headSha}/check-runs`,
    "check_runs",
    ctx
  )
  const workflowRuns = ghPaginateEnvelope(
    `repos/${FORK_FULL_REPO}/actions/runs?head_sha=${headSha}`,
    "workflow_runs",
    ctx
  )
  const comments = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/issues/${prNumber}/comments`,
    ctx
  )
  const reviews = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/reviews`,
    ctx
  )
  const reviewComments = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/comments`,
    ctx
  )
  const files = reviewPolicyFiles(pr, prNumber, ctx)
  const gql = fetchGraphqlPrData(prNumber, ctx)

  const snapshot = {
    pr,
    headSha,
    isDraft: gql.isDraft,
    mergeable: gql.mergeable,
    mergeStateStatus: gql.mergeStateStatus,
    checkRuns,
    workflowRuns,
    comments,
    reviews,
    reviewComments,
    files,
    reviewThreads: gql.reviewThreads,
  }
  const gate = evaluatePrGates(snapshot)
  const codexState = extractLatestCodexState(comments)
  const checksSummary = summarizeCheckRuns(checkRuns)

  const botTriggerComments = comments
    .filter((c) => typeof c?.body === "string" && /@codex\b/i.test(c.body))
    .map((c) => ({
      id: c.id,
      user: c.user?.login ?? null,
      createdAt: c.created_at ?? null,
      eyes: c.reactions?.eyes ?? 0,
      preview: c.body.slice(0, 120),
    }))

  const latestBotReviews = reviews
    .filter((r) => r?.user?.login === CODEX_BOT_LOGIN)
    .map((r) => ({
      id: r.id,
      state: r.state,
      commitId: r.commit_id,
      submittedAt: r.submitted_at ?? null,
      preview: (r.body || "").slice(0, 160),
    }))

  return {
    snapshot,
    report: {
      pr: {
        number: pr.number ?? prNumber,
        url: pr.html_url ?? null,
        title: pr.title ?? null,
        state: pr.state,
        draft: Boolean(pr.draft ?? gql.isDraft),
        headRef: pr.head?.ref ?? null,
        headSha,
        baseRef: pr.base?.ref ?? null,
        mergeable: gql.mergeable,
        mergeStateStatus: gql.mergeStateStatus,
      },
      gate,
      codex: {
        state: codexState,
        triggerComments: botTriggerComments,
        reviews: latestBotReviews,
      },
      checkRuns: checksSummary.latest,
      workflowRuns: workflowRuns.map((w) => ({
        id: w.id,
        name: w.name,
        event: w.event,
        status: w.status,
        conclusion: w.conclusion,
        htmlUrl: w.html_url ?? null,
        createdAt: w.created_at ?? null,
      })),
      unresolvedThreads: gql.reviewThreads
        .filter((t) => !t?.isResolved)
        .map((t) => ({
          id: t.id,
          isOutdated: Boolean(t.isOutdated),
          comments: (t.comments?.nodes ?? []).map((c) => ({
            databaseId: c.databaseId,
            user: c.author?.login ?? null,
            path: c.path ?? null,
            line: c.line ?? null,
            body: c.body ?? "",
          })),
        })),
      reviewComments: reviewComments.map((rc) => ({
        id: rc.id,
        user: rc.user?.login ?? null,
        path: rc.path ?? null,
        line: rc.line ?? null,
        commitId: rc.commit_id ?? null,
        body: rc.body ?? "",
      })),
    },
  }
}

export function parseFlagArgs(args, spec) {
  const values = {}
  const positionals = []
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === "--") {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith("-")) {
      positionals.push(arg)
      i += 1
      continue
    }
    const boolFlag = spec.booleans?.includes(arg)
    if (boolFlag) {
      values[arg] = true
      i += 1
      continue
    }
    const multiFlag = spec.multi?.includes(arg)
    if (multiFlag) {
      const items = []
      i += 1
      while (i < args.length && !args[i].startsWith("-")) {
        items.push(args[i])
        i += 1
      }
      if (items.length === 0) {
        throw new CliError(`Expected at least one value after ${arg}.`)
      }
      values[arg] = (values[arg] ?? []).concat(items)
      continue
    }
    const singleFlag = spec.strings?.includes(arg)
    if (singleFlag) {
      if (i + 1 >= args.length) {
        throw new CliError(`Missing value after ${arg}.`)
      }
      values[arg] = args[i + 1]
      i += 2
      continue
    }
    throw new CliError(`Unknown option: ${arg}`)
  }
  return { values, positionals }
}

function resolveRepoDirWithDeps(dirArg, deps, requireExists = true) {
  return resolveAllowedRepoDir(dirArg, deps.repoRoot, {
    existsSync: deps.fs.existsSync,
    statSync: deps.fs.statSync,
    realpathSync: deps.fs.realpathSync ?? fs.realpathSync,
    requireExists,
    ...deps.pathOpts,
  })
}

function handleStatus(args, deps) {
  const { values, positionals } = parseFlagArgs(args, { strings: ["--dir"] })
  if (positionals.length > 0) {
    throw new CliError(`Unexpected positional argument(s) for status.`)
  }
  const dir = resolveRepoDirWithDeps(values["--dir"], deps, true)
  verifyForkOriginRemote(dir, deps)
  const branch = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  const statusOut = runGitCapture(dir, ["status", "--porcelain"], deps)
  const clean = statusOut.trim().length === 0
  let identOk = false
  let author = null
  let committer = null
  let identError = null
  try {
    const idents = verifyGitIdentity(dir, deps)
    identOk = true
    author = idents.author
    committer = idents.committer
  } catch (err) {
    identError = err.message
  }
  const wtRaw = runGitCapture(dir, ["worktree", "list", "--porcelain"], deps)
  return {
    dir,
    branch,
    clean,
    identOk,
    author,
    committer,
    identError,
    worktrees: parseWorktreeList(wtRaw),
  }
}

function handleBranch(args, deps) {
  const { positionals } = parseFlagArgs(args, {})
  if (positionals.length !== 1) {
    throw new CliError("Usage: branch <branch>")
  }
  const branch = validateTopicBranch(positionals[0])
  const dir = resolveRepoDirWithDeps(undefined, deps, true)
  verifyForkOriginRemote(dir, deps)
  const statusOut = runGitCapture(dir, ["status", "--porcelain"], deps)
  if (statusOut.trim().length > 0) {
    throw new CliError(
      `Refusing to create branch: main repository has uncommitted changes.`
    )
  }
  const current = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  if (current !== FORK_BASE_BRANCH) {
    throw new CliError(
      `Main repository must be on '${FORK_BASE_BRANCH}' before creating a branch (found '${current}').`
    )
  }
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  runGitInherit(dir, ["fetch", "origin", FORK_BASE_BRANCH], { ...deps, token })
  runGitInherit(
    dir,
    ["checkout", "-b", branch, `origin/${FORK_BASE_BRANCH}`],
    deps
  )
  return { ok: true, dir, branch, base: `origin/${FORK_BASE_BRANCH}` }
}

function handleWorktreeAdd(args, deps) {
  const { positionals } = parseFlagArgs(args, {})
  if (positionals.length !== 2) {
    throw new CliError("Usage: worktree-add <topic> <branch>")
  }
  const topic = validateWorktreeTopic(positionals[0])
  const branch = validateTopicBranch(positionals[1])
  const repoDir = resolveRepoDirWithDeps(undefined, deps, true)
  verifyForkOriginRemote(repoDir, deps)
  const relWtDir = path.join("..", "codeg-wt", topic)
  const targetDir = resolveRepoDirWithDeps(relWtDir, deps, false)
  if (deps.fs.existsSync(targetDir)) {
    throw new CliError(`Worktree target already exists: ${targetDir}`)
  }
  deps.fs.mkdirSync(path.dirname(targetDir), { recursive: true })
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  runGitInherit(repoDir, ["fetch", "origin", FORK_BASE_BRANCH], {
    ...deps,
    token,
  })
  runGitInherit(
    repoDir,
    ["worktree", "add", targetDir, "-b", branch, `origin/${FORK_BASE_BRANCH}`],
    deps
  )
  return { ok: true, topic, branch, dir: targetDir }
}

function handleCommit(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    strings: ["--message", "--message-file", "--dir"],
    booleans: ["--all-modified"],
    multi: ["--files"],
  })
  if (positionals.length > 0) {
    throw new CliError(`Unexpected positional argument(s) for commit.`)
  }
  const hasMsg = typeof values["--message"] === "string"
  const hasMsgFile = typeof values["--message-file"] === "string"
  if (hasMsg === hasMsgFile) {
    throw new CliError(
      "Specify exactly one of --message <msg> or --message-file <path>."
    )
  }
  const hasAllModified = Boolean(values["--all-modified"])
  const hasFiles = Array.isArray(values["--files"])
  if (hasAllModified === hasFiles) {
    throw new CliError(
      "Specify exactly one of --all-modified or --files <path...>."
    )
  }

  const dir = resolveRepoDirWithDeps(values["--dir"], deps, true)
  verifyForkOriginRemote(dir, deps)
  const branch = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  validateTopicBranch(branch)
  verifyGitIdentity(dir, deps)

  let commitMessage = values["--message"]
  let msgFileAbs = null
  if (hasMsgFile) {
    msgFileAbs = path.resolve(dir, values["--message-file"])
    commitMessage = validateTextInputFile(msgFileAbs, deps.fs)
  }
  if (!commitMessage || !commitMessage.trim()) {
    throw new CliError("Commit message must not be empty.")
  }

  if (hasFiles) {
    const cleanFiles = validateStagedRelativePaths(values["--files"])
    runGitInherit(dir, ["add", "--", ...cleanFiles], deps)
  } else {
    const unstagedRaw = runGitCapture(dir, ["diff", "--name-only"], deps)
    const cachedBeforeRaw = runGitCapture(
      dir,
      ["diff", "--cached", "--name-only"],
      deps
    )
    const candidates = Array.from(
      new Set(
        [...unstagedRaw.split(/\r?\n/), ...cachedBeforeRaw.split(/\r?\n/)]
          .map((line) => line.trim())
          .filter(Boolean)
      )
    )
    if (candidates.length > 0) {
      validateStagedRelativePaths(candidates)
    }
    runGitInherit(dir, ["add", "-u"], deps)
  }

  const stagedRaw = runGitCapture(
    dir,
    ["diff", "--cached", "--name-only"],
    deps
  )
  const stagedFiles = stagedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (stagedFiles.length === 0) {
    throw new CliError("No staged changes to commit.")
  }
  validateStagedRelativePaths(stagedFiles)

  if (hasMsgFile) {
    runGitInherit(dir, ["commit", "--file", msgFileAbs], deps)
  } else {
    runGitInherit(dir, ["commit", "-m", commitMessage], deps)
  }

  const headSha = runGitCapture(dir, ["rev-parse", "HEAD"], deps).trim()
  return { ok: true, dir, branch, headSha, committedFiles: stagedFiles }
}

function handlePush(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    strings: ["--dir"],
    booleans: ["--allow-upstream-history"],
  })
  if (positionals.length > 1) {
    throw new CliError(
      "Usage: push [--dir <dir>] [--allow-upstream-history] [branch]"
    )
  }
  const dir = resolveRepoDirWithDeps(values["--dir"], deps, true)
  verifyForkOriginRemote(dir, deps)
  const currentBranch = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  validateTopicBranch(currentBranch)
  if (positionals[0] && positionals[0] !== currentBranch) {
    throw new CliError(
      `Requested branch '${positionals[0]}' does not match checked-out branch '${currentBranch}'.`
    )
  }
  verifyGitIdentity(dir, deps)
  if (!values["--allow-upstream-history"]) {
    verifySyncBranchFlattened(dir, currentBranch, deps)
  }
  verifyCommitHistoryNoreply(dir, deps)
  verifyCommitMessagesNoUpstreamRefs(dir, deps)

  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  runGitInherit(
    dir,
    ["push", "-u", "origin", `HEAD:refs/heads/${currentBranch}`],
    { ...deps, token }
  )
  const headSha = runGitCapture(dir, ["rev-parse", "HEAD"], deps).trim()
  return { ok: true, dir, branch: currentBranch, headSha }
}

function handleCreate(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    strings: ["--title", "--body-file", "--head", "--dir"],
    booleans: ["--draft", "--ready"],
  })
  if (positionals.length > 0) {
    throw new CliError("Unexpected positional argument(s) for create.")
  }
  if (values["--draft"] && values["--ready"]) {
    throw new CliError("Specify at most one of --draft or --ready.")
  }
  const title =
    typeof values["--title"] === "string" ? values["--title"].trim() : ""
  if (!title) {
    throw new CliError("Missing required --title <title>.")
  }
  if (
    typeof values["--body-file"] !== "string" ||
    !values["--body-file"].trim()
  ) {
    throw new CliError("Missing required --body-file <path>.")
  }

  const dir = resolveRepoDirWithDeps(values["--dir"], deps, true)
  verifyForkOriginRemote(dir, deps)
  const bodyFileAbs = path.resolve(dir, values["--body-file"])
  validateTextInputFile(bodyFileAbs, deps.fs)

  const currentBranch = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  const headBranch = values["--head"] ? values["--head"] : currentBranch
  validateTopicBranch(headBranch)

  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const ghArgs = [
    "pr",
    "create",
    "--repo",
    FORK_FULL_REPO,
    "--base",
    FORK_BASE_BRANCH,
    "--head",
    headBranch,
    "--title",
    title,
    "--body-file",
    bodyFileAbs,
  ]
  const draft = Boolean(values["--draft"])
  if (draft) {
    ghArgs.push("--draft")
  }
  const out = runGhCapture(ghArgs, ctx).trim()
  const prMatch = out.match(/\/pull\/(\d+)\b/)
  const viewed = runGhJson(
    [
      "pr",
      "view",
      prMatch ? prMatch[1] : headBranch,
      "--repo",
      FORK_FULL_REPO,
      "--json",
      "number,url,isDraft,headRefName,baseRefName",
    ],
    ctx
  )
  return {
    pr: viewed.number ?? (prMatch ? Number(prMatch[1]) : null),
    url: viewed.url ?? out,
    draft: Boolean(viewed.isDraft ?? draft),
    head: viewed.headRefName ?? headBranch,
    base: viewed.baseRefName ?? FORK_BASE_BRANCH,
  }
}

function handlePoll(args, deps) {
  const { positionals } = parseFlagArgs(args, {})
  if (positionals.length !== 1) {
    throw new CliError("Usage: poll <pr>")
  }
  const prNumber = parsePrNumber(positionals[0])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const { report } = pollPrSnapshot(prNumber, { ...deps, token })
  return report
}

function handleReview(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    booleans: ["--force"],
  })
  if (positionals.length !== 1) {
    throw new CliError("Usage: review <pr> [--force]")
  }
  const prNumber = parsePrNumber(positionals[0])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const pr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    ctx
  )
  if (pr.state !== "open" || pr.base?.ref !== FORK_BASE_BRANCH) {
    throw new CliError(
      `Refusing review comment: PR #${prNumber} must be open targeting '${FORK_BASE_BRANCH}'.`
    )
  }
  const headSha = pr.head?.sha ?? null
  const files = reviewPolicyFiles(pr, prNumber, ctx)
  const comments = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/issues/${prNumber}/comments`,
    ctx
  )
  const reviews = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/reviews`,
    ctx
  )
  const reviewComments = ghPaginateArray(
    `repos/${FORK_FULL_REPO}/pulls/${prNumber}/comments`,
    ctx
  )
  const reviewPolicy = classifyPrReviewPolicy(pr, files)
  const codexRounds = summarizeCodexReviewRounds({
    comments,
    reviews,
    reviewComments,
    reviewThreads: [],
  })
  if (!values["--force"]) {
    if (!reviewPolicy.codexRequired) {
      return {
        pr: prNumber,
        skipped: true,
        exempt: true,
        reason: reviewPolicy.reason,
        reviewPolicy,
        message: `PR #${prNumber} is exempt from Codex cloud review (${reviewPolicy.reason}); merge once Fork CI passes (or pass --force to review anyway).`,
      }
    }
    if (pr.draft === true) {
      throw new CliError(
        `Refusing @codex review: PR #${prNumber} is still in Draft. Run 'ready ${prNumber}' and wait for Fork CI to pass before spending Codex review credits (use --force to override).`
      )
    }
    if (headSha) {
      const checkRuns = ghPaginateEnvelope(
        `repos/${FORK_FULL_REPO}/commits/${headSha}/check-runs`,
        "check_runs",
        ctx
      )
      const workflowRuns = ghPaginateEnvelope(
        `repos/${FORK_FULL_REPO}/actions/runs?head_sha=${headSha}`,
        "workflow_runs",
        ctx
      )
      const checksSummary = summarizeCheckRuns(checkRuns)
      const hasPendingWorkflowRuns = workflowRuns.some(
        (r) => r?.status !== "completed"
      )
      if (
        !checksSummary.allRequiredChecksPassed ||
        checksSummary.hasPendingCheckRuns ||
        hasPendingWorkflowRuns ||
        checksSummary.failedCheckRuns.length > 0
      ) {
        const ciDetails = []
        if (checksSummary.hasPendingCheckRuns || hasPendingWorkflowRuns) {
          ciDetails.push("pending checks/workflows")
        }
        for (const reqCheck of checksSummary.requiredChecks) {
          if (!reqCheck.ok) {
            ciDetails.push(
              `${reqCheck.name}: ${reqCheck.status}/${reqCheck.conclusion ?? "none"}`
            )
          }
        }
        const requiredNames = new Set(REQUIRED_CHECKS)
        for (const failed of checksSummary.failedCheckRuns) {
          if (!requiredNames.has(failed.name)) {
            ciDetails.push(`${failed.name}: ${failed.conclusion}`)
          }
        }
        throw new CliError(
          `Refusing @codex review: Fork CI must pass cleanly on head ${headSha} before spending Codex review credits (${ciDetails.join("; ")}). Wait for CI or fix failures first (use --force to override).`
        )
      }
    }
    const securityReview = extractLatestCodexState(comments)?.security_review
    const secBlocked = isSecurityReviewBlocked(securityReview, headSha)
    if (
      reviewPolicy.maxCodexRounds > 0 &&
      codexRounds.completedRounds >= reviewPolicy.maxCodexRounds &&
      !codexRounds.latestReviewHasHighSeverity &&
      !secBlocked
    ) {
      throw new CliError(
        `Refusing Codex review round ${codexRounds.completedRounds + 1}: PR #${prNumber} already completed ${codexRounds.completedRounds}/${reviewPolicy.maxCodexRounds} round(s) with no P0/P1 findings in the latest review. Resolve remaining threads and run 'merge ${prNumber}' once CI passes (or pass --force only if explicitly instructed).`
      )
    }
    const commits = ghPaginateArray(
      `repos/${FORK_FULL_REPO}/pulls/${prNumber}/commits`,
      ctx
    )
    const headCommit =
      commits.find((c) => c?.sha === headSha) ??
      commits[commits.length - 1] ??
      null
    const headCommitDate = headCommit?.commit?.committer?.date ?? null
    const existing = findExistingCodexReviewTrigger(
      headSha,
      comments,
      headCommitDate
    )
    if (existing.blocked) {
      if (existing.reason === "running") {
        throw new CliError(
          `Refusing duplicate @codex review: Codex review is already running for head ${existing.headSha}. Poll with backoff instead of re-requesting (use --force only if explicitly instructed).`
        )
      }
      if (existing.reason === "completed") {
        throw new CliError(
          `Refusing duplicate @codex review: Codex review already completed for head ${existing.headSha} (has_unresolved_findings=${existing.hasUnresolvedFindings}). Poll with 'poll ${prNumber}' instead of re-requesting (use --force only if explicitly instructed).`
        )
      }
      throw new CliError(
        `Refusing duplicate @codex review: already requested for head ${existing.headSha ?? "unknown"} (comment ${existing.commentId ?? "unknown"} at ${existing.createdAt ?? "unknown"}). Codex may be queued; poll with backoff instead of re-requesting (use --force only if explicitly instructed).`
      )
    }
  }
  const commentBody = headSha
    ? `@codex review\n<!-- fork-pr-review-request:v1 ${headSha} -->`
    : "@codex review"
  const res = runGhJson(
    [
      "api",
      `repos/${FORK_FULL_REPO}/issues/${prNumber}/comments`,
      "-X",
      "POST",
      "-f",
      `body=${commentBody}`,
    ],
    ctx
  )
  return {
    pr: prNumber,
    commentId: res.id ?? null,
    url: res.html_url ?? null,
    createdAt: res.created_at ?? null,
    reviewPolicy,
    round: codexRounds.completedRounds + 1,
  }
}

function handleResolve(args, deps) {
  const { values, positionals } = parseFlagArgs(args, { booleans: ["--all"] })
  if (positionals.length < 1) {
    throw new CliError("Usage: resolve <pr> (--all | <threadId...>)")
  }
  const prNumber = parsePrNumber(positionals[0])
  const explicitIds = positionals.slice(1)
  if (Boolean(values["--all"]) === explicitIds.length > 0) {
    throw new CliError(
      "Specify either --all or one or more <threadId> arguments."
    )
  }
  for (const id of explicitIds) {
    validateThreadId(id)
  }

  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const pr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    ctx
  )
  if (pr.state !== "open" || pr.base?.ref !== FORK_BASE_BRANCH) {
    throw new CliError(
      `Refusing thread resolution: PR #${prNumber} must be open targeting '${FORK_BASE_BRANCH}'.`
    )
  }
  const gql = fetchGraphqlPrData(prNumber, ctx)
  const threadById = new Map(gql.reviewThreads.map((t) => [t.id, t]))

  let targetIds
  if (values["--all"]) {
    targetIds = gql.reviewThreads.filter((t) => !t.isResolved).map((t) => t.id)
  } else {
    for (const id of explicitIds) {
      if (!threadById.has(id)) {
        throw new CliError(
          `Review thread '${id}' does not belong to PR #${prNumber}.`
        )
      }
    }
    targetIds = explicitIds
  }

  const resolved = []
  const alreadyResolved = []
  for (const id of targetIds) {
    const thread = threadById.get(id)
    if (thread?.isResolved) {
      alreadyResolved.push(id)
      continue
    }
    runGhJson(
      [
        "api",
        "graphql",
        "-f",
        `query=${GRAPHQL_RESOLVE_THREAD_MUTATION}`,
        "-F",
        `id=${id}`,
      ],
      ctx
    )
    resolved.push(id)
  }
  return { pr: prNumber, resolved, alreadyResolved }
}

function handleReady(args, deps) {
  const { positionals } = parseFlagArgs(args, {
    booleans: ["--skip-review-check"],
  })
  if (positionals.length !== 1) {
    throw new CliError("Usage: ready <pr>")
  }
  const prNumber = parsePrNumber(positionals[0])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const { snapshot, report } = pollPrSnapshot(prNumber, ctx)
  const gate = report.gate
  if (!gate.isOpen || !gate.baseOk) {
    throw new CliError(
      `Cannot mark PR #${prNumber} ready: ${gate.blockers.join(" ")}`
    )
  }
  if (!gate.isDraft) {
    return { pr: prNumber, alreadyReady: true, headSha: snapshot.headSha, gate }
  }
  runGhCapture(["pr", "ready", String(prNumber), "--repo", FORK_FULL_REPO], ctx)
  return {
    pr: prNumber,
    alreadyReady: false,
    markedReady: true,
    headSha: snapshot.headSha,
  }
}

function handleDraft(args, deps) {
  const { positionals } = parseFlagArgs(args, {})
  if (positionals.length !== 1) {
    throw new CliError("Usage: draft <pr>")
  }
  const prNumber = parsePrNumber(positionals[0])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const pr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    ctx
  )
  if (pr.state !== "open" || pr.base?.ref !== FORK_BASE_BRANCH) {
    throw new CliError(
      `Cannot convert PR #${prNumber} to Draft: must be open targeting '${FORK_BASE_BRANCH}'.`
    )
  }
  if (pr.draft === true) {
    return { pr: prNumber, alreadyDraft: true }
  }
  runGhCapture(
    ["pr", "ready", "--undo", String(prNumber), "--repo", FORK_FULL_REPO],
    ctx
  )
  return { pr: prNumber, alreadyDraft: false, convertedToDraft: true }
}

function handleRerunFailed(args, deps) {
  const { positionals } = parseFlagArgs(args, {})
  if (positionals.length !== 1) {
    throw new CliError("Usage: rerun-failed <pr>")
  }
  const prNumber = parsePrNumber(positionals[0])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const pr = runGhJson(
    ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
    ctx
  )
  if (pr.state !== "open" || pr.draft || pr.base?.ref !== FORK_BASE_BRANCH) {
    throw new CliError(
      `Refusing rerun-failed: PR #${prNumber} must be open, non-draft, and target '${FORK_BASE_BRANCH}'.`
    )
  }
  const runs = ghPaginateEnvelope(
    `repos/${FORK_FULL_REPO}/actions/runs?head_sha=${pr.head.sha}`,
    "workflow_runs",
    ctx
  )
  const latestByWorkflow = new Map()
  for (const run of runs) {
    const key = run.workflow_id ?? run.name ?? String(run.id)
    const existing = latestByWorkflow.get(key)
    const runId = typeof run.id === "number" ? run.id : null
    const existingId = typeof existing?.id === "number" ? existing.id : null
    if (
      !existing ||
      runId === null ||
      existingId === null ||
      runId >= existingId
    ) {
      latestByWorkflow.set(key, run)
    }
  }
  const failedRuns = Array.from(latestByWorkflow.values()).filter(
    (r) =>
      r.status === "completed" &&
      ["failure", "timed_out", "startup_failure", "cancelled"].includes(
        r.conclusion
      )
  )
  if (failedRuns.length === 0) {
    throw new CliError(
      `No failed workflow runs found for PR #${prNumber} head ${pr.head.sha}.`
    )
  }
  const rerunIds = []
  for (const run of failedRuns) {
    runGhCapture(
      ["run", "rerun", String(run.id), "--failed", "--repo", FORK_FULL_REPO],
      ctx
    )
    rerunIds.push(run.id)
  }
  return { pr: prNumber, headSha: pr.head.sha, rerunIds }
}

function handleMerge(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    booleans: ["--skip-review-check"],
  })
  if (positionals.length !== 1) {
    throw new CliError("Usage: merge <pr> [--skip-review-check]")
  }
  const prNumber = parsePrNumber(positionals[0])
  const skipReviewCheck = Boolean(values["--skip-review-check"])
  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  const { snapshot, report } = pollPrSnapshot(prNumber, ctx)
  const gate = report.gate
  if (skipReviewCheck) {
    if (!gate.readyToMergeWithoutCodex) {
      const nonCodexBlockers = []
      if (!gate.isOpen) {
        nonCodexBlockers.push(`PR is not open (state=${report.pr.state}).`)
      }
      if (!gate.baseOk) {
        nonCodexBlockers.push(
          `Base branch is '${report.pr.baseRef ?? "unknown"}', expected '${FORK_BASE_BRANCH}'.`
        )
      }
      if (gate.isDraft) {
        nonCodexBlockers.push("PR is still in Draft status.")
      }
      if (!snapshot.headSha) {
        nonCodexBlockers.push("PR head commit SHA is missing.")
      }
      if (gate.unresolvedThreadCount > 0) {
        nonCodexBlockers.push(
          `${gate.unresolvedThreadCount} unresolved review thread(s) remain.`
        )
      }
      if (gate.hasPendingCheckRuns) {
        nonCodexBlockers.push("One or more check runs are still pending.")
      }
      if (gate.hasPendingWorkflowRuns) {
        nonCodexBlockers.push(
          "One or more workflow runs on head commit are still pending."
        )
      }
      for (const reqCheck of gate.requiredChecks) {
        if (!reqCheck.ok) {
          nonCodexBlockers.push(
            `Required check '${reqCheck.name}' not passed (status=${reqCheck.status}, conclusion=${reqCheck.conclusion}).`
          )
        }
      }
      const requiredNames = new Set(REQUIRED_CHECKS)
      for (const failed of gate.failedCheckRuns) {
        if (!requiredNames.has(failed.name)) {
          nonCodexBlockers.push(
            `Check run '${failed.name}' finished with conclusion '${failed.conclusion}'.`
          )
        }
      }
      if (
        gate.mergeable === "CONFLICTING" ||
        snapshot.pr?.mergeable === false
      ) {
        nonCodexBlockers.push("PR has merge conflicts.")
      }
      throw new CliError(
        `Refusing to merge PR #${prNumber} (--skip-review-check):\n- ${nonCodexBlockers.join("\n- ")}`
      )
    }
  } else if (!gate.readyToMerge) {
    throw new CliError(
      `Refusing to merge PR #${prNumber}:\n- ${gate.blockers.join("\n- ")}`
    )
  }
  const { subject, body } = buildSquashCommitMessage(snapshot.pr)
  const msgViolations = findUpstreamCrossRefViolations(`${subject}\n${body}`)
  if (msgViolations.length > 0) {
    throw new CliError(
      `Refusing to merge PR #${prNumber}: squash commit message contains upstream issue/PR cross-reference(s) (${msgViolations.join(", ")}). Remove them from the PR title/body before merging.`
    )
  }
  runGhCapture(
    [
      "pr",
      "merge",
      String(prNumber),
      "--repo",
      FORK_FULL_REPO,
      "--squash",
      "--delete-branch",
      "--subject",
      subject,
      "--body",
      body,
      "--match-head-commit",
      snapshot.headSha,
    ],
    ctx
  )
  return skipReviewCheck
    ? {
        pr: prNumber,
        merged: true,
        headSha: snapshot.headSha,
        skippedReviewCheck: true,
      }
    : { pr: prNumber, merged: true, headSha: snapshot.headSha }
}

function handleSync(args, deps) {
  const { values, positionals } = parseFlagArgs(args, {
    strings: ["--remove-worktree", "--delete-branch", "--pr"],
  })
  if (positionals.length > 0) {
    throw new CliError("Unexpected positional argument(s) for sync.")
  }

  const removeTopic = values["--remove-worktree"]
    ? validateWorktreeTopic(values["--remove-worktree"])
    : null
  const deleteBranch = values["--delete-branch"]
    ? validateTopicBranch(values["--delete-branch"])
    : null
  const prNumber = values["--pr"] ? parsePrNumber(values["--pr"]) : null

  const dir = resolveRepoDirWithDeps(undefined, deps, true)
  verifyForkOriginRemote(dir, deps)
  const statusOut = runGitCapture(dir, ["status", "--porcelain"], deps)
  if (statusOut.trim().length > 0) {
    throw new CliError(
      "Refusing sync: main repository has uncommitted changes."
    )
  }

  const currentBranch = runGitCapture(
    dir,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    deps
  ).trim()
  if (currentBranch !== FORK_BASE_BRANCH) {
    validateTopicBranch(currentBranch)
    runGitInherit(dir, ["checkout", FORK_BASE_BRANCH], deps)
  }

  const token = deps.resolveToken(FORK_GH_USER, {
    env: deps.env,
    execFile: deps.execFile,
  })
  const ctx = { ...deps, token }
  runGitInherit(dir, ["pull", "--ff-only", "origin", FORK_BASE_BRANCH], ctx)

  let removedWorktree = null
  if (removeTopic) {
    const wtDir = resolveRepoDirWithDeps(
      path.join("..", "codeg-wt", removeTopic),
      { ...deps, repoRoot: dir },
      true
    )
    runGitInherit(dir, ["worktree", "remove", wtDir], deps)
    removedWorktree = wtDir
  }

  let deletedBranch = null
  if (deleteBranch) {
    let branchExists = true
    try {
      runGitCapture(
        dir,
        ["show-ref", "--verify", "--quiet", `refs/heads/${deleteBranch}`],
        deps
      )
    } catch {
      branchExists = false
    }

    if (branchExists) {
      const localSha = runGitCapture(
        dir,
        ["rev-parse", `refs/heads/${deleteBranch}`],
        deps
      ).trim()
      try {
        runGitInherit(dir, ["branch", "-d", deleteBranch], deps)
        deletedBranch = { branch: deleteBranch, mode: "-d" }
      } catch (err) {
        if (!prNumber) {
          throw new CliError(
            `git branch -d '${deleteBranch}' failed; re-run with --pr <number> to verify squash-merge before -D (${err.message})`
          )
        }
        const pr = runGhJson(
          ["api", `repos/${FORK_FULL_REPO}/pulls/${prNumber}`],
          ctx
        )
        const mergeVerified =
          Boolean(pr.merged_at) &&
          pr.base?.ref === FORK_BASE_BRANCH &&
          pr.head?.ref === deleteBranch &&
          pr.head?.sha === localSha
        if (!mergeVerified) {
          throw new CliError(
            `Refusing branch -D '${deleteBranch}': PR #${prNumber} does not match merged head ${localSha}.`
          )
        }
        runGitInherit(dir, ["branch", "-D", deleteBranch], deps)
        deletedBranch = { branch: deleteBranch, mode: "-D", pr: prNumber }
      }
    }
  }

  return {
    ok: true,
    dir,
    branch: FORK_BASE_BRANCH,
    removedWorktree,
    deletedBranch,
  }
}

export function runForkPrWorkflow(argv, injected = {}) {
  const fsImpl = injected.fs ?? fs
  const deps = {
    repoRoot:
      injected.repoRoot ??
      resolveDefaultRepoRoot({
        cwd: process.cwd(),
        existsSync: fsImpl.existsSync,
      }),
    env: injected.env ?? process.env,
    execFile: injected.execFile ?? defaultExecCapture,
    spawn: injected.spawn ?? defaultSpawnInherit,
    fs: fsImpl,
    pathOpts: injected.pathOpts ?? {},
    resolveToken: injected.resolveToken ?? resolveWorkflowToken,
    stdout: injected.stdout ?? process.stdout,
    stderr: injected.stderr ?? process.stderr,
  }

  if (!Array.isArray(argv) || argv.length === 0) {
    throw new CliError(`Missing subcommand.\n${formatUsage()}`)
  }

  const [subcommand, ...rest] = argv
  if (subcommand === "-h" || subcommand === "--help") {
    deps.stdout.write(`${formatUsage()}\n`)
    return 0
  }

  const handlers = {
    status: handleStatus,
    branch: handleBranch,
    "worktree-add": handleWorktreeAdd,
    commit: handleCommit,
    push: handlePush,
    create: handleCreate,
    poll: handlePoll,
    review: handleReview,
    resolve: handleResolve,
    ready: handleReady,
    draft: handleDraft,
    "rerun-failed": handleRerunFailed,
    merge: handleMerge,
    sync: handleSync,
  }

  const handler = handlers[subcommand]
  if (!handler) {
    throw new CliError(`Unknown subcommand '${subcommand}'.\n${formatUsage()}`)
  }
  if (rest.includes("-h") || rest.includes("--help")) {
    deps.stdout.write(`${formatUsage()}\n`)
    return 0
  }

  const result = handler(rest, deps)
  deps.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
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
    process.exitCode = runForkPrWorkflow(process.argv.slice(2))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`${msg}\n`)
    process.exitCode = err instanceof CliError ? 2 : 1
  }
}
