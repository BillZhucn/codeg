import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..")

export const ANTIGRAVITY_PLATFORMS = [
  {
    platform: "darwin-aarch64",
    asset: "agy_cli_mac_arm64.tar.gz",
    exeName: "antigravity",
  },
  {
    platform: "darwin-x86_64",
    asset: "agy_cli_mac_x64.tar.gz",
    exeName: "antigravity",
  },
  {
    platform: "linux-aarch64",
    asset: "agy_cli_linux_arm64.tar.gz",
    exeName: "antigravity",
  },
  {
    platform: "linux-x86_64",
    asset: "agy_cli_linux_x64.tar.gz",
    exeName: "antigravity",
  },
  {
    platform: "windows-aarch64",
    asset: "agy_cli_windows_arm64.zip",
    exeName: "antigravity.exe",
  },
  {
    platform: "windows-x86_64",
    asset: "agy_cli_windows_x64.zip",
    exeName: "antigravity.exe",
  },
]

export const AGENT_METADATA = {
  antigravity: {
    id: "antigravity",
    displayName: "Google Antigravity",
    kind: "binary",
    githubRepo: "google-antigravity/antigravity-cli",
    registryArm: "AgentType::Antigravity",
  },
  codex: {
    id: "codex",
    displayName: "Codex ACP",
    kind: "npx",
    npmPackage: "@agentclientprotocol/codex-acp",
    binName: "codex-acp",
    githubRepo: "agentclientprotocol/codex-acp",
    nestedDep: "@openai/codex",
    registryArm: "AgentType::Codex",
  },
  claude: {
    id: "claude",
    displayName: "Claude Agent ACP",
    kind: "npx",
    npmPackage: "@agentclientprotocol/claude-agent-acp",
    binName: "claude-agent-acp",
    githubRepo: "agentclientprotocol/claude-agent-acp",
    nestedDep: "@anthropic-ai/claude-agent-sdk",
    registryArm: "AgentType::ClaudeCode",
  },
}

const VALID_AGENTS = Object.keys(AGENT_METADATA)
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const STABLE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/
const HTTP_TIMEOUT_MS = 20_000

const AGY_CATALOG =
  "src-tauri/crates/codeg-core/src/agents/catalog/data/antigravity.json"
const REGISTRY_REL_PATH = "src-tauri/crates/codeg-core/src/acp/registry.rs"
const LATEST_RELEASE_REL_PATH =
  "src-tauri/crates/codeg-acp/src/acp/latest_release.rs"
const PREFLIGHT_REL_PATH = "src-tauri/crates/codeg-acp/src/acp/preflight.rs"

function readUtf8NoBom(absPath) {
  const buf = fs.readFileSync(absPath)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`UTF-8 BOM detected in ${absPath}`)
  }
  return buf.toString("utf8")
}

function writeUtf8NoBom(absPath, text) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  fs.writeFileSync(absPath, text, "utf8")
}

function normalizeVersion(version) {
  if (typeof version !== "string") return ""
  return version.trim().replace(/^v/i, "")
}

export function isStableSemver(version) {
  return typeof version === "string" && STABLE_SEMVER_RE.test(version.trim())
}

export function compareSemver(a, b) {
  const matchA = typeof a === "string" ? a.trim().match(STABLE_SEMVER_RE) : null
  const matchB = typeof b === "string" ? b.trim().match(STABLE_SEMVER_RE) : null
  if (!matchA || !matchB) {
    throw new Error(`Invalid stable semver comparison: ${a} vs ${b}`)
  }
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(matchA[i]) - Number(matchB[i])
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

export function incrementPatchSemver(version, delta = 1) {
  const match =
    typeof version === "string" ? version.trim().match(STABLE_SEMVER_RE) : null
  if (!match) {
    throw new Error(`Invalid stable semver version: ${version}`)
  }
  if (!Number.isInteger(delta) || delta < 1) {
    throw new Error(`Invalid semver patch delta: ${delta}`)
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + delta}`
}

export function extractNodeFloor(enginesNode) {
  if (typeof enginesNode !== "string") return null
  const match = enginesNode.match(/>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  if (!match) return null
  const major = match[1]
  const minor = match[2] ?? "0"
  const patch = match[3] ?? "0"
  return `${major}.${minor}.${patch}`
}

export function extractCodexNestedVersion(depSpec) {
  if (typeof depSpec !== "string") return null
  const match = depSpec.trim().match(/^[\^~>=<\s]*(\d+\.\d+\.\d+)$/)
  return match ? match[1] : null
}

export function buildBumpBranchName(agent, version) {
  if (!VALID_AGENTS.includes(agent)) {
    throw new Error(`Unsupported agent: ${agent}`)
  }
  const clean = normalizeVersion(version).toLowerCase()
  if (!isStableSemver(clean)) {
    throw new Error(`Invalid release version for branch name: ${version}`)
  }
  return `fork/feat-acp-bump-${agent}-${clean}`
}

export function detectHostPlatform(
  platform = process.platform,
  arch = process.arch
) {
  if (platform === "darwin" && arch === "arm64") return "darwin-aarch64"
  if (platform === "darwin" && arch === "x64") return "darwin-x86_64"
  if (platform === "linux" && arch === "arm64") return "linux-aarch64"
  if (platform === "linux" && arch === "x64") return "linux-x86_64"
  if (platform === "win32" && arch === "arm64") return "windows-aarch64"
  if (platform === "win32" && arch === "x64") return "windows-x86_64"
  throw new Error(`Unsupported host platform: ${platform}-${arch}`)
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function extractNpxDistributionBlock(registryRsText, armMarker) {
  const armRe = new RegExp(
    `${escapeRegExp(armMarker)}\\s*=>\\s*AcpAgentMeta\\s*\\{[\\s\\S]*?distribution:\\s*AgentDistribution::Npx\\s*\\{([\\s\\S]*?)\\},`
  )
  const match = registryRsText.match(armRe)
  if (!match) {
    throw new Error(`Could not locate Npx distribution for ${armMarker}`)
  }
  const block = match[1]
  const versionMatch = block.match(/version:\s*"([^"]+)"/)
  const packageMatch = block.match(/package:\s*"([^"]+)"/)
  const nodeMatch = block.match(/node_required:\s*(?:Some\("([^"]+)"\)|None)/)
  if (!versionMatch || !packageMatch || !nodeMatch) {
    throw new Error(`Incomplete Npx distribution fields for ${armMarker}`)
  }
  return {
    version: versionMatch[1],
    package: packageMatch[1],
    nodeRequired: nodeMatch[1] ?? null,
  }
}

export function parsePinnedRegistry(registryRsText) {
  if (typeof registryRsText !== "string" || registryRsText.length === 0) {
    throw new Error("registry.rs text is empty")
  }

  const agyVerMatch = registryRsText.match(
    /const\s+ANTIGRAVITY_CLI_VERSION:\s*&str\s*=\s*"([^"]+)";/
  )
  if (!agyVerMatch) {
    throw new Error("Could not locate ANTIGRAVITY_CLI_VERSION in registry.rs")
  }

  const agyBlockMatch = registryRsText.match(
    /const\s+ANTIGRAVITY_PLATFORMS:\s*&\[PlatformBinary\]\s*=\s*&\[([\s\S]*?)\];/
  )
  if (!agyBlockMatch) {
    throw new Error("Could not locate ANTIGRAVITY_PLATFORMS in registry.rs")
  }
  const platforms = {}
  for (const spec of ANTIGRAVITY_PLATFORMS) {
    const entryRe = new RegExp(
      `PlatformBinary\\s*\\{\\s*platform:\\s*"${escapeRegExp(spec.platform)}",\\s*url:\\s*"([^"]+)",\\s*sha256:\\s*Some\\("([0-9a-fA-F]{64})"\\),?\\s*\\}`
    )
    const entryMatch = agyBlockMatch[1].match(entryRe)
    if (!entryMatch) {
      throw new Error(
        `Could not locate ANTIGRAVITY_PLATFORMS entry for ${spec.platform}`
      )
    }
    platforms[spec.platform] = {
      platform: spec.platform,
      url: entryMatch[1],
      sha256: entryMatch[2].toLowerCase(),
    }
  }

  // Since 0.61 the app runs both CLIs directly. Their compatibility
  // manifest, not an old bridge package, governs the managed copy.
  const codexNative =
    /AgentType::Codex => AcpAgentMeta \{[^}]*distribution: AgentDistribution::Native \{ cmd: "codex" \}/.test(
      registryRsText
    )
  const claudeNative =
    /AgentType::ClaudeCode => AcpAgentMeta \{[^}]*distribution: AgentDistribution::Native \{ cmd: "claude" \}/.test(
      registryRsText
    )
  if (codexNative || claudeNative) {
    if (!(codexNative && claudeNative))
      throw new Error("Incomplete native registry")
    return { antigravity: { version: agyVerMatch[1], platforms } }
  }
  const codexNestedMatch = registryRsText.match(
    /pub\s+const\s+CODEX_NESTED_VERSION_FALLBACK:\s*&str\s*=\s*"([^"]+)";/
  )
  if (!codexNestedMatch) {
    throw new Error(
      "Could not locate CODEX_NESTED_VERSION_FALLBACK in registry.rs"
    )
  }

  const codex = extractNpxDistributionBlock(registryRsText, "AgentType::Codex")
  const claude = extractNpxDistributionBlock(
    registryRsText,
    "AgentType::ClaudeCode"
  )

  return {
    antigravity: {
      version: agyVerMatch[1],
      platforms,
    },
    codex: {
      ...codex,
      nestedVersionFallback: codexNestedMatch[1],
    },
    claude,
  }
}

export function resolveTarCommand(
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync
) {
  if (platform === "win32") {
    const rawSystemRoot =
      env?.SystemRoot || env?.SYSTEMROOT || env?.windir || env?.WINDIR || ""
    const systemRoot =
      typeof rawSystemRoot === "string" && rawSystemRoot.trim().length > 0
        ? rawSystemRoot.trim()
        : "C:\\Windows"
    const systemTar = path.win32.join(systemRoot, "System32", "tar.exe")
    if (existsSync(systemTar)) {
      return systemTar
    }
    return "tar.exe"
  }
  return "tar"
}

function stripWinExtendedPrefix(p) {
  if (process.platform !== "win32" || typeof p !== "string") return p
  if (p.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${p.slice("\\\\?\\UNC\\".length)}`
  }
  if (p.startsWith("\\\\?\\")) {
    return p.slice("\\\\?\\".length)
  }
  return p
}

function canonicalizePath(absPath) {
  let current = stripWinExtendedPrefix(path.resolve(absPath))
  const tail = []
  while (true) {
    try {
      const real = stripWinExtendedPrefix(fs.realpathSync.native(current))
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        break
      }
      const parent = path.dirname(current)
      if (parent === current) {
        break
      }
      tail.push(path.basename(current))
      current = parent
    }
  }
  return stripWinExtendedPrefix(path.resolve(absPath))
}

export function assertInsideSandbox(targetPath, sandboxRoot, options = {}) {
  const { repoRoot = DEFAULT_REPO_ROOT, homeDir = os.homedir() } = options
  const resolvedRoot = stripWinExtendedPrefix(path.resolve(sandboxRoot))
  const resolvedTarget = stripWinExtendedPrefix(path.resolve(targetPath))
  const isWin = process.platform === "win32"
  const norm = (p) => (isWin ? p.toLowerCase() : p)

  const canonicalRoot = canonicalizePath(resolvedRoot)
  const canonicalTarget = canonicalizePath(resolvedTarget)
  const canonicalRepo = canonicalizePath(path.resolve(repoRoot))
  const canonicalHome = canonicalizePath(path.resolve(homeDir))

  const rootNorm = norm(canonicalRoot)
  const targetNorm = norm(canonicalTarget)
  const repoNorm = norm(canonicalRepo)
  const homeNorm = norm(canonicalHome)

  const rel = path.relative(rootNorm, targetNorm)
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel) ||
    (rel === "" && targetNorm !== rootNorm)
  ) {
    throw new Error(
      `Sandbox violation: ${resolvedTarget} is outside ${resolvedRoot}`
    )
  }
  if (targetNorm === repoNorm || targetNorm === homeNorm) {
    throw new Error(
      `Sandbox violation: ${resolvedTarget} must not be repo root or home dir`
    )
  }
  const forbiddenDirs = [
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".codex"),
    path.join(homeDir, ".claude"),
  ]
  for (const forbidden of forbiddenDirs) {
    const fNorm = norm(canonicalizePath(forbidden))
    if (targetNorm === fNorm || targetNorm.startsWith(`${fNorm}${path.sep}`)) {
      throw new Error(
        `Sandbox violation: ${resolvedTarget} overlaps production config ${forbidden}`
      )
    }
  }
  if (
    rootNorm === homeNorm ||
    rootNorm === repoNorm ||
    rootNorm.startsWith(`${repoNorm}${path.sep}`)
  ) {
    throw new Error(`Sandbox violation: sandbox root ${resolvedRoot} is unsafe`)
  }
  return resolvedTarget
}

function githubHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "codeg-acp-verifier/1.0",
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": "codeg-acp-verifier/1.0", ...headers },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`)
  }
  return res.json()
}

async function fetchBestEffortReleaseNotes(repo, version) {
  try {
    const tag = `v${normalizeVersion(version)}`
    const release = await fetchJson(
      `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
      githubHeaders()
    )
    return {
      url: release.html_url ?? null,
      publishedAt: release.published_at ?? null,
      body: typeof release.body === "string" ? release.body : "",
    }
  } catch {
    return { url: null, publishedAt: null, body: "" }
  }
}

export async function runCheck({
  agent = "all",
  repoRoot = DEFAULT_REPO_ROOT,
  fetchJsonFn = fetchJson,
  fetchNotesFn = fetchBestEffortReleaseNotes,
} = {}) {
  const registryPath = path.join(repoRoot, REGISTRY_REL_PATH)
  const pinned = parsePinnedRegistry(readUtf8NoBom(registryPath))
  const selected = agent === "all" ? Object.keys(pinned) : [agent]
  for (const name of selected) {
    if (!VALID_AGENTS.includes(name) || !Object.hasOwn(pinned, name)) {
      throw new Error(`Unsupported agent: ${name}`)
    }
  }

  const agents = {}
  for (const name of selected) {
    const meta = AGENT_METADATA[name]
    if (name === "antigravity") {
      const release = await fetchJsonFn(
        `https://api.github.com/repos/${meta.githubRepo}/releases/latest`,
        githubHeaders()
      )
      const latestVersion = normalizeVersion(release.tag_name)
      const pinnedVersion = pinned.antigravity.version
      const platforms = {}
      const missingAssets = []
      const assets = Array.isArray(release.assets) ? release.assets : []
      for (const spec of ANTIGRAVITY_PLATFORMS) {
        const asset = assets.find((item) => item.name === spec.asset)
        const digestRaw = typeof asset?.digest === "string" ? asset.digest : ""
        const digestMatch = digestRaw.match(/^sha256:([0-9a-fA-F]{64})$/)
        if (!asset?.browser_download_url || !digestMatch) {
          missingAssets.push(spec.asset)
          continue
        }
        platforms[spec.platform] = {
          platform: spec.platform,
          asset: spec.asset,
          url: asset.browser_download_url,
          sha256: digestMatch[1].toLowerCase(),
        }
      }
      const newer =
        isStableSemver(latestVersion) &&
        !release.draft &&
        !release.prerelease &&
        compareSemver(latestVersion, pinnedVersion) > 0
      agents.antigravity = {
        agent: "antigravity",
        displayName: meta.displayName,
        kind: meta.kind,
        pinnedVersion,
        latestVersion,
        publishedAt: release.published_at ?? null,
        releaseUrl: release.html_url ?? null,
        releaseNotes: typeof release.body === "string" ? release.body : "",
        updateAvailable: newer && missingAssets.length === 0,
        missingAssets,
        platforms,
        pinnedPlatforms: pinned.antigravity.platforms,
      }
      continue
    }

    const encodedPkg = meta.npmPackage.replace("/", "%2F")
    const npmData = await fetchJsonFn(
      `https://registry.npmjs.org/${encodedPkg}/latest`
    )
    const latestVersion = normalizeVersion(npmData.version)
    const pinnedInfo = pinned[name]
    const pinnedVersion = pinnedInfo.version
    const nodeFloor = extractNodeFloor(npmData.engines?.node)
    const nestedRaw = npmData.dependencies?.[meta.nestedDep] ?? null
    const nestedVersion = extractCodexNestedVersion(nestedRaw)
    const notes = await fetchNotesFn(meta.githubRepo, latestVersion)
    const newer =
      isStableSemver(latestVersion) &&
      compareSemver(latestVersion, pinnedVersion) > 0
    agents[name] = {
      agent: name,
      displayName: meta.displayName,
      kind: meta.kind,
      npmPackage: meta.npmPackage,
      pinnedVersion,
      latestVersion,
      pinnedNodeRequired: pinnedInfo.nodeRequired,
      nodeFloor,
      nestedDep: meta.nestedDep,
      nestedDepSpec: nestedRaw,
      nestedVersion,
      pinnedNestedVersionFallback:
        name === "codex" ? pinnedInfo.nestedVersionFallback : null,
      publishedAt: notes.publishedAt,
      releaseUrl: notes.url,
      releaseNotes: notes.body,
      updateAvailable: newer,
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    agents,
  }
}

export async function runMockMcpServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })
  const writeMsg = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`)
  }
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (msg.id === undefined || msg.id === null) {
      continue
    }
    if (msg.method === "initialize") {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "codeg-smoke-mcp", version: "1.0.0" },
        },
      })
    } else if (msg.method === "tools/list") {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "smoke_ping",
              description: "Returns pong for isolated ACP smoke verification.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      })
    } else if (msg.method === "tools/call") {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "pong" }],
          isError: false,
        },
      })
    } else if (msg.method === "ping") {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: {} })
    } else {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      })
    }
  }
}

function extractLatestUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== "user") continue
    if (typeof msg.content === "string") return msg.content
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("\n")
    }
  }
  return ""
}

function hasToolMessageSinceLastUser(messages) {
  if (!Array.isArray(messages)) return false
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role === "tool") return true
    if (msg?.role === "user") {
      if (
        Array.isArray(msg.content) &&
        msg.content.some((part) => part?.type === "tool_result")
      ) {
        return true
      }
      return false
    }
  }
  return false
}

function findReadFileToolName(tools) {
  if (!Array.isArray(tools)) return null
  for (const tool of tools) {
    const fnName = tool?.function?.name ?? tool?.name
    if (fnName === "read_file") return fnName
  }
  return null
}

function readHttpBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

export async function startMockLlmGateway({ helloFilePath } = {}) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET"
    const urlPath = (req.url ?? "/").split("?")[0]
    let status = 200

    try {
      if (method === "GET" && urlPath.endsWith("/models")) {
        const body = JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-5", object: "model", owned_by: "smoke" },
            { id: "gpt-5.4", object: "model", owned_by: "smoke" },
            { id: "claude-sonnet-4-6", object: "model", owned_by: "smoke" },
          ],
        })
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(body)
      } else if (method === "POST" && urlPath.endsWith("/chat/completions")) {
        const raw = await readHttpBody(req)
        const payload = raw ? JSON.parse(raw) : {}
        const model = payload.model || "gpt-5"
        const messages = payload.messages ?? []
        const latestUser = extractLatestUserText(messages)
        const sawToolResult = hasToolMessageSinceLastUser(messages)
        const readFileTool = findReadFileToolName(payload.tools)
        const shouldCallTool =
          latestUser.includes("SMOKE_TOOL_TEST") &&
          !sawToolResult &&
          Boolean(readFileTool) &&
          Boolean(helloFilePath)

        if (shouldCallTool) {
          const toolArgs = JSON.stringify({ Path: helloFilePath })
          if (payload.stream === false) {
            res.writeHead(200, { "Content-Type": "application/json" })
            res.end(
              JSON.stringify({
                id: "chatcmpl-smoke-tool",
                object: "chat.completion",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_smoke_read_1",
                          type: "function",
                          function: { name: readFileTool, arguments: toolArgs },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: {
                  prompt_tokens: 10,
                  completion_tokens: 5,
                  total_tokens: 15,
                },
              })
            )
          } else {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            })
            const chunk = {
              id: "chatcmpl-smoke-tool",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_smoke_read_1",
                        type: "function",
                        function: { name: readFileTool, arguments: toolArgs },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }
            const doneChunk = {
              id: "chatcmpl-smoke-tool",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            res.write(`data: ${JSON.stringify(doneChunk)}\n\n`)
            res.end("data: [DONE]\n\n")
          }
        } else {
          const replyText = sawToolResult ? "SMOKE_TOOL_OK" : "SMOKE_TEXT_OK"
          if (payload.stream === false) {
            res.writeHead(200, { "Content-Type": "application/json" })
            res.end(
              JSON.stringify({
                id: "chatcmpl-smoke-text",
                object: "chat.completion",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: replyText },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 10,
                  completion_tokens: 4,
                  total_tokens: 14,
                },
              })
            )
          } else {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            })
            const chunk = {
              id: "chatcmpl-smoke-text",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: replyText },
                  finish_reason: null,
                },
              ],
            }
            const doneChunk = {
              id: "chatcmpl-smoke-text",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            res.write(`data: ${JSON.stringify(doneChunk)}\n\n`)
            res.end("data: [DONE]\n\n")
          }
        }
      } else if (method === "POST" && urlPath.endsWith("/responses")) {
        const raw = await readHttpBody(req)
        const payload = raw ? JSON.parse(raw) : {}
        const model = payload.model || "gpt-5.4"
        const responseObj = {
          id: "resp_smoke_1",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "completed",
          model,
          output: [
            {
              id: "msg_smoke_1",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "SMOKE_TEXT_OK",
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            total_tokens: 14,
          },
        }
        if (payload.stream === false) {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify(responseObj))
        } else {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          })
          const emit = (event, data) => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          }
          const inProgress = {
            ...responseObj,
            status: "in_progress",
            output: [],
          }
          const item = {
            id: "msg_smoke_1",
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [],
          }
          const part = { type: "output_text", text: "", annotations: [] }
          emit("response.created", {
            type: "response.created",
            response: inProgress,
          })
          emit("response.in_progress", {
            type: "response.in_progress",
            response: inProgress,
          })
          emit("response.output_item.added", {
            type: "response.output_item.added",
            output_index: 0,
            item,
          })
          emit("response.content_part.added", {
            type: "response.content_part.added",
            item_id: "msg_smoke_1",
            output_index: 0,
            content_index: 0,
            part,
          })
          emit("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: "msg_smoke_1",
            output_index: 0,
            content_index: 0,
            delta: "SMOKE_TEXT_OK",
          })
          emit("response.output_text.done", {
            type: "response.output_text.done",
            item_id: "msg_smoke_1",
            output_index: 0,
            content_index: 0,
            text: "SMOKE_TEXT_OK",
          })
          emit("response.content_part.done", {
            type: "response.content_part.done",
            item_id: "msg_smoke_1",
            output_index: 0,
            content_index: 0,
            part: {
              type: "output_text",
              text: "SMOKE_TEXT_OK",
              annotations: [],
            },
          })
          emit("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: responseObj.output[0],
          })
          emit("response.completed", {
            type: "response.completed",
            response: responseObj,
          })
          res.end()
        }
      } else if (
        method === "POST" &&
        urlPath.endsWith("/messages/count_tokens")
      ) {
        await readHttpBody(req)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ input_tokens: 12 }))
      } else if (method === "POST" && urlPath.endsWith("/messages")) {
        const raw = await readHttpBody(req)
        const payload = raw ? JSON.parse(raw) : {}
        const model = payload.model || "claude-sonnet-4-6"
        if (payload.stream === false) {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              id: "msg_smoke_1",
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: "SMOKE_TEXT_OK" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 4 },
            })
          )
        } else {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          })
          const emit = (event, data) => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          }
          emit("message_start", {
            type: "message_start",
            message: {
              id: "msg_smoke_1",
              type: "message",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          })
          emit("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          })
          emit("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "SMOKE_TEXT_OK" },
          })
          emit("content_block_stop", { type: "content_block_stop", index: 0 })
          emit("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 4 },
          })
          emit("message_stop", { type: "message_stop" })
          res.end()
        }
      } else {
        status = 404
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({ error: `Unhandled path: ${method} ${urlPath}` })
        )
      }
    } catch (err) {
      status = 500
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: String(err?.message ?? err) }))
    } finally {
      requests.push({ method, url: urlPath, status })
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const addr = server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}`

  return {
    baseUrl,
    port: addr.port,
    requests,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export function buildCodegInitializeParams(agent) {
  if (agent === "antigravity") {
    return {
      protocolVersion: 1,
      clientInfo: { name: "codeg", version: "0.0.0-smoke", title: "Codeg" },
      clientCapabilities: {
        terminal: true,
        fs: { readTextFile: true, writeTextFile: true },
        elicitation: { form: {} },
      },
    }
  }
  if (agent === "codex") {
    return {
      protocolVersion: 1,
      clientCapabilities: {
        terminal: true,
        fs: { readTextFile: true, writeTextFile: true },
        elicitation: { form: {} },
        _meta: {
          jetbrains: {
            air: {
              version: 1,
              capabilities: [
                "sessionFailure",
                "asyncTasks",
                "recommendedValue",
                "diffPatch",
                "sessionRewind",
              ],
            },
          },
          terminal_output_delta: true,
        },
      },
    }
  }
  if (agent === "claude") {
    return {
      protocolVersion: 1,
      clientInfo: { name: "codeg", version: "0.0.0-smoke", title: "Codeg" },
      clientCapabilities: {
        terminal: true,
        fs: { readTextFile: true, writeTextFile: true },
        _meta: {
          "subagent-transcript": true,
          jetbrains: {
            air: {
              version: 1,
              capabilities: [
                "sessionFailure",
                "asyncTasks",
                "recommendedValue",
                "sessionRewind",
              ],
            },
          },
        },
      },
    }
  }
  throw new Error(`Unsupported agent: ${agent}`)
}

function isProcessGroupAlive(pid) {
  if (!pid || typeof pid !== "number") return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

function signalProcessTree(child, pid, detached, signal) {
  if (detached && pid) {
    try {
      process.kill(-pid, signal)
      return
    } catch (err) {
      if (err?.code === "ESRCH") {
        return
      }
    }
  }
  if (process.platform === "win32" && pid) {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
    } catch {
      // Fall through to direct child.kill below.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Ignore already-exited child.
  }
}

async function waitUntilGone(isGone, exitPromise, timeoutMs) {
  if (isGone()) return true
  if (timeoutMs <= 0) return isGone()
  return new Promise((resolve) => {
    let settled = false
    const finish = (gone) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poller)
      resolve(gone)
    }
    const timer = setTimeout(() => finish(isGone()), timeoutMs)
    const poller = setInterval(() => {
      if (isGone()) finish(true)
    }, 50)
    exitPromise.then(() => {
      if (isGone()) finish(true)
    })
  })
}

export class AcpStdioClient {
  constructor(
    command,
    args,
    {
      cwd,
      env,
      sandboxRoot,
      requestTimeoutMs = 60_000,
      gracefulExitMs = 1500,
      sigtermTimeoutMs = 2000,
      sigkillTimeoutMs = 2000,
    }
  ) {
    this.sandboxRoot = sandboxRoot
    this.requestTimeoutMs = requestTimeoutMs
    this.gracefulExitMs = gracefulExitMs
    this.sigtermTimeoutMs = sigtermTimeoutMs
    this.sigkillTimeoutMs = sigkillTimeoutMs
    this.detached = process.platform !== "win32"
    this.nextId = 1
    this.pending = new Map()
    this.notifications = []
    this.permissionRequests = []
    this.elicitations = []
    this.stderr = ""
    this.closed = false
    this.spawnError = null
    this.child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: this.detached,
    })
    this.pid = this.child.pid ?? null
    let resolveExit = null
    this.exitPromise = new Promise((resolve) => {
      resolveExit = resolve
    })
    this.child.stdin.on("error", () => {})

    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8")
      if (this.stderr.length > 20_000) {
        this.stderr = this.stderr.slice(-20_000)
      }
    })

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    })
    this.rl.on("line", (line) => this.handleLine(line))

    this.child.on("exit", (code, signal) => {
      this.closed = true
      const reason = new Error(
        `ACP process exited (code=${code}, signal=${signal}). stderr tail: ${this.stderr.slice(-800)}`
      )
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(reason)
      }
      this.pending.clear()
      resolveExit()
    })
    this.child.on("close", () => {
      this.closed = true
      resolveExit()
    })
    this.child.on("error", (err) => {
      this.closed = true
      this.spawnError = err
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      this.pending.clear()
      resolveExit()
    })
  }

  writeMessage(obj) {
    if (this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`)
    }
  }

  handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    const hasId = msg.id !== undefined && msg.id !== null
    if (hasId && !msg.method) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        const err = new Error(
          `RPC ${msg.error.code}: ${msg.error.message ?? "error"}`
        )
        err.code = msg.error.code
        err.data = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (hasId && msg.method) {
      this.handleServerRequest(msg)
      return
    }
    if (msg.method) {
      this.notifications.push(msg)
    }
  }

  handleServerRequest(msg) {
    try {
      if (msg.method === "session/request_permission") {
        this.permissionRequests.push(msg.params ?? {})
        const options = Array.isArray(msg.params?.options)
          ? msg.params.options
          : []
        const chosen =
          options.find((o) => o.kind === "allow_once") ?? options[0]
        const outcome = chosen
          ? { outcome: "selected", optionId: chosen.optionId }
          : { outcome: "cancelled" }
        this.writeMessage({ jsonrpc: "2.0", id: msg.id, result: { outcome } })
      } else if (msg.method === "fs/read_text_file") {
        const target = assertInsideSandbox(
          msg.params?.path ?? "",
          this.sandboxRoot
        )
        const content = fs.readFileSync(target, "utf8")
        this.writeMessage({ jsonrpc: "2.0", id: msg.id, result: { content } })
      } else if (msg.method === "fs/write_text_file") {
        const target = assertInsideSandbox(
          msg.params?.path ?? "",
          this.sandboxRoot
        )
        writeUtf8NoBom(target, String(msg.params?.content ?? ""))
        this.writeMessage({ jsonrpc: "2.0", id: msg.id, result: {} })
      } else if (msg.method === "elicitation/create") {
        this.elicitations.push(msg.params ?? {})
        this.writeMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: { action: "cancel" },
        })
      } else {
        this.writeMessage({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported method: ${msg.method}` },
        })
      }
    } catch (err) {
      this.writeMessage({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: String(err?.message ?? err) },
      })
    }
  }

  request(method, params) {
    if (this.closed) {
      return Promise.reject(
        this.spawnError ??
          new Error(`ACP process already closed before ${method}`)
      )
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new Error(
            `Timeout waiting for ${method} after ${this.requestTimeoutMs}ms`
          )
        )
      }, this.requestTimeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.writeMessage({ jsonrpc: "2.0", id, method, params })
    })
  }

  async close() {
    this.rl.close()
    if (
      this.child.stdin &&
      this.child.stdin.writable &&
      !this.child.stdin.destroyed
    ) {
      this.child.stdin.end()
    }
    const isGone = () =>
      this.closed &&
      (!this.detached || !this.pid || !isProcessGroupAlive(this.pid))
    if (isGone()) return

    if (await waitUntilGone(isGone, this.exitPromise, this.gracefulExitMs)) {
      return
    }
    signalProcessTree(this.child, this.pid, this.detached, "SIGTERM")
    if (await waitUntilGone(isGone, this.exitPromise, this.sigtermTimeoutMs)) {
      return
    }
    signalProcessTree(this.child, this.pid, this.detached, "SIGKILL")
    await waitUntilGone(isGone, this.exitPromise, this.sigkillTimeoutMs)
    this.closed = true
  }
}

function findFileRecursive(dir, targetName) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const targetLower = targetName.toLowerCase()
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
      return full
    }
    if (entry.isDirectory()) {
      const nested = findFileRecursive(full, targetName)
      if (nested) return nested
    }
  }
  return null
}

function resolveNpmCliJs() {
  const nodeDir = path.dirname(process.execPath)
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(
      nodeDir,
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js"
    ),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function resolveNpmPackageBinJs(prefixDir, packageName, binName) {
  const pkgRoot = path.join(
    prefixDir,
    "node_modules",
    ...packageName.split("/")
  )
  const pkgJsonPath = path.join(pkgRoot, "package.json")
  const pkgJson = JSON.parse(readUtf8NoBom(pkgJsonPath))
  let relBin = null
  if (typeof pkgJson.bin === "string") {
    relBin = pkgJson.bin
  } else if (pkgJson.bin && typeof pkgJson.bin === "object") {
    relBin = pkgJson.bin[binName] ?? Object.values(pkgJson.bin)[0]
  }
  if (!relBin || typeof relBin !== "string") {
    throw new Error(`Could not resolve bin '${binName}' in ${pkgJsonPath}`)
  }
  return path.resolve(pkgRoot, relBin)
}

async function acquireAntigravityBinary({
  version,
  platformSpec,
  url,
  expectedSha256,
  destDir,
}) {
  if (!url || !SHA256_HEX_RE.test(expectedSha256 || "")) {
    throw new Error(
      `Missing URL or valid SHA-256 for antigravity ${version} (${platformSpec.platform})`
    )
  }
  fs.mkdirSync(destDir, { recursive: true })
  const archivePath = path.join(destDir, platformSpec.asset)
  const res = await fetch(url, {
    headers: { "User-Agent": "codeg-acp-verifier/1.0" },
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex")
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for ${platformSpec.asset}: expected ${expectedSha256}, got ${actualSha256}`
    )
  }
  fs.writeFileSync(archivePath, bytes)

  const extractDir = path.join(destDir, "extract")
  fs.mkdirSync(extractDir, { recursive: true })
  const tarCmd = resolveTarCommand()
  const tarArgs = platformSpec.asset.endsWith(".tar.gz")
    ? ["-xzf", archivePath, "-C", extractDir]
    : ["-xf", archivePath, "-C", extractDir]
  const tarRes = spawnSync(tarCmd, tarArgs, {
    encoding: "utf8",
    windowsHide: true,
  })
  if (tarRes.status !== 0) {
    throw new Error(
      `Failed extracting ${platformSpec.asset}: ${tarRes.error?.message || tarRes.stderr || tarRes.stdout}`
    )
  }
  const binPath = findFileRecursive(extractDir, platformSpec.exeName)
  if (!binPath) {
    throw new Error(
      `Binary '${platformSpec.exeName}' not found inside ${platformSpec.asset}`
    )
  }
  if (process.platform !== "win32") {
    fs.chmodSync(binPath, 0o755)
  }
  return { command: binPath, argsPrefix: [], sha256Verified: true }
}

function acquireNpmAdapter({ packageName, version, binName, destDir }) {
  fs.mkdirSync(destDir, { recursive: true })
  const spec = `${packageName}@${version}`
  const npmCli = resolveNpmCliJs()
  const installArgs = [
    "install",
    "--prefix",
    destDir,
    "--no-audit",
    "--no-fund",
    spec,
  ]
  const installRes = npmCli
    ? spawnSync(process.execPath, [npmCli, ...installArgs], {
        encoding: "utf8",
        windowsHide: true,
      })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", installArgs, {
        encoding: "utf8",
        windowsHide: true,
        shell: process.platform === "win32",
      })
  if (installRes.status !== 0) {
    throw new Error(
      `npm install failed for ${spec}: ${installRes.stderr || installRes.stdout}`
    )
  }
  const binJs = resolveNpmPackageBinJs(destDir, packageName, binName)
  return {
    command: process.execPath,
    argsPrefix: [binJs],
    sha256Verified: null,
  }
}

function collectNotificationText(notifications, startIdx) {
  let text = ""
  for (let i = startIdx; i < notifications.length; i += 1) {
    const update = notifications[i]?.params?.update
    if (
      update?.sessionUpdate === "agent_message_chunk" &&
      typeof update?.content?.text === "string"
    ) {
      text += update.content.text
    }
  }
  return text
}

function collectToolUpdates(notifications, startIdx) {
  let count = 0
  for (let i = startIdx; i < notifications.length; i += 1) {
    const kind = notifications[i]?.params?.update?.sessionUpdate
    if (kind === "tool_call" || kind === "tool_call_update") {
      count += 1
    }
  }
  return count
}

function buildIsolatedEnv({ agent, sandboxRoot, gatewayUrl, stateDir }) {
  const env = { ...process.env }
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "GEMINI_HOME",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
  ]) {
    delete env[key]
  }
  const homeDir = assertInsideSandbox(
    path.join(sandboxRoot, "home"),
    sandboxRoot
  )
  const configDir = assertInsideSandbox(
    path.join(sandboxRoot, "config"),
    sandboxRoot
  )
  const cacheDir = assertInsideSandbox(
    path.join(sandboxRoot, "cache"),
    sandboxRoot
  )
  const dataDir = assertInsideSandbox(
    path.join(sandboxRoot, "data"),
    sandboxRoot
  )
  for (const dir of [homeDir, configDir, cacheDir, dataDir, stateDir]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  env.HOME = homeDir
  env.USERPROFILE = homeDir
  env.APPDATA = configDir
  env.LOCALAPPDATA = dataDir
  env.XDG_CONFIG_HOME = configDir
  env.XDG_CACHE_HOME = cacheDir
  env.XDG_DATA_HOME = dataDir
  env.NO_PROXY = "127.0.0.1,localhost"
  env.no_proxy = "127.0.0.1,localhost"

  if (agent === "antigravity") {
    delete env.GEMINI_HOME
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "1"
    env.AGY_LLM_GATEWAY_URL = `${gatewayUrl}/v1`
    env.AGY_LLM_GATEWAY_API_KEY = "smoke-key"
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = "openai"
    env.AGY_LLM_GATEWAY_MODELS = "gpt-5"
  } else if (agent === "codex") {
    const configToml = [
      'model = "gpt-5.4"',
      'model_provider = "smoke"',
      "",
      "[model_providers.smoke]",
      'name = "Smoke Gateway"',
      `base_url = "${gatewayUrl}/v1"`,
      'wire_api = "responses"',
      'env_key = "OPENAI_API_KEY"',
      "",
    ].join("\n")
    writeUtf8NoBom(path.join(stateDir, "config.toml"), configToml)
    env.CODEX_HOME = stateDir
    env.OPENAI_API_KEY = "sk-smoke"
    env.OPENAI_BASE_URL = `${gatewayUrl}/v1`
  } else if (agent === "claude") {
    env.CLAUDE_CONFIG_DIR = stateDir
    env.ANTHROPIC_BASE_URL = gatewayUrl
    env.ANTHROPIC_API_KEY = "sk-ant-smoke"
    env.ANTHROPIC_AUTH_TOKEN = "sk-ant-smoke"
  }
  return env
}

function recordStep(steps, name, ok, detail = "") {
  steps.push({ name, ok, detail })
}

export async function runSingleSmoke({
  agent,
  version,
  label,
  launchSpec,
  keepTemp = false,
  sandboxParent = os.tmpdir(),
  requestTimeoutMs = 60_000,
}) {
  const rawSandboxRoot = fs.mkdtempSync(
    path.join(sandboxParent, "codeg-acp-smoke-")
  )
  let sandboxRoot = path.resolve(rawSandboxRoot)
  try {
    sandboxRoot = stripWinExtendedPrefix(fs.realpathSync.native(rawSandboxRoot))
  } catch {
    // Keep resolved mkdtemp path if realpath is unavailable.
  }
  const steps = []
  let gateway = null
  let client1 = null
  let client2 = null
  let initResult = null
  let newSessionResult = null

  try {
    const stateDir = assertInsideSandbox(
      path.join(sandboxRoot, "state", agent),
      sandboxRoot
    )
    const workspaceDir = assertInsideSandbox(
      path.join(sandboxRoot, "workspace"),
      sandboxRoot
    )
    const workspaceBDir = assertInsideSandbox(
      path.join(sandboxRoot, "workspace-b"),
      sandboxRoot
    )
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.mkdirSync(workspaceBDir, { recursive: true })
    const helloPath = path.join(workspaceDir, "hello.txt")
    writeUtf8NoBom(helloPath, "hello from isolated smoke test\n")

    gateway = await startMockLlmGateway({ helloFilePath: helloPath })
    const env = buildIsolatedEnv({
      agent,
      sandboxRoot,
      gatewayUrl: gateway.baseUrl,
      stateDir,
    })

    if (launchSpec.sha256Verified === true) {
      recordStep(steps, "sha256_verify", true, "archive digest matched")
    } else if (launchSpec.sha256Verified === false) {
      recordStep(steps, "sha256_verify", false, "archive digest mismatch")
    }

    // 1. Version probe
    const versionRes = spawnSync(
      launchSpec.command,
      [...launchSpec.argsPrefix, "--version"],
      {
        cwd: workspaceDir,
        env,
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      }
    )
    const versionText =
      `${versionRes.stdout ?? ""}\n${versionRes.stderr ?? ""}`.trim()
    const versionOk =
      versionRes.status === 0 &&
      (agent === "antigravity"
        ? versionText.includes(normalizeVersion(version))
        : versionText.includes(normalizeVersion(version)) ||
          versionText.length > 0)
    recordStep(
      steps,
      "version_probe",
      versionOk,
      versionText.split(/\r?\n/)[0] ?? ""
    )

    // 2. Initialize
    const spawnArgs =
      agent === "antigravity"
        ? [...launchSpec.argsPrefix, "acp", "--gemini-dir", stateDir]
        : [...launchSpec.argsPrefix]

    client1 = new AcpStdioClient(launchSpec.command, spawnArgs, {
      cwd: workspaceDir,
      env,
      sandboxRoot,
      requestTimeoutMs,
    })
    initResult = await client1.request(
      "initialize",
      buildCodegInitializeParams(agent)
    )
    const initOk = Boolean(initResult?.protocolVersion && initResult?.agentInfo)
    recordStep(
      steps,
      "initialize",
      initOk,
      `${initResult?.agentInfo?.name ?? "unknown"}@${initResult?.agentInfo?.version ?? "?"}`
    )

    // 3. session/new (with mock stdio MCP server)
    const mcpServers = [
      {
        name: "codeg-smoke-mcp",
        command: process.execPath,
        args: [SCRIPT_PATH, "__mock-mcp"],
        env: [],
      },
    ]
    try {
      newSessionResult = await client1.request("session/new", {
        cwd: workspaceDir,
        mcpServers,
      })
    } catch (err) {
      if (agent === "antigravity" && err?.code === -32000) {
        await client1.request("authenticate", { methodId: "oauth-personal" })
        newSessionResult = await client1.request("session/new", {
          cwd: workspaceDir,
          mcpServers,
        })
      } else {
        throw err
      }
    }
    const sessionId = newSessionResult?.sessionId
    recordStep(
      steps,
      "session_new",
      Boolean(sessionId),
      sessionId ? "ok" : "missing sessionId"
    )

    // 4. prompt_basic
    const notifStart1 = client1.notifications.length
    const reqStart1 = gateway.requests.length
    const prompt1 = await client1.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Reply with SMOKE_TEXT_OK" }],
    })
    const text1 = collectNotificationText(client1.notifications, notifStart1)
    const gwCalls1 = gateway.requests.length - reqStart1
    const prompt1Ok =
      prompt1?.stopReason === "end_turn" &&
      text1.includes("SMOKE_TEXT_OK") &&
      gwCalls1 >= 1
    recordStep(
      steps,
      "prompt_basic",
      prompt1Ok,
      `stopReason=${prompt1?.stopReason ?? "?"}, gwCalls=${gwCalls1}, textLen=${text1.length}`
    )

    // 5. prompt_tool (Antigravity)
    if (agent === "antigravity") {
      const notifStart2 = client1.notifications.length
      const prompt2 = await client1.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "SMOKE_TOOL_TEST: read hello.txt" }],
      })
      const text2 = collectNotificationText(client1.notifications, notifStart2)
      const toolUpdates = collectToolUpdates(client1.notifications, notifStart2)
      const prompt2Ok =
        prompt2?.stopReason === "end_turn" &&
        toolUpdates >= 1 &&
        text2.includes("SMOKE_TOOL_OK")
      recordStep(
        steps,
        "prompt_tool",
        prompt2Ok,
        `stopReason=${prompt2?.stopReason ?? "?"}, toolUpdates=${toolUpdates}, textLen=${text2.length}`
      )
    }

    await client1.close()
    client1 = null

    // 6. Fresh-process session/load
    if (initResult?.agentCapabilities?.loadSession) {
      client2 = new AcpStdioClient(launchSpec.command, spawnArgs, {
        cwd: workspaceDir,
        env,
        sandboxRoot,
        requestTimeoutMs,
      })
      await client2.request("initialize", buildCodegInitializeParams(agent))
      await client2.request("session/load", {
        sessionId,
        cwd: workspaceDir,
        mcpServers: [],
      })
      recordStep(steps, "session_load", true, "reloaded in fresh process")
      await client2.close()
      client2 = null
    } else {
      recordStep(
        steps,
        "session_load",
        true,
        "skipped (agentCapabilities.loadSession is false)"
      )
    }

    // 7. Disk artifacts check (Antigravity)
    if (agent === "antigravity") {
      const cliDir = path.join(stateDir, "antigravity-cli")
      const brainDir = path.join(cliDir, "brain", sessionId ?? "")
      const summaryDb = path.join(cliDir, "conversation_summaries.db")
      const foundBrain = fs.existsSync(brainDir)
      const foundDb = fs.existsSync(summaryDb)
      const foundAny = foundBrain || foundDb
      recordStep(
        steps,
        "disk_artifacts",
        foundAny,
        `brain=${foundBrain}, summaryDb=${foundDb}`
      )
    }
  } catch (err) {
    recordStep(steps, "fatal", false, String(err?.message ?? err))
  } finally {
    if (client1) await client1.close().catch(() => {})
    if (client2) await client2.close().catch(() => {})
    if (gateway) await gateway.close().catch(() => {})
    if (!keepTemp) {
      try {
        fs.rmSync(sandboxRoot, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        })
      } catch {
        // Ignore transient Windows file lock during temp cleanup.
      }
    }
  }

  return {
    agent,
    label,
    version,
    ok: steps.length > 0 && steps.every((s) => s.ok),
    steps,
    agentInfo: initResult?.agentInfo ?? null,
    agentCapabilities: initResult?.agentCapabilities ?? null,
    sessionModes: Array.isArray(newSessionResult?.modes?.availableModes)
      ? newSessionResult.modes.availableModes.map((m) => m.id)
      : [],
    configOptionIds: Array.isArray(newSessionResult?.configOptions)
      ? newSessionResult.configOptions.map((o) => o.id)
      : [],
  }
}

function flattenEnabledCapabilities(obj, prefix = "", out = new Set()) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v === true) {
      out.add(key)
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out.add(key)
      flattenEnabledCapabilities(v, key, out)
    }
  }
  return out
}

export function compareSmokeResults(baseline, candidate) {
  const regressions = []
  const notes = []
  if (!candidate.ok) {
    const failed = candidate.steps
      .filter((s) => !s.ok)
      .map((s) => `${s.name}: ${s.detail}`)
    regressions.push(`Candidate failed steps: ${failed.join("; ")}`)
  }
  if (baseline) {
    if (!baseline.ok) {
      const failed = (baseline.steps ?? [])
        .filter((s) => !s.ok)
        .map((s) => `${s.name}: ${s.detail}`)
      regressions.push(
        `Baseline failed; A/B comparison inconclusive: ${failed.join("; ") || "unknown failure"}`
      )
    }
    const baseCaps = flattenEnabledCapabilities(baseline.agentCapabilities)
    const candCaps = flattenEnabledCapabilities(candidate.agentCapabilities)
    for (const cap of baseCaps) {
      if (!candCaps.has(cap)) {
        regressions.push(`Dropped agentCapabilities.${cap}`)
      }
    }
    for (const cap of candCaps) {
      if (!baseCaps.has(cap)) {
        notes.push(`Added agentCapabilities.${cap}`)
      }
    }
    const baseLoad = baseline.steps.find((s) => s.name === "session_load")
    const candLoad = candidate.steps.find((s) => s.name === "session_load")
    if (baseLoad?.ok && candLoad && !candLoad.ok) {
      regressions.push(
        "session_load passed on baseline but failed on candidate"
      )
    }
    const baseOpts = new Set(baseline.configOptionIds ?? [])
    const candOpts = new Set(candidate.configOptionIds ?? [])
    for (const id of candOpts) {
      if (!baseOpts.has(id)) notes.push(`Added configOption: ${id}`)
    }
    for (const id of baseOpts) {
      if (!candOpts.has(id)) notes.push(`Removed configOption: ${id}`)
    }
  }
  return {
    ok: regressions.length === 0,
    regressions,
    notes,
  }
}

export function resolveAntigravityAssetForVersion({
  version,
  hostPlatform,
  pinned,
  entry,
}) {
  const cleanTarget = normalizeVersion(version)
  if (!isStableSemver(cleanTarget)) {
    throw new Error(`Invalid Antigravity version: ${version}`)
  }
  const candidates = []
  if (pinned?.antigravity?.version) {
    candidates.push({
      version: normalizeVersion(pinned.antigravity.version),
      info: pinned.antigravity.platforms?.[hostPlatform],
    })
  }
  if (entry?.latestVersion) {
    candidates.push({
      version: normalizeVersion(entry.latestVersion),
      info: entry.platforms?.[hostPlatform],
    })
  }
  const match = candidates.find(
    (c) =>
      c.version === cleanTarget &&
      c.info?.url &&
      SHA256_HEX_RE.test(c.info?.sha256 || "") &&
      c.info.url.includes(`/download/${cleanTarget}/`)
  )
  if (!match) {
    throw new Error(
      `No matching Antigravity asset metadata for version ${cleanTarget} (${hostPlatform})`
    )
  }
  return match.info
}

export async function runSmokeCommand({
  agent,
  checkFile,
  baselineOverride,
  candidateOverride,
  skipBaseline = false,
  keepTemp = false,
  repoRoot = DEFAULT_REPO_ROOT,
}) {
  if (!VALID_AGENTS.includes(agent)) {
    throw new Error(`Unsupported agent: ${agent}`)
  }
  const hostPlatform = detectHostPlatform()
  const pinned = parsePinnedRegistry(
    readUtf8NoBom(path.join(repoRoot, REGISTRY_REL_PATH))
  )
  const checkReport = checkFile
    ? JSON.parse(readUtf8NoBom(path.resolve(checkFile)))
    : null
  const entry = checkReport?.agents?.[agent] ?? null
  if (!Object.hasOwn(pinned, agent))
    throw new Error("Native CLI: no ACP smoke target")
  const baselineVersion = baselineOverride ?? pinned[agent].version
  const candidateVersion =
    candidateOverride ?? entry?.latestVersion ?? baselineVersion

  if (agent === "antigravity") {
    if (!skipBaseline && baselineVersion !== candidateVersion) {
      resolveAntigravityAssetForVersion({
        version: baselineVersion,
        hostPlatform,
        pinned,
        entry,
      })
    }
    resolveAntigravityAssetForVersion({
      version: candidateVersion,
      hostPlatform,
      pinned,
      entry,
    })
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-acp-dl-"))
  let baseline = null
  let candidate = null
  try {
    const prepare = async (version) => {
      const destDir = path.join(workDir, `${agent}-${version}`)
      if (agent === "antigravity") {
        const spec = ANTIGRAVITY_PLATFORMS.find(
          (p) => p.platform === hostPlatform
        )
        const info = resolveAntigravityAssetForVersion({
          version,
          hostPlatform,
          pinned,
          entry,
        })
        return acquireAntigravityBinary({
          version,
          platformSpec: spec,
          url: info.url,
          expectedSha256: info.sha256,
          destDir,
        })
      }
      const meta = AGENT_METADATA[agent]
      return acquireNpmAdapter({
        packageName: meta.npmPackage,
        version,
        binName: meta.binName,
        destDir,
      })
    }

    if (!skipBaseline && baselineVersion !== candidateVersion) {
      const baseSpec = await prepare(baselineVersion)
      baseline = await runSingleSmoke({
        agent,
        version: baselineVersion,
        label: "baseline",
        launchSpec: baseSpec,
        keepTemp,
      })
    }
    const candSpec = await prepare(candidateVersion)
    candidate = await runSingleSmoke({
      agent,
      version: candidateVersion,
      label: "candidate",
      launchSpec: candSpec,
      keepTemp,
    })
  } finally {
    if (!keepTemp) {
      try {
        fs.rmSync(workDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        })
      } catch {
        // Ignore transient Windows file lock during temp cleanup.
      }
    }
  }

  const comparison = compareSmokeResults(baseline, candidate)
  return {
    agent,
    os: process.platform,
    arch: process.arch,
    hostPlatform,
    baselineVersion,
    candidateVersion,
    checkedAt: new Date().toISOString(),
    ok: comparison.ok,
    regressions: comparison.regressions,
    notes: comparison.notes,
    baseline,
    candidate,
  }
}

function replaceExactOnce(text, pattern, replacer, label) {
  let count = 0
  const next = text.replace(pattern, (...args) => {
    count += 1
    return typeof replacer === "function" ? replacer(...args) : replacer
  })
  if (count !== 1) {
    throw new Error(`Expected exactly 1 match for ${label}, found ${count}`)
  }
  return next
}

function updateAntigravityLatestReleaseOfferTest(latestText, latestVersion) {
  const fnSignature =
    "fn a_github_release_is_offered_only_with_this_platforms_archive()"
  const fnStart = latestText.indexOf(fnSignature)
  if (fnStart === -1 || latestText.lastIndexOf(fnSignature) !== fnStart) {
    throw new Error(
      "Expected exactly 1 occurrence of a_github_release_is_offered_only_with_this_platforms_archive"
    )
  }
  const openBraceIdx = latestText.indexOf("{", fnStart)
  if (openBraceIdx === -1) {
    throw new Error(
      "Missing opening brace for a_github_release_is_offered_only_with_this_platforms_archive"
    )
  }
  let depth = 0
  let inString = false
  let escaped = false
  let fnEnd = -1
  for (let i = openBraceIdx; i < latestText.length; i += 1) {
    const ch = latestText[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") {
      depth += 1
    } else if (ch === "}") {
      depth -= 1
      if (depth === 0) {
        fnEnd = i + 1
        break
      }
    }
  }
  if (depth !== 0 || fnEnd === -1) {
    throw new Error(
      "Unbalanced braces in a_github_release_is_offered_only_with_this_platforms_archive"
    )
  }

  let block = latestText.slice(fnStart, fnEnd)
  const oldNextMatch = block.match(
    /let\s+next\s*=\s*apply_custom_version_to_url\(\s*pinned_url\s*,\s*pin\s*,\s*"([^"]+)"\s*\);/
  )
  const oldNext = oldNextMatch?.[1] ?? ""
  if (!isStableSemver(oldNext)) {
    throw new Error(
      `Could not extract valid next version from latest_release offer test: ${oldNext}`
    )
  }
  const oldMismatchMatch = block.match(
    /github_offer\(\s*pin\s*,\s*pinned_url\s*,\s*&github_release\(\s*"([^"]+)"\s*,\s*&\[&next\]\s*\)\s*\)/
  )
  const oldMismatch = oldMismatchMatch?.[1] ?? ""
  if (!isStableSemver(oldMismatch) || oldMismatch === oldNext) {
    throw new Error(
      `Could not extract distinct valid mismatch version from latest_release offer test: ${oldMismatch}`
    )
  }

  const nextVer = incrementPatchSemver(latestVersion, 1)
  const mismatchVer = incrementPatchSemver(latestVersion, 2)

  block = replaceExactOnce(
    block,
    new RegExp(
      `(let\\s+next\\s*=\\s*apply_custom_version_to_url\\(\\s*pinned_url\\s*,\\s*pin\\s*,\\s*")${escapeRegExp(oldNext)}("\\s*\\);)`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test next URL"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `("https://github\\.com/google-antigravity/antigravity-cli/releases/download/)${escapeRegExp(oldNext)}(/agy_cli_other_platform\\.zip")`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test other platform URL"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `(&github_release\\(\\s*")${escapeRegExp(oldNext)}(",\\s*&\\[other,\\s*&next\\]\\s*\\))`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test matching release"
  )
  block = replaceExactOnce(
    block,
    new RegExp(`(offer\\(\\s*")${escapeRegExp(oldNext)}("\\s*\\))`),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test expected offer"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `(&github_release\\(\\s*")${escapeRegExp(oldNext)}(",\\s*&\\[other\\]\\s*\\))`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test missing platform archive"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `(github_offer\\(\\s*pin\\s*,\\s*pinned_url\\s*,\\s*&github_release\\(\\s*")${escapeRegExp(oldMismatch)}(",\\s*&\\[&next\\]\\s*\\)\\s*\\))`
    ),
    (_m, pre, post) => `${pre}${mismatchVer}${post}`,
    "latest_release offer test mismatched tag"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `(let\\s+mut\\s+pre\\s*=\\s*github_release\\(\\s*")${escapeRegExp(oldNext)}(",\\s*&\\[&next\\]\\s*\\);)`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test prerelease"
  )
  block = replaceExactOnce(
    block,
    new RegExp(
      `(let\\s+mut\\s+draft\\s*=\\s*github_release\\(\\s*")${escapeRegExp(oldNext)}(",\\s*&\\[&next\\]\\s*\\);)`
    ),
    (_m, pre, post) => `${pre}${nextVer}${post}`,
    "latest_release offer test draft"
  )

  if (
    compareSemver(nextVer, latestVersion) <= 0 ||
    compareSemver(mismatchVer, nextVer) <= 0
  ) {
    throw new Error(
      `Post-edit version ordering failed: ${latestVersion} < ${nextVer} < ${mismatchVer}`
    )
  }
  if (oldNext !== nextVer && oldNext !== mismatchVer) {
    if (
      block.includes(`"${oldNext}"`) ||
      block.includes(`/download/${oldNext}/`)
    ) {
      throw new Error(
        `Stale next version '${oldNext}' remained in latest_release offer test`
      )
    }
  }
  if (oldMismatch !== nextVer && oldMismatch !== mismatchVer) {
    if (block.includes(`"${oldMismatch}"`)) {
      throw new Error(
        `Stale mismatch version '${oldMismatch}' remained in latest_release offer test`
      )
    }
  }

  return latestText.slice(0, fnStart) + block + latestText.slice(fnEnd)
}

export function applyBumpToRepo({
  agent,
  entry,
  repoRoot = DEFAULT_REPO_ROOT,
  dryRun = false,
  allowSameVersion = false,
}) {
  if (!VALID_AGENTS.includes(agent)) {
    throw new Error(`Unsupported agent: ${agent}`)
  }
  if (!entry || (!entry.updateAvailable && !allowSameVersion)) {
    throw new Error(`No eligible update for ${agent}`)
  }
  const latestVersion = normalizeVersion(entry.latestVersion)
  if (!isStableSemver(latestVersion)) {
    throw new Error(
      `Invalid latestVersion for ${agent}: ${entry.latestVersion}`
    )
  }

  const registryAbs = path.join(repoRoot, REGISTRY_REL_PATH)
  let registryText = readUtf8NoBom(registryAbs)
  const pinned = parsePinnedRegistry(registryText)
  if (!Object.hasOwn(pinned, agent))
    throw new Error("Native CLI: no ACP pin to change")
  const currentPinned = normalizeVersion(pinned[agent].version)
  if (entry.pinnedVersion !== undefined && entry.pinnedVersion !== null) {
    const expectedPinned = normalizeVersion(entry.pinnedVersion)
    if (expectedPinned !== currentPinned) {
      throw new Error(
        `Stale check report for ${agent}: expected pinned ${expectedPinned}, found ${currentPinned}`
      )
    }
  } else if (!allowSameVersion) {
    throw new Error(
      `Missing pinnedVersion in check report for ${agent}; refusing blind bump`
    )
  }
  if (!allowSameVersion && compareSemver(latestVersion, currentPinned) <= 0) {
    throw new Error(
      `Refusing non-upgrade bump for ${agent}: candidate ${latestVersion} is not newer than pinned ${currentPinned}`
    )
  }
  const changedFiles = []

  if (agent === "antigravity") {
    const oldVer = pinned.antigravity.version
    for (const spec of ANTIGRAVITY_PLATFORMS) {
      const target = entry.platforms?.[spec.platform]
      if (
        !target?.url ||
        !SHA256_HEX_RE.test(target?.sha256 || "") ||
        !target.url.includes(`/download/${latestVersion}/`)
      ) {
        throw new Error(
          `Invalid or missing platform asset for ${spec.platform}`
        )
      }
    }

    registryText = replaceExactOnce(
      registryText,
      new RegExp(
        `(const\\s+ANTIGRAVITY_CLI_VERSION:\\s*&str\\s*=\\s*")${escapeRegExp(oldVer)}(";)`
      ),
      (_m, pre, post) => `${pre}${latestVersion}${post}`,
      "ANTIGRAVITY_CLI_VERSION"
    )
    for (const spec of ANTIGRAVITY_PLATFORMS) {
      const target = entry.platforms[spec.platform]
      const digest = target.sha256.toLowerCase()
      registryText = replaceExactOnce(
        registryText,
        new RegExp(
          `(PlatformBinary\\s*\\{\\s*platform:\\s*"${escapeRegExp(spec.platform)}",\\s*url:\\s*")[^"]+("\\s*,\\s*sha256:\\s*Some\\(")[0-9a-fA-F]{64}("\\))`
        ),
        (_m, pre, mid, post) => `${pre}${target.url}${mid}${digest}${post}`,
        `ANTIGRAVITY_PLATFORMS[${spec.platform}]`
      )
    }
    registryText = replaceExactOnce(
      registryText,
      new RegExp(
        `(assert_eq!\\(ANTIGRAVITY_CLI_VERSION,\\s*")${escapeRegExp(oldVer)}("\\);)`
      ),
      (_m, pre, post) => `${pre}${latestVersion}${post}`,
      "ANTIGRAVITY_CLI_VERSION test assertion"
    )

    const latestAbs = path.join(repoRoot, LATEST_RELEASE_REL_PATH)
    let latestText = readUtf8NoBom(latestAbs)
    latestText = replaceExactOnce(
      latestText,
      new RegExp(`(assert_eq!\\(pin,\\s*")${escapeRegExp(oldVer)}("\\);)`),
      (_m, pre, post) => `${pre}${latestVersion}${post}`,
      "latest_release pin assertion"
    )
    latestText = replaceExactOnce(
      latestText,
      new RegExp(
        `("https://github\\.com/google-antigravity/antigravity-cli/releases/download/)${escapeRegExp(oldVer)}(/")`
      ),
      (_m, pre, post) => `${pre}${latestVersion}${post}`,
      "latest_release pinned_url assertion"
    )
    latestText = updateAntigravityLatestReleaseOfferTest(
      latestText,
      latestVersion
    )

    const reparsed = parsePinnedRegistry(registryText)
    if (reparsed.antigravity.version !== latestVersion) {
      throw new Error("Post-edit verification failed for antigravity version")
    }
    for (const spec of ANTIGRAVITY_PLATFORMS) {
      const got = reparsed.antigravity.platforms[spec.platform]
      const exp = entry.platforms[spec.platform]
      if (got.url !== exp.url || got.sha256 !== exp.sha256.toLowerCase()) {
        throw new Error(
          `Post-edit verification failed for antigravity ${spec.platform}`
        )
      }
    }

    const catalogPath = path.join(repoRoot, AGY_CATALOG)
    const catalog = readUtf8NoBom(catalogPath)
    if (JSON.parse(catalog).tested_version !== oldVer)
      throw new Error("Stale Antigravity catalog")
    const updatedCatalog = replaceExactOnce(
      catalog,
      /("tested_version":\s*)"[^"]+"/,
      (_, key) => key + JSON.stringify(latestVersion),
      "Antigravity tested version"
    )
    if (!dryRun) {
      writeUtf8NoBom(catalogPath, updatedCatalog)
      writeUtf8NoBom(registryAbs, registryText)
      writeUtf8NoBom(latestAbs, latestText)
    }
    changedFiles.push(REGISTRY_REL_PATH, LATEST_RELEASE_REL_PATH, AGY_CATALOG)
  } else {
    const meta = AGENT_METADATA[agent]
    const oldVer = pinned[agent].version
    const oldNode = pinned[agent].nodeRequired
    const newNode = entry.nodeFloor || oldNode
    const newPkgSpec = `${meta.npmPackage}@${latestVersion}`
    const oldPkgSpec = `${meta.npmPackage}@${oldVer}`

    registryText = replaceExactOnce(
      registryText,
      new RegExp(
        `(${escapeRegExp(meta.registryArm)}\\s*=>\\s*AcpAgentMeta\\s*\\{[\\s\\S]*?distribution:\\s*AgentDistribution::Npx\\s*\\{[\\s\\S]*?version:\\s*")${escapeRegExp(oldVer)}("[\\s\\S]*?package:\\s*")${escapeRegExp(oldPkgSpec)}(")`
      ),
      (_m, pre, mid, post) =>
        `${pre}${latestVersion}${mid}${newPkgSpec}${post}`,
      `${meta.registryArm} Npx version/package`
    )
    if (newNode && newNode !== oldNode) {
      const nodeLiteral = `Some("${newNode}")`
      registryText = replaceExactOnce(
        registryText,
        new RegExp(
          `(${escapeRegExp(meta.registryArm)}\\s*=>\\s*AcpAgentMeta\\s*\\{[\\s\\S]*?distribution:\\s*AgentDistribution::Npx\\s*\\{[\\s\\S]*?node_required:\\s*)(?:Some\\("[^"]+"\\)|None)`
        ),
        (_m, pre) => `${pre}${nodeLiteral}`,
        `${meta.registryArm} node_required`
      )
    }
    const testNodeMatcher = oldNode
      ? `Some\\("${escapeRegExp(oldNode)}"\\)`
      : `None`
    registryText = replaceExactOnce(
      registryText,
      new RegExp(
        `(assert_npx_version\\(\\s*${escapeRegExp(meta.registryArm)},\\s*")${escapeRegExp(oldVer)}(",\\s*")${escapeRegExp(oldPkgSpec)}(",\\s*)${testNodeMatcher}(\\s*,?\\s*\\);)`
      ),
      (_m, pre, mid, sep, post) =>
        `${pre}${latestVersion}${mid}${newPkgSpec}${sep}${newNode ? `Some("${newNode}")` : "None"}${post}`,
      `${meta.registryArm} assert_npx_version`
    )

    if (agent === "codex" && isStableSemver(entry.nestedVersion)) {
      const oldNested = pinned.codex.nestedVersionFallback
      if (oldNested !== entry.nestedVersion) {
        registryText = replaceExactOnce(
          registryText,
          new RegExp(
            `(pub\\s+const\\s+CODEX_NESTED_VERSION_FALLBACK:\\s*&str\\s*=\\s*")${escapeRegExp(oldNested)}(";)`
          ),
          (_m, pre, post) => `${pre}${entry.nestedVersion}${post}`,
          "CODEX_NESTED_VERSION_FALLBACK"
        )
      }
    }

    const preflightAbs = path.join(repoRoot, PREFLIGHT_REL_PATH)
    let preflightText = readUtf8NoBom(preflightAbs)
    preflightText = replaceExactOnce(
      preflightText,
      new RegExp(escapeRegExp(`"${oldPkgSpec}"`)),
      `"${newPkgSpec}"`,
      `preflight ${meta.registryArm} adapter_package`
    )

    const reparsed = parsePinnedRegistry(registryText)
    if (
      reparsed[agent].version !== latestVersion ||
      reparsed[agent].package !== newPkgSpec
    ) {
      throw new Error(`Post-edit verification failed for ${agent}`)
    }
    if (
      agent === "codex" &&
      isStableSemver(entry.nestedVersion) &&
      reparsed.codex.nestedVersionFallback !== entry.nestedVersion
    ) {
      throw new Error(
        "Post-edit verification failed for CODEX_NESTED_VERSION_FALLBACK"
      )
    }

    if (!dryRun) {
      writeUtf8NoBom(registryAbs, registryText)
      writeUtf8NoBom(preflightAbs, preflightText)
    }
    changedFiles.push(REGISTRY_REL_PATH, PREFLIGHT_REL_PATH)
  }

  return { changedFiles, latestVersion }
}

function excerptNotes(text, maxLines = 15) {
  if (!text) return ""
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
  return lines.slice(0, maxLines).join("\n")
}

export function renderReport({ checkReport, smokeReports = [] }) {
  const lines = [
    "## ACP 上游版本巡检与隔离 A/B 冒烟报告",
    "",
    `检查时间：\`${checkReport?.checkedAt ?? new Date().toISOString()}\``,
    "",
    "| 智能体 | 当前固定版 | 官方最新版 | 状态 |",
    "| --- | --- | --- | --- |",
  ]
  for (const entry of Object.values(checkReport?.agents ?? {})) {
    const status = entry.updateAvailable
      ? "可升级"
      : entry.missingAssets?.length
        ? `缺少资产 (${entry.missingAssets.join(", ")})`
        : "已是最新"
    lines.push(
      `| ${entry.displayName} (\`${entry.agent}\`) | \`${entry.pinnedVersion}\` | \`${entry.latestVersion}\` | ${status} |`
    )
  }

  if (smokeReports.length > 0) {
    lines.push("", "### 隔离 A/B 冒烟结果（Linux + Windows）", "")
    lines.push("| 智能体 | 平台 | 基线 → 候选 | 结果 | 关键信息 |")
    lines.push("| --- | --- | --- | --- | --- |")
    for (const report of smokeReports) {
      const result = report.ok ? "✅ 通过" : "❌ 失败"
      const detail = report.ok
        ? report.notes?.length
          ? report.notes.join("；")
          : "全部步骤通过"
        : report.regressions?.join("；") || "未知失败"
      lines.push(
        `| \`${report.agent}\` | \`${report.os}/${report.arch}\` | \`${report.baselineVersion}\` → \`${report.candidateVersion}\` | ${result} | ${detail} |`
      )
    }
  }

  for (const entry of Object.values(checkReport?.agents ?? {})) {
    if (!entry.updateAvailable) continue
    lines.push("", `### ${entry.displayName} \`${entry.latestVersion}\``)
    if (entry.releaseUrl) {
      lines.push(`- 发布页：${entry.releaseUrl}`)
    }
    if (entry.agent === "antigravity" && entry.platforms) {
      lines.push("", "| 平台 | SHA-256 |", "| --- | --- |")
      for (const spec of ANTIGRAVITY_PLATFORMS) {
        const info = entry.platforms[spec.platform]
        if (info) {
          lines.push(`| \`${spec.platform}\` | \`${info.sha256}\` |`)
        }
      }
    }
    const excerpt = excerptNotes(entry.releaseNotes)
    if (excerpt) {
      lines.push(
        "",
        "<details><summary>上游 Release Notes 节选</summary>",
        "",
        "```md",
        excerpt,
        "```",
        "",
        "</details>"
      )
    }
  }
  return `${lines.join("\n")}\n`
}

export function renderPrBody({ agent, entry, smokeReports = [] }) {
  const relevantSmoke = smokeReports.filter((r) => r.agent === agent)
  const smokeLines = relevantSmoke.map((r) => {
    const icon = r.ok ? "x" : " "
    return `- [${icon}] 远程隔离 A/B 冒烟（\`${r.os}/${r.arch}\`）：\`${r.baselineVersion}\` → \`${r.candidateVersion}\``
  })
  const shaSection =
    agent === "antigravity" && entry.platforms
      ? [
          "",
          "6 平台官方 SHA-256 校验摘要：",
          ...ANTIGRAVITY_PLATFORMS.map((spec) => {
            const info = entry.platforms[spec.platform]
            return `- \`${spec.platform}\`: \`${info?.sha256 ?? "missing"}\``
          }),
        ]
      : []
  const notes = excerptNotes(entry.releaseNotes, 12)
  const lines = [
    "## 用户可见变更（中文摘要）",
    "",
    `- 将 ${entry.displayName} 默认固定版本从 \`${entry.pinnedVersion}\` 升级到 \`${entry.latestVersion}\`（已完成 GitHub Actions 远程隔离沙箱 Linux + Windows A/B 冒烟验证）。`,
    ...(entry.releaseUrl ? [`- 官方发布说明：${entry.releaseUrl}`] : []),
    "",
    "## 技术改动明细",
    "",
    `- 更新 \`${REGISTRY_REL_PATH}\` 中 \`${agent}\` 的固定版本号与对应校验/元数据`,
    ...(agent === "antigravity"
      ? [`- 同步更新 \`${LATEST_RELEASE_REL_PATH}\` 版本断言`]
      : [`- 同步更新 \`${PREFLIGHT_REL_PATH}\` 适配器包名断言`]),
    ...shaSection,
    ...(notes ? ["", "上游 Release Notes 节选：", "```md", notes, "```"] : []),
    "",
    "## 验证与测试",
    "",
    "- [x] 本地轻量检查：`node scripts/verify-fork-metadata.mjs`",
    "- [x] 本地轻量检查：`node scripts/verify-disk-io-guardrails.mjs` & `node --test scripts/verify-disk-io-guardrails.test.mjs`",
    "- [ ] 本地轻量检查：`node --test scripts/generate-fork-updater-manifest.test.mjs` & `node --test scripts/with-fork-gh.test.mjs`",
    ...smokeLines,
    "- [ ] 后端检查（远程 CI 矩阵测试待转为 Ready 后执行）",
    "",
    "## AI 协作信息",
    "",
    "- **Agent 工具**：GitHub Actions (`fork-acp-verify.yml`)",
    "- **使用模型**：无（确定性脚本升级 + 远程隔离 A/B 冒烟）",
  ]
  return `${lines.join("\n")}\n`
}

function parseFlags(argv) {
  const flags = {}
  const positionals = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith("--")) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(arg)
    }
  }
  return { flags, positionals }
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2)
  const { flags } = parseFlags(rest)

  if (subcommand === "__mock-mcp") {
    await runMockMcpServer()
    return
  }

  if (subcommand === "check") {
    const report = await runCheck({
      agent: typeof flags.agent === "string" ? flags.agent : "all",
      repoRoot:
        typeof flags["repo-root"] === "string"
          ? path.resolve(flags["repo-root"])
          : DEFAULT_REPO_ROOT,
    })
    if (typeof flags.out === "string") {
      writeUtf8NoBom(path.resolve(flags.out), JSON.stringify(report, null, 2))
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stdout.write(renderReport({ checkReport: report }))
    }
    return
  }

  if (subcommand === "smoke") {
    if (typeof flags.agent !== "string") {
      throw new Error("smoke requires --agent <antigravity|codex|claude>")
    }
    const result = await runSmokeCommand({
      agent: flags.agent,
      checkFile:
        typeof flags["check-file"] === "string" ? flags["check-file"] : null,
      baselineOverride:
        typeof flags.baseline === "string" ? flags.baseline : null,
      candidateOverride:
        typeof flags.candidate === "string" ? flags.candidate : null,
      skipBaseline: Boolean(flags["skip-baseline"]),
      keepTemp: Boolean(flags["keep-temp"]),
      repoRoot:
        typeof flags["repo-root"] === "string"
          ? path.resolve(flags["repo-root"])
          : DEFAULT_REPO_ROOT,
    })
    if (typeof flags.report === "string") {
      writeUtf8NoBom(
        path.resolve(flags.report),
        JSON.stringify(result, null, 2)
      )
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) {
      process.exitCode = 1
    }
    return
  }

  if (subcommand === "apply-bump") {
    if (
      typeof flags.agent !== "string" ||
      typeof flags["check-file"] !== "string"
    ) {
      throw new Error("apply-bump requires --agent <name> --check-file <path>")
    }
    const checkReport = JSON.parse(
      readUtf8NoBom(path.resolve(flags["check-file"]))
    )
    const entry = checkReport?.agents?.[flags.agent]
    const outcome = applyBumpToRepo({
      agent: flags.agent,
      entry,
      repoRoot:
        typeof flags["repo-root"] === "string"
          ? path.resolve(flags["repo-root"])
          : DEFAULT_REPO_ROOT,
      dryRun: Boolean(flags["dry-run"]),
      allowSameVersion: Boolean(flags["allow-same-version"]),
    })
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
    return
  }

  if (subcommand === "render-report") {
    if (typeof flags["check-file"] !== "string") {
      throw new Error("render-report requires --check-file <path>")
    }
    const checkReport = JSON.parse(
      readUtf8NoBom(path.resolve(flags["check-file"]))
    )
    const smokeReports = []
    if (typeof flags["smoke-dir"] === "string") {
      const smokeDir = path.resolve(flags["smoke-dir"])
      if (fs.existsSync(smokeDir)) {
        const walk = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) {
              walk(full)
            } else if (entry.isFile() && entry.name.endsWith(".json")) {
              try {
                const parsed = JSON.parse(readUtf8NoBom(full))
                if (parsed?.agent && parsed?.candidate) {
                  smokeReports.push(parsed)
                }
              } catch {
                // Skip non-smoke JSON files.
              }
            }
          }
        }
        walk(smokeDir)
      }
    }
    if (typeof flags["pr-body-agent"] === "string") {
      const targetAgent = flags["pr-body-agent"]
      const entry = checkReport?.agents?.[targetAgent]
      if (!entry) {
        throw new Error(`Missing agent '${targetAgent}' in check report`)
      }
      const body = renderPrBody({ agent: targetAgent, entry, smokeReports })
      if (typeof flags["pr-body-out"] === "string") {
        writeUtf8NoBom(path.resolve(flags["pr-body-out"]), body)
      } else {
        process.stdout.write(body)
      }
      return
    }
    const md = renderReport({ checkReport, smokeReports })
    if (typeof flags.out === "string") {
      writeUtf8NoBom(path.resolve(flags.out), md)
    } else {
      process.stdout.write(md)
    }
    return
  }

  throw new Error(
    "Usage: node scripts/acp-upstream-verify.mjs <check|smoke|apply-bump|render-report> [options]"
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((err) => {
    process.stderr.write(`ERROR: ${err?.message ?? String(err)}\n`)
    process.exit(1)
  })
}
